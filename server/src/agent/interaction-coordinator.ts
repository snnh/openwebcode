import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { writeUtf8Atomically } from "../atomic-file.js";
import { serializeByKey } from "../sessions/store-utils.js";

export type InteractionKind = "confirm" | "single_select" | "multi_select" | "text" | "plan_approval";
type InteractionStatus = "pending" | "answered" | "cancelled";
/** 批量 ask_user 的单个问题（问题 id 与工具结果中的 id 对应）。 */
export interface InteractionQuestion {
  id: string;
  header?: string;
  question: string;
  kind: InteractionKind;
  options?: Array<{ id: string; label: string; description?: string }>;
  allowOther?: boolean;
}
export interface InteractionRequest {
  id: string; sessionId: string; runId: string; toolCallId?: string; kind: InteractionKind;
  title: string; prompt: string; options?: Array<{ id: string; label: string; description?: string }>;
  /** 选择题（single_select/multi_select）附加「其他」选项：UI 渲染「其他」+ 自定义文本输入框，回答以 other:<文本> 表示。 */
  allowOther?: boolean;
  /** 一次 ask_user 的 1-4 个问题；多题时 UI 渲染批量卡，回答为 { answers: { [id]: ... } } 或 { skipped: true }。 */
  questions?: InteractionQuestion[];
  status: InteractionStatus; createdAt: string; answer?: unknown; answeredAt?: string;
}
interface Document { version: 1; items: InteractionRequest[]; }
const missing = (error: unknown): boolean => error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";

/** 已完结（answered/cancelled）交互的保留上限：超出时裁剪最旧的完结项，pending 永不裁剪。
 *  interactions.json 只追加不清扫会在长期会话里持续增长，此处与项目其他有界日志同一纪律。 */
const MAX_RESOLVED_INTERACTIONS = 500;

function pruneResolved(items: InteractionRequest[]): void {
  let excess = items.filter((item) => item.status !== "pending").length - MAX_RESOLVED_INTERACTIONS;
  for (let index = 0; index < items.length && excess > 0;) {
    if (items[index]!.status === "pending") { index += 1; continue; }
    items.splice(index, 1);
    excess -= 1;
  }
}

/** Durable, small interaction state. It is deliberately separate from chat history. */
export class InteractionCoordinator {
  private readonly writes = new Map<string, Promise<void>>();
  /**
   * 内存待答计数（sessionId → pending 条数）：会话列表的 attention 标记要跨会话统计，
   * 逐个读盘太贵；写入只有 mutate 一条路径，在这里顺带维护即可（进程重启后清零——
   * 重启后没有正在等待的 run，等待中的卡片会在进入会话时由 REST 重新读出）。
   */
  private readonly pendingCounts = new Map<string, number>();
  constructor(private readonly contextRoot: (sessionId: string) => string) {}
  async list(sessionId: string): Promise<InteractionRequest[]> { await this.writes.get(sessionId)?.catch(() => undefined); return (await this.read(sessionId)).map((item) => ({ ...item })); }
  /** 会话删除：清掉该会话的内存待答计数（避免角标残留） */
  forgetSession(sessionId: string): void { this.pendingCounts.delete(sessionId); }
  async create(sessionId: string, input: Omit<InteractionRequest, "id" | "sessionId" | "status" | "createdAt">): Promise<InteractionRequest> {
    return this.mutate(sessionId, (items) => { const item: InteractionRequest = { ...input, id: randomUUID(), sessionId, status: "pending", createdAt: new Date().toISOString() }; items.push(item); return { ...item }; });
  }
  async answer(sessionId: string, id: string, answer: unknown): Promise<InteractionRequest | undefined> {
    return this.mutate(sessionId, (items) => { const item = items.find((entry) => entry.id === id && entry.status === "pending"); if (!item) return undefined; item.status = "answered"; item.answer = answer; item.answeredAt = new Date().toISOString(); return { ...item }; });
  }
  /**
   * 取消会话内所有（或指定 run 的）pending 交互：run abort/结束与服务重启后，
   * 没有 waiter 的 pending 项不能永久留在 interactions.json 里常亮 attention 角标。
   */
  async cancelPending(sessionId: string, runId?: string): Promise<InteractionRequest[]> {
    return this.mutate(sessionId, (items) => {
      const cancelled: InteractionRequest[] = [];
      for (const item of items) {
        if (item.status !== "pending") continue;
        if (runId !== undefined && item.runId !== runId) continue;
        item.status = "cancelled";
        cancelled.push({ ...item });
      }
      return cancelled.length > 0 ? cancelled : undefined;
    }).then((result) => result ?? []);
  }
  /** 跨会话待答计数（会话列表 attention 标记源；O(会话数)） */
  pendingCountsBySession(): Map<string, number> {
    return new Map(this.pendingCounts);
  }

  private mutate<T>(sessionId: string, change: (items: InteractionRequest[]) => T): Promise<T> {
    return serializeByKey(this.writes, sessionId, async () => {
      const items = await this.read(sessionId);
      const result = change(items);
      // 空操作短路：answer 未命中（重复应答/已取消/不存在）时无需重写文件。
      if (result === undefined) return result;
      pruneResolved(items);
      const pending = items.filter((item) => item.status === "pending").length;
      if (pending > 0) this.pendingCounts.set(sessionId, pending);
      else this.pendingCounts.delete(sessionId);
      await writeUtf8Atomically(this.file(sessionId), `${JSON.stringify({ version: 1, items } satisfies Document, null, 2)}\n`);
      return result;
    });
  }
  private async read(sessionId: string): Promise<InteractionRequest[]> { try { const doc = JSON.parse(await readFile(this.file(sessionId), "utf8")) as Document; if (doc.version !== 1 || !Array.isArray(doc.items)) throw new Error("Invalid interactions.json"); return doc.items; } catch (error) { if (missing(error)) return []; throw error; } }
  private file(sessionId: string): string { return path.join(this.contextRoot(sessionId), "interactions.json"); }
}
