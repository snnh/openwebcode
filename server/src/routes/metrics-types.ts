/** 内存占用统计（/api/metrics 的 memory 字段）：独立类型文件，供 system.ts 与
 * scripts/contracts-check 引用——该文件不得 import 任何运行时模块，
 * 否则契约检查会把整个 server 依赖图拖进 ES2022-only 环境。 */
interface CoreProcessMemoryView {
  kind: "shared" | "wsb" | "background";
  sessionId?: string;
  rssBytes: number | null;
}

interface IndexMemoryView {
  workspaces: number;
  files: number;
  symbols: number;
  estimatedBytes: number;
  maxWorkspaces: number;
  maxBytes: number;
  overBudget: boolean;
}

interface BackgroundTaskMemoryView {
  tasks: number;
  running: number;
  settled: number;
  outputBytes: number;
  maxTotalOutputBytes: number;
  overBudget: boolean;
}

interface CacheMemoryView {
  entries: number;
  bytes: number;
}

export interface MemoryStats {
  node: { rss: number; heapUsed: number; heapTotal: number; external: number; arrayBuffers: number };
  /** 共享 core 的兼容字段；cores 可用时仍保留（等于 cores 中 shared 项）。 */
  core: { rssBytes: number } | null;
  extensionHost: { rss: number } | null;
  /** 全部登记 core 进程（共享/WSB/后台任务）；旧客户端可忽略。 */
  cores?: CoreProcessMemoryView[];
  /** 符号索引常驻内存估算。 */
  index?: IndexMemoryView;
  /** 后台任务输出缓冲。 */
  background?: BackgroundTaskMemoryView;
  /** 可重建的会话/上下文缓存（旧服务端可缺省）。 */
  caches?: {
    session: CacheMemoryView & { pinned: number };
    chat: CacheMemoryView;
    context: { viewEntries: number; viewBytes: number; ledgerEntries: number; ledgerBytes: number };
  };
}

/** 执行队列快照（/api/metrics exec 字段）。 */
export interface ExecStatsView {
  running: number;
  queued: number;
  maxConcurrent: number;
  oldestWaitMs: number;
  items: Array<{ sessionId: string; execId: string; state: "running" | "queued"; waitMs: number }>;
}

/** 进阶内存上限状态（/api/metrics memoryBudget 字段）。 */
export interface MemoryBudgetView {
  enabled: boolean;
  budgetMB: number | null;
  totalMB: number | null;
  level: 0 | 1 | 2;
  compressed: boolean;
  updatedAt: number | null;
}
