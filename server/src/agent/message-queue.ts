import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { writeUtf8Atomically } from "../atomic-file.js";
import { isMissing } from "../fs-utils.js";
import { serializeByKey } from "../sessions/store-utils.js";

export type QueueKind = "steer" | "follow_up";
/**
 * 队列项生命周期不变量：queued → consuming → applied；consuming 失败时 requeue 回 queued；
 * queued 可被 cancel 成 cancelled。consuming 必须由 apply/requeue 结算，进程重启后没有
 * 在途 run 时必须由 requeueConsuming 回退为 queued（见 RunControl.recoverQueue）。
 */
type QueueStatus = "queued" | "consuming" | "applied" | "cancelled";

export interface QueuedMessagePayload {
  images?: Array<{ mediaType: string; data: string }>;
  attachments?: Array<{ path: string }>;
}

export interface QueueItem {
  id: string;
  sessionId: string;
  kind: QueueKind;
  content: string;
  status: QueueStatus;
  createdAt: string;
  updatedAt: string;
  requestId?: string;
  appliedMessageId?: string;
  /** 注入来源标记（cron 定时任务 / 子代理消息）；旧 queue.json 无此字段，读取容忍 undefined。 */
  source?: "cron" | "subagent";
  /** 排队消息携带的图片/附件路径（应用时再解析附件并落盘）。旧 queue.json 无此字段。 */
  images?: Array<{ mediaType: string; data: string }>;
  attachments?: Array<{ path: string }>;
}

interface QueueDocument {
  version: 1;
  items: QueueItem[];
}


/** 队列达到上限：在 mutate 的串行临界区里抛出，避免先查后插的并发超限。 */
export class QueueLimitError extends Error {
  constructor(readonly kind: QueueKind, readonly limit: number) {
    super(`${kind} queue is full (limit ${limit})`);
    this.name = "QueueLimitError";
  }
}

/** 每个会话保留的已结算条目上限：运行队列只展示 queued，历史条目仅用于审计。 */
const MAX_TERMINAL_ITEMS = 100;

/** Small mutable queue state. All mutations are serialized per session and
 * atomically replace queue.json, while chat history remains append-only. */
export class MessageQueue {
  private readonly writes = new Map<string, Promise<void>>();

  constructor(private readonly contextRoot: (sessionId: string) => string) {}

  async enqueue(sessionId: string, kind: QueueKind, content: string, requestId?: string, source?: "cron" | "subagent", maxQueued?: number, payload?: QueuedMessagePayload): Promise<{ item: QueueItem; position: number; reused: boolean }> {
    return this.mutate(sessionId, (items) => {
      // 幂等复用只匹配仍在队列里（queued/consuming）的项：已 cancelled/applied 的终结项
      // 不能再复用，否则接口返回 200 但没有任何条目入队，消息被静默丢弃。
      const existing = requestId
        ? items.find((item) => item.kind === kind && item.requestId === requestId && (item.status === "queued" || item.status === "consuming"))
        : undefined;
      if (existing) {
        const queuedIndex = items.filter((entry) => entry.kind === kind && entry.status === "queued").findIndex((entry) => entry.id === existing.id);
        return { item: clone(existing), position: Math.max(1, queuedIndex + 1), reused: true };
      }
      if (maxQueued !== undefined && items.filter((entry) => entry.kind === kind && entry.status === "queued").length >= maxQueued) {
        throw new QueueLimitError(kind, maxQueued);
      }
      const now = new Date().toISOString();
      const item: QueueItem = {
        id: randomUUID(), sessionId, kind, content, status: "queued", createdAt: now, updatedAt: now,
        ...(requestId ? { requestId } : {}), ...(source ? { source } : {}),
        ...(payload?.images?.length ? { images: payload.images } : {}),
        ...(payload?.attachments?.length ? { attachments: payload.attachments } : {}),
      };
      items.push(item);
      return { item: clone(item), position: items.filter((entry) => entry.kind === kind && entry.status === "queued").length, reused: false };
    });
  }

  async list(sessionId: string, kind?: QueueKind): Promise<QueueItem[]> {
    await this.writes.get(sessionId)?.catch(() => undefined);
    const items = await this.read(sessionId);
    return items.filter((item) => !kind || item.kind === kind).map(clone);
  }

  async cancel(sessionId: string, id: string): Promise<QueueItem | undefined> {
    return this.mutate(sessionId, (items) => {
      const item = items.find((entry) => entry.id === id && entry.status === "queued");
      if (!item) return undefined;
      item.status = "cancelled";
      item.updatedAt = new Date().toISOString();
      return clone(item);
    });
  }

  async update(sessionId: string, id: string, change: { content?: string; kind?: QueueKind }): Promise<QueueItem | undefined> {
    return this.mutate(sessionId, (items) => {
      const item = items.find((entry) => entry.id === id && entry.status === "queued");
      if (!item) return undefined;
      if (change.content !== undefined) item.content = change.content;
      if (change.kind !== undefined) item.kind = change.kind;
      item.updatedAt = new Date().toISOString();
      return clone(item);
    });
  }

  async take(sessionId: string, kind: QueueKind): Promise<QueueItem | undefined> {
    return this.mutate(sessionId, (items) => {
      const item = items.find((entry) => entry.kind === kind && entry.status === "queued");
      if (!item) return undefined;
      item.status = "consuming";
      item.updatedAt = new Date().toISOString();
      return clone(item);
    });
  }

  async apply(sessionId: string, id: string, appliedMessageId: string): Promise<QueueItem | undefined> {
    return this.mutate(sessionId, (items) => {
      const item = items.find((entry) => entry.id === id && entry.status === "consuming");
      if (!item) return undefined;
      item.status = "applied";
      item.appliedMessageId = appliedMessageId;
      item.updatedAt = new Date().toISOString();
      return clone(item);
    });
  }

  /**
   * 进程重启/崩溃恢复：把没有在途 run 的 consuming 项回退为 queued。
   * 由 RunControl 在确认会话空闲（不在 running/settling）时调用。
   */
  async requeueConsuming(sessionId: string): Promise<QueueItem[]> {
    return this.mutate(sessionId, (items) => {
      const requeued: QueueItem[] = [];
      for (const item of items) {
        if (item.status !== "consuming") continue;
        item.status = "queued";
        item.updatedAt = new Date().toISOString();
        requeued.push(clone(item));
      }
      return requeued.length > 0 ? requeued : undefined;
    }).then((result) => result ?? []);
  }

  /** Return a claimed item to the queue when appending it to history fails. */
  async requeue(sessionId: string, id: string): Promise<QueueItem | undefined> {
    return this.mutate(sessionId, (items) => {
      const item = items.find((entry) => entry.id === id && entry.status === "consuming");
      if (!item) return undefined;
      item.status = "queued";
      item.updatedAt = new Date().toISOString();
      return clone(item);
    });
  }

  private mutate<T>(sessionId: string, change: (items: QueueItem[]) => T): Promise<T> {
    return serializeByKey(this.writes, sessionId, async () => {
      const items = await this.read(sessionId);
      const result = change(items);
      // 空操作短路：take/apply/requeue/cancel/update 未命中目标时 change 返回
      // undefined，items 无任何变更，无需原子写（空队列每工具轮都会走到这里，
      // 省去一次写文件 + 可能的 queue.json 创建）。
      if (result === undefined) return result;
      const terminal = items.filter((item) => item.status === "applied" || item.status === "cancelled");
      if (terminal.length > MAX_TERMINAL_ITEMS) {
        const expired = new Set(terminal.slice(0, terminal.length - MAX_TERMINAL_ITEMS).map((item) => item.id));
        for (let index = items.length - 1; index >= 0; index -= 1) {
          if (expired.has(items[index]!.id)) items.splice(index, 1);
        }
      }
      await writeUtf8Atomically(this.pathFor(sessionId), `${JSON.stringify({ version: 1, items } satisfies QueueDocument, null, 2)}\n`);
      return result;
    });
  }

  private async read(sessionId: string): Promise<QueueItem[]> {
    try {
      const document = JSON.parse(await readFile(this.pathFor(sessionId), "utf8")) as QueueDocument;
      if (document.version !== 1 || !Array.isArray(document.items)) throw new Error("Invalid queue.json");
      return document.items.map(clone);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }

  private pathFor(sessionId: string): string {
    return path.join(this.contextRoot(sessionId), "queue.json");
  }
}

function clone(item: QueueItem): QueueItem {
  return { ...item };
}
