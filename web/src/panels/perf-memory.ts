/**
 * 性能面板的内存拆分（纯函数，便于单测）：把 /api/metrics 的 memory 字段摊平成
 * 「总占用 / server 主线程 / C core / 扩展宿主」四行 + 主线程堆明细，
 * 并附索引与后台任务输出等可重建缓存的估算。
 *
 * 总占用 = server 主线程 + 全部登记 core 进程 RSS + 扩展宿主。
 * 旧服务端没有 cores 字段时回落到单个 core.rssBytes；缺测项按 0 计入，
 * 同时保留 null 让面板显示「—」，不把「测不到」伪装成「占 0」。
 */
import type { MemoryStats } from "../lib/contracts";

export interface MemoryBreakdown {
  /** 全部常驻进程 RSS 之和（缺测项按 0 计入） */
  total: number;
  serverRss: number;
  /** null = 该来源不可用（未握手/超时），面板显示「—」 */
  coreRss: number | null;
  extensionRss: number | null;
  heapUsed: number;
  heapTotal: number;
  external: number;
  /** 索引工作区估算堆字节；旧服务端缺省为 null。 */
  indexBytes: number | null;
  indexWorkspaces: number | null;
  /** 后台任务输出缓冲字节；旧服务端缺省为 null。 */
  backgroundBytes: number | null;
  backgroundTasks: number | null;
  /** 登记的 core 进程数（共享/WSB/后台）。 */
  coreProcesses: number | null;
  /** 可重建缓存估算字节：会话整表 + chat + Context 视图/账本。 */
  sessionCacheBytes: number | null;
  chatCacheBytes: number | null;
  contextCacheBytes: number | null;
}

export function memoryBreakdown(memory: MemoryStats): MemoryBreakdown {
  const cores = memory.cores;
  const coreRss = cores && cores.length > 0
    ? cores.reduce((sum, entry) => sum + (entry.rssBytes ?? 0), 0)
    : memory.core?.rssBytes ?? null;
  const extensionRss = memory.extensionHost?.rss ?? null;
  return {
    total: memory.node.rss + (coreRss ?? 0) + (extensionRss ?? 0),
    serverRss: memory.node.rss,
    coreRss,
    extensionRss,
    heapUsed: memory.node.heapUsed,
    heapTotal: memory.node.heapTotal,
    external: memory.node.external,
    indexBytes: memory.index?.estimatedBytes ?? null,
    indexWorkspaces: memory.index?.workspaces ?? null,
    backgroundBytes: memory.background?.outputBytes ?? null,
    backgroundTasks: memory.background?.tasks ?? null,
    coreProcesses: cores?.length ?? (memory.core ? 1 : null),
    sessionCacheBytes: memory.caches?.session.bytes ?? null,
    chatCacheBytes: memory.caches?.chat.bytes ?? null,
    contextCacheBytes: memory.caches
      ? memory.caches.context.viewBytes + memory.caches.context.ledgerBytes
      : null,
  };
}
