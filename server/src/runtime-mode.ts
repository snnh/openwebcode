/**
 * 运行模式：性能优先 / 平衡 / 内存优先。
 *
 * 模式只决定可重建缓存的容量倍率、执行并发、空闲逐出与 Web 窗口；
 * 它不改变安全网（pinned 上限、路径策略、权限）也不自动重启子进程。
 */
export type RuntimeMode = "performance" | "balanced" | "memory";

export const DEFAULT_RUNTIME_MODE: RuntimeMode = "balanced";

export const RUNTIME_MODES: RuntimeMode[] = ["performance", "balanced", "memory"];

export interface RuntimeProfile {
  execConcurrency: number;
  cacheScale: number;
  gcIntervalMs: number;
  webPageMessages: number;
  webPageSessions: number;
  /** 符号索引工作区空闲释放（分钟；0 = 不按空闲释放）。 */
  indexIdleMinutes: number;
  /** 同时常驻内存的索引工作区上限。 */
  indexMaxWorkspaces: number;
  /** 索引工作区估算堆字节总上限。 */
  indexMaxBytes: number;
  /** 单个后台任务输出环形缓冲字节上限。 */
  backgroundOutputBytes: number;
  /** 后台任务完成态驻留时长（毫秒）。 */
  backgroundTtlMs: number;
  /** 全部后台任务输出缓冲总字节上限。 */
  backgroundTotalBytes: number;
}

const MB = 1024 * 1024;

const RUNTIME_PROFILES: Record<RuntimeMode, RuntimeProfile> = {
  performance: {
    execConcurrency: 4,
    cacheScale: 1.7,
    gcIntervalMs: 5 * 60_000,
    webPageMessages: 4000,
    webPageSessions: 20,
    indexIdleMinutes: 30,
    indexMaxWorkspaces: 8,
    indexMaxBytes: 1024 * MB,
    backgroundOutputBytes: 256 * 1024,
    backgroundTtlMs: 60 * 60_000,
    backgroundTotalBytes: 8 * MB,
  },
  balanced: {
    execConcurrency: 2,
    cacheScale: 1,
    gcIntervalMs: 3 * 60_000,
    webPageMessages: 2000,
    webPageSessions: 10,
    indexIdleMinutes: 10,
    indexMaxWorkspaces: 4,
    indexMaxBytes: 512 * MB,
    backgroundOutputBytes: 128 * 1024,
    backgroundTtlMs: 30 * 60_000,
    backgroundTotalBytes: 4 * MB,
  },
  memory: {
    execConcurrency: 1,
    cacheScale: 0.6,
    gcIntervalMs: 60_000,
    webPageMessages: 1000,
    webPageSessions: 5,
    indexIdleMinutes: 5,
    indexMaxWorkspaces: 2,
    indexMaxBytes: 256 * MB,
    backgroundOutputBytes: 64 * 1024,
    backgroundTtlMs: 10 * 60_000,
    backgroundTotalBytes: 2 * MB,
  },
};

export function isRuntimeMode(value: unknown): value is RuntimeMode {
  return value === "performance" || value === "balanced" || value === "memory";
}

export function runtimeProfile(mode: RuntimeMode): RuntimeProfile {
  return RUNTIME_PROFILES[mode];
}

/**
 * 生效的空闲逐出分钟数：模式决定上限，用户在“缓存空闲释放”里显式设置的值
 * 只能让释放更早，不能把性能模式重新变成按时间逐出。
 * - performance: 0（不逐出）
 * - balanced: 用户值（默认 10）
 * - memory: min(用户值或 3, 3)
 */
export function effectiveIdleMinutes(mode: RuntimeMode, configuredMinutes: number): number {
  if (mode === "performance") return 0;
  if (mode === "memory") return Math.min(configuredMinutes > 0 ? configuredMinutes : 3, 3);
  return configuredMinutes;
}
