/**
 * Core 进程内存登记：共享 core、WSB 沙盒 core、后台任务 core 都是独立进程，
 * 过去 /api/metrics 与 MemoryBudget 只统计共享 core，后台任务与 WSB 的 RSS
 * 完全漏算。registry 统一登记、低频采样，并把结果供预算与面板使用。
 *
 * 采样走 core.stats（5s 超时，失败降级为 null），只在内存预算评估/面板打开时
 * 低频触发，不在每次请求上做。WSB 客户端按需懒启动，因此额外支持动态来源；
 * 后台任务在创建/结束时显式 register/unregister。
 */
import type { CoreClientLike } from "./core-client.js";

export type CoreProcessKind = "shared" | "wsb" | "background";

interface CoreProcessEntry {
  kind: CoreProcessKind;
  sessionId?: string;
  rssBytes: number | null;
  sampledAt: number | null;
}

export interface CoreProcessSnapshot {
  entries: CoreProcessEntry[];
  totalRssBytes: number;
  sampledAt: number | null;
}

interface RegisteredCore {
  kind: CoreProcessKind;
  sessionId?: string;
  client: CoreClientLike;
  dynamic: boolean;
  rssBytes: number | null;
  sampledAt: number | null;
}

/** 动态来源（WSB 懒启动会话）：每次采样前同步一次，发现新客户端/已释放客户端。 */
export type CoreProcessDynamicProvider = () => Array<{ kind: CoreProcessKind; sessionId?: string; client: CoreClientLike }>;

export class CoreProcessRegistry {
  private readonly entries = new Map<CoreClientLike, RegisteredCore>();
  private dynamicProvider: CoreProcessDynamicProvider | undefined;
  private samplePromise: Promise<void> | undefined;
  private lastSampleAt: number | null = null;

  register(client: CoreClientLike, kind: CoreProcessKind, sessionId?: string): () => void {
    this.entries.set(client, {
      kind,
      ...(sessionId !== undefined ? { sessionId } : {}),
      client,
      dynamic: false,
      rssBytes: null,
      sampledAt: null,
    });
    return () => this.unregister(client);
  }

  unregister(client: CoreClientLike): void {
    this.entries.delete(client);
  }

  setDynamicProvider(provider: CoreProcessDynamicProvider | undefined): void {
    this.dynamicProvider = provider;
    this.syncDynamic();
  }

  /** 动态客户端同步：只增删 dynamic 条目，不碰显式登记项。 */
  private syncDynamic(): void {
    // 移除动态来源时同步清掉旧条目，避免 WSB 客户端在 registry 里永久驻留。
    if (!this.dynamicProvider) {
      for (const [client, entry] of this.entries) {
        if (entry.dynamic) this.entries.delete(client);
      }
      return;
    }
    const current = new Set<CoreClientLike>();
    for (const item of this.dynamicProvider()) {
      current.add(item.client);
      if (this.entries.has(item.client)) continue;
      this.entries.set(item.client, {
        kind: item.kind,
        ...(item.sessionId !== undefined ? { sessionId: item.sessionId } : {}),
        client: item.client,
        dynamic: true,
        rssBytes: null,
        sampledAt: null,
      });
    }
    for (const [client, entry] of this.entries) {
      if (entry.dynamic && !current.has(client)) this.entries.delete(client);
    }
  }

  /**
   * 采样所有已登记 core 的 RSS。并发发起，单客户端失败只清掉自己的数值。
   * 重复调用复用同一 Promise，避免 60s 定时器与面板请求叠加。
   */
  sample(): Promise<void> {
    if (this.samplePromise) return this.samplePromise;
    this.samplePromise = (async () => {
      this.syncDynamic();
      await Promise.allSettled([...this.entries.values()].map(async (entry) => {
        // stats 是可选方法（旧 core/测试桩可能没有）；缺省按不可用处理，别让 .catch
        // 作用在 undefined 上把整轮采集中断。
        const stats = await (entry.client.stats ? entry.client.stats().catch(() => undefined) : Promise.resolve(undefined));
        const rss = stats?.rssBytes;
        entry.rssBytes = typeof rss === "number" && rss > 0 ? rss : null;
        entry.sampledAt = Date.now();
      }));
      this.lastSampleAt = Date.now();
    })().finally(() => {
      this.samplePromise = undefined;
    });
    return this.samplePromise;
  }

  snapshot(): CoreProcessSnapshot {
    this.syncDynamic();
    const entries = [...this.entries.values()].map((entry): CoreProcessEntry => ({
      kind: entry.kind,
      ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
      rssBytes: entry.rssBytes,
      sampledAt: entry.sampledAt,
    }));
    const totalRssBytes = entries.reduce((sum, entry) => sum + (entry.rssBytes ?? 0), 0);
    return { entries, totalRssBytes, sampledAt: this.lastSampleAt };
  }

  totalRssBytes(): number {
    return this.snapshot().totalRssBytes;
  }

  size(): number {
    this.syncDynamic();
    return this.entries.size;
  }
}
