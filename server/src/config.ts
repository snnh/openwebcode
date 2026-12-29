import { DEFAULT_SESSION_CACHE_IDLE_MINUTES, MAX_SESSION_CACHE_IDLE_MINUTES } from "./cache-policy.js";
import path from "node:path";
import { DEFAULT_CORE_REQUEST_TIMEOUT_MS, DEFAULT_EXEC_TIMEOUT_MS, MAX_EXEC_TIMEOUT_MS } from "./exec-timeout.js";
import { MAX_SYNC_INTERVAL_MINUTES } from "./remote-sync-scheduler.js";
import type { FastModelConfig } from "./fast-model.js";
import type { EffortLevel, ThinkingMode } from "./context/model-profile.js";
import type { NodeEnv, PythonEnv } from "./sessions/types.js";
import type { ProxyConfig, ProxyMode } from "./proxy.js";
import type { UsageLogCleanupMode } from "./usage-log.js";
import { DEFAULT_RUNTIME_MODE, isRuntimeMode, runtimeProfile, type RuntimeMode } from "./runtime-mode.js";

/** Chat 单次运行总时长兜底（ms；0 = 关闭）；默认与命令软超时一致，避免 5 分钟误杀长任务。 */
export const DEFAULT_CHAT_RUN_TIMEOUT_MS = 30 * 60_000;
/** Chat 运行超时上限（ms）：24 小时，防止配置值溢出 setTimeout。 */
export const MAX_CHAT_RUN_TIMEOUT_MS = 24 * 60 * 60_000;
/** 消息附件文本直接注入模型上下文的总字符预算默认值与上限；超出后暂存内存由 read_attachment 分段读取。 */
export const DEFAULT_ATTACHMENT_TEXT_BUDGET_CHARS = 32_000;
export const MAX_ATTACHMENT_TEXT_BUDGET_CHARS = 1_000_000;

/** 可显式 pin 的快照后端名单（settings snapshotBackend 的非 auto 选项）；与探测链支持的后端保持一致。 */
export const SNAPSHOT_BACKENDS = ["git-shadow", "btrfs", "zfs", "overlayfs", "refs"] as const;
export type SnapshotBackendName = (typeof SNAPSHOT_BACKENDS)[number];

export interface ServerConfig {
  host: string;
  port: number;
  /** Required whenever the HTTP listener is reachable off-host. */
  accessToken?: string;
  /** Browser origins allowed to open the event WebSocket. */
  allowedOrigins: string[];
  /** 非回环且未显式 OWC_ALLOWED_ORIGINS 时置位：放行与请求 Host 同源的浏览器
   *  origin（bearer token 仍是唯一凭证）；显式 origins 时维持严格列表。 */
  autoAllowSameOrigin?: boolean;
  corePath: string;
  dataDir: string;
  coreRequestTimeoutMs: number;
  /** 前台/后台 bash 命令的软超时（ms，0 = 不限）；与 core.exec.run / job.start 及持久 shell 共用。设置项 execTimeoutMs 热生效。 */
  execTimeoutMs: number;
  /** Chat 单次运行总时长兜底（ms，0 = 不限）；设置项 chatRunTimeoutMs / OWC_CHAT_RUN_TIMEOUT_MS 热生效。 */
  chatRunTimeoutMs: number;
  gcMaxBytes: number;
  /** usage-events.jsonl 清理模式（设置「服务信息」热生效）；off = 不清理。 */
  usageLogCleanupMode: UsageLogCleanupMode;
  /** usage-events 保留天数（配合清理模式；immediate 分支忽略）。 */
  usageLogRetentionDays: number;
  /** 非活跃多久后释放常驻缓存（分钟；0 = 不逐出）。设置项 sessionCacheIdleMinutes 热生效。 */
  sessionCacheIdleMinutes: number;
  /** 长命令执行并发（1–8）；设置项 execConcurrency 热生效。 */
  execConcurrency: number;
  /** 运行模式：性能优先/平衡/内存优先；设置项 runtimeMode 热生效。 */
  runtimeMode: RuntimeMode;
  /** 进阶内存上限开关与 MB 值（null = 未设置；服务端三进程 RSS 口径）。 */
  memoryBudgetEnabled: boolean;
  memoryBudgetMB: number | null;
  defaultLanguage: string;
  defaultCurrency: "USD" | "CNY";
  /** 单条用户消息允许的最大 agent 轮次，达到后以失败收尾；设置页可调（热生效）。 */
  agentMaxTurns: number;
  /** 单条用户消息附件文本可直接内联进上下文的总字符预算（0–1000000，0 = 全部暂存）；设置页可调（热生效）。 */
  attachmentTextBudgetChars: number;
  /** 子代理（subagent/spawn_swarm/手动启动）默认最大轮次；调用方可显式覆盖，设置页可调（热生效）。 */
  subAgentMaxTurns: number;
  /** 同一 assistant 消息内连续 subagent 调用的最大并行数（设置 subAgentConcurrency / OWC_SUB_AGENT_CONCURRENCY，
   *  热生效）：只限制同时运行数量，不限制子代理总数量；2 = 默认最多两个并行（2–16）。 */
  subAgentConcurrency: number;
  /** spawn_swarm 并发成员数（设置 spawnSwarmConcurrency / OWC_SPAWN_SWARM_CONCURRENCY，热生效）：2–16，默认 4。 */
  spawnSwarmConcurrency: number;
  /** 出站 User-Agent 自定义（设置 userAgent / OWC_USER_AGENT，热生效）：缺省官方 owc/openwebcode{version}；
   *  agent-presets 模拟优先于它；更新检查/更新应用链路恒走官方 UA。 */
  userAgent?: string;
  /** SSE/流 idle 超时覆盖（设置 providerStreamIdleMs / OWC_PROVIDER_STREAM_IDLE_MS）：0 = 关闭 idle 超时；
   *  缺省由 provider 内置默认决定；provider 注册时读取（重启或 profile 变更生效）。 */
  providerStreamIdleMs?: number;
  /** 自动压缩水位（百分比，50–100）：上下文占用达到该水位时强制压缩；建议水位为该值减 15；100 = 关闭阈值型强制压缩（Provider overflow 的一次性安全恢复不受影响）。核心安全网，不随扩展。 */
  compactionThresholdPercent: number;
  /** 上下文压缩时快速模型的输出上限（tokens，1024–256000，热生效）：思考型快速模型需要较大余量，缺省 65536。 */
  compactMaxTokens: number;
  /** bash 工具 python 运行环境的全局默认（会话可覆盖）；global = 本机环境。 */
  pythonEnv: PythonEnv;
  /** bash 工具 node 运行环境的全局默认（会话可覆盖）；global = 本机环境。 */
  nodeEnv: NodeEnv;
  /** 项目级执行入口配置（.owc/hooks.json / .owc/mcp.json）是否读取；默认 false（不信任）。 */
  trustProjectExecConfig: boolean;
  /** 全局放行规则（设置 permissionGlobalRules / OWC_PERMISSION_GLOBAL_RULES，热生效）：应用于所有会话。 */
  permissionGlobalRules?: Array<{ tool: string; argumentPrefix?: string }>;
  /** 全局追加高危项（设置 permissionHighRiskCommands/Tools）：命中后强制人工确认（yolo 除外）。 */
  permissionHighRisk?: { commands?: string[]; tools?: string[] };
  exchangeRate: {
    url?: string;
    timeoutMs: number;
    fixedUsdCnyRate?: string;
  };
  /** 全局进程树资源限制缺省；Windows 走 Job Object，POSIX 走 RLIMIT_AS/NPROC。显式 per-call 限制优先，缺省不下发时 core 用内置默认值 */
  sandbox?: {
    allowPaths?: string[];
    jobObject?: { memoryMB?: number; maxProcesses?: number };
  };
  /** filtered 网络档 sidecar 代理拦截域名清单（去空白小写化；空表不下发，由 filtered-proxy 管理器现读）。 */
  sandboxProxyDenyList?: string[];
  /** 目录浏览根（settings browseRoots / OWC_BROWSE_ROOTS，热生效）：新建会话对话框目录浏览器的可遍历根；
   *  空数组不进 ServerConfig，由 app.ts /api/browse 路由回退到 os.homedir()。 */
  browseRoots?: string[];
  /** Optional remote model and pricing catalogs. A zero interval means manual sync only. */
  models: {
    catalogSyncUrl?: string;
    pricingSyncUrl?: string;
    syncIntervalMinutes: number;
  };
  /** Optional update check against GitHub Releases. Disabled by default. */
  updateCheck: {
    enabled: boolean;
    url?: string;
    intervalHours: number;
  };
  /** 离线模式（settings offlineMode / OWC_OFFLINE，热生效）：关闭 server 自身启动期/周期性的
   * 出站操作（更新检查、远程模型目录/定价的后台同步、汇率在线刷新）。不管用户/agent 主动的
   * 网络行为——provider API、web_search/web_fetch、MCP 与扩展联网均不受此开关影响。 */
  offlineMode: boolean;
  /** 出站代理（proxy.ts 据此安装全局 dispatcher）；缺省 env（跟随环境变量）。 */
  proxy: ProxyConfig;
  fastModel?: FastModelConfig;
  /** 会话默认模型（settings defaultModel）：新建会话的隐式 provider+model。 */
  defaultModel?: ModelSelection;
  /** 新建会话的默认思考力度（settings defaultEffort）；缺省 = 不设置（跟随模型默认）。 */
  defaultEffort?: EffortLevel;
  /** 新建会话的默认快照方式（settings defaultSnapshotMode）；缺省 auto。 */
  defaultSnapshotMode?: "auto" | "manual";
  /** 新建会话的快照后端偏好（settings snapshotBackend）；缺省 auto（探测链自动选择）。 */
  snapshotBackend?: SnapshotBackendName;
  /** 联网搜索模式（settings webSearchMode）：local = 本地 web_search 工具经联网服务商；
   * model-api = 模型服务端搜索（请求级 serverWebSearch，仅 OpenAI Responses 接口生效）。 */
  webSearchMode?: "local" | "model-api";
  /** 子代理角色档模型映射（premium/balanced/cheap；fast 档直接读 fastModel）。 */
  roleModels?: {
    premium?: ModelSelection;
    balanced?: ModelSelection;
    cheap?: ModelSelection;
  };
  /** 四档角色参数（thinking/effort）：每档可选跟随会话主模型/统一参数/单独参数（settings 热生效）。 */
  roleParams?: RoleParamsConfig;
}

/** 四档子代理角色。 */
export type RoleModelTier = "premium" | "balanced" | "fast" | "cheap";
/** 档位参数来源：follow=跟随会话主模型；uniform=统一参数；custom=单独参数。 */
export type RoleParamMode = "follow" | "uniform" | "custom";
/** 档位请求参数（thinking/effort）；缺省字段不下发。 */
export interface RoleModelParams {
  thinking?: ThinkingMode;
  effort?: EffortLevel;
}
export interface RoleParamsConfig {
  modes: Record<RoleModelTier, RoleParamMode>;
  uniform: RoleModelParams;
  custom: Record<RoleModelTier, RoleModelParams>;
}

/** 一次模型选择：settings 的 select 编码值（[provider, model] JSON 串）解码产物。 */
export interface ModelSelection {
  provider: string;
  model: string;
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Expected a positive integer, received ${value}`);
  }
  return parsed;
}

/** 可选的正整数环境变量，带上限（与 core 侧 session.configure 校验一致）；未设置返回 undefined */
function boundedInteger(value: string | undefined, maximum: number): number | undefined {
  if (value === undefined) return undefined;
  const parsed = positiveInteger(value, 1);
  if (parsed > maximum) {
    throw new Error(`Expected an integer <= ${maximum}, received ${value}`);
  }
  return parsed;
}

function currency(value: string | undefined): "USD" | "CNY" {
  const normalized = (value ?? "CNY").toUpperCase();
  if (normalized === "RMB") return "CNY";
  if (normalized === "USD" || normalized === "CNY") return normalized;
  throw new Error(`Expected USD, CNY, or RMB, received ${value}`);
}

function pythonEnv(value: string | undefined): PythonEnv {
  if (value === undefined || value === "global") return "global";
  if (value === "uv-workspace" || value === "uv-config") return value;
  throw new Error(`Expected global, uv-workspace, or uv-config, received ${value}`);
}

function nodeEnv(value: string | undefined): NodeEnv {
  if (value === undefined || value === "global") return "global";
  if (value === "project" || value === "fnm" || value === "nvm") return value;
  throw new Error(`Expected global, project, fnm, or nvm, received ${value}`);
}

function proxyMode(value: string | undefined): ProxyMode {
  if (value === undefined || value === "env") return "env";
  if (value === "off" || value === "custom") return value;
  throw new Error(`Expected off, env, or custom, received ${value}`);
}

function usageLogCleanupMode(value: string | undefined): UsageLogCleanupMode {
  const modes: UsageLogCleanupMode[] = ["off", "deleted-after-days", "all-after-days", "deleted-immediate-live-timeout", "deleted-immediate-only"];
  if (value === undefined || (modes as string[]).includes(value)) return (value ?? "off") as UsageLogCleanupMode;
  throw new Error(`Expected one of ${modes.join(", ")}, received ${value}`);
}

function boundedNonNegativeInteger(value: string | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Expected a non-negative integer, received ${value}`);
  }
  if (parsed > maximum) {
    throw new Error(`Expected an integer <= ${maximum}, received ${value}`);
  }
  return parsed;
}

function optionalHttpUrl(value: string | undefined, name: string): string | undefined {
  if (!value) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid http/https URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${name} must use http or https`);
  }
  return value;
}

/** 可选的非负整数环境变量（允许 0；未设置返回 undefined）；超上限抛错。 */
function nonNegativeInteger(value: string | undefined, maximum: number): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("Expected a non-negative integer");
  }
  if (parsed > maximum) {
    throw new Error(`Expected an integer <= ${maximum}`);
  }
  return parsed;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === "localhost" || normalized === "::1" || normalized === "[::1]") return true;
  // 只接受完整的 127.0.0.0/8 字面量。不能用 startsWith("127.")：DNS rebinding 域名
  // `127.0.0.1.evil.example` 也满足该前缀，会被误判为回环。
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  if (!match) return false;
  return match.slice(1).every((part) => Number(part) <= 255);
}

/** core 二进制默认路径：Windows 为 MSVC 多配置布局，POSIX 为单配置布局。 */
export function defaultCorePath(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "../build/Debug/owc-exec.exe" : "../build/owc-exec";
}

/**
 * 逗号分隔的 http(s) origin 白名单解析（OWC_ALLOWED_ORIGINS 与设置项 allowedOrigins 共用）。
 * 错误文案不含变量名前缀，由调用方按来源补充上下文（env 场景补 OWC_ALLOWED_ORIGINS）。
 */
export function parseOriginList(value: string): string[] {
  const origins = value.split(",").map((entry) => entry.trim()).filter(Boolean);
  if (origins.length > 16) throw new Error("accepts at most 16 origins");
  return origins.map((origin) => {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`contains an invalid origin: ${origin}`);
    }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      throw new Error(`entries must be http(s) origins: ${origin}`);
    }
    return parsed.origin;
  });
}

function originList(value: string | undefined): string[] {
  if (!value) return [];
  try {
    return parseOriginList(value);
  } catch (error) {
    throw new Error(`OWC_ALLOWED_ORIGINS ${error instanceof Error ? error.message : String(error)}`);
  }
}

function pathList(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const paths = value.split(path.delimiter).map((entry) => entry.trim()).filter(Boolean);
  if (paths.length > 16) throw new Error("OWC_SANDBOX_ALLOW_PATHS accepts at most 16 paths");
  return paths.length > 0 ? paths : undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const jobMemoryMB = boundedInteger(env.OWC_JOB_MEMORY_MB, 1_048_576);
  const jobMaxProcesses = boundedInteger(env.OWC_JOB_MAX_PROCESSES, 4096);
  const allowPaths = pathList(env.OWC_SANDBOX_ALLOW_PATHS);
  const runtimeMode = isRuntimeMode(env.OWC_RUNTIME_MODE) ? env.OWC_RUNTIME_MODE : DEFAULT_RUNTIME_MODE;
  const catalogSyncUrl = optionalHttpUrl(env.OWC_MODELS_CATALOG_SYNC_URL, "OWC_MODELS_CATALOG_SYNC_URL");
  const pricingSyncUrl = optionalHttpUrl(env.OWC_MODELS_PRICING_SYNC_URL, "OWC_MODELS_PRICING_SYNC_URL");
  const userAgent = env.OWC_USER_AGENT?.trim() ? env.OWC_USER_AGENT.trim() : undefined;
  if (userAgent && (userAgent.length > 200 || /[\r\n]/.test(userAgent))) {
    throw new Error("OWC_USER_AGENT must be a single-line string of at most 200 characters");
  }
  const providerStreamIdleMs = nonNegativeInteger(env.OWC_PROVIDER_STREAM_IDLE_MS, 86_400_000);
  const host = env.OWC_HOST ?? "127.0.0.1";
  const dataDir = env.OWC_DATA_DIR ?? "../.openwebcode";
  const resolvedDataDir = path.resolve(dataDir);
  if (resolvedDataDir === path.parse(resolvedDataDir).root) {
    throw new Error("OWC_DATA_DIR must not be a filesystem root");
  }
  const accessToken = env.OWC_ACCESS_TOKEN?.trim() || undefined;
  const allowedOrigins = originList(env.OWC_ALLOWED_ORIGINS);
  // 非回环监听必须有认证：未显式设置时由启动流程自动生成并持久化（access-token.ts），
  // 这里只拒绝「显式给了过短 token」的坏配置；origins 缺省走同源自动放行。
  if (!isLoopbackHost(host) && accessToken && accessToken.length < 32) {
    throw new Error("Non-loopback OWC_HOST requires OWC_ACCESS_TOKEN with at least 32 characters");
  }
  return {
    host,
    port: positiveInteger(env.OWC_PORT, 3210),
    ...(accessToken ? { accessToken } : {}),
    allowedOrigins,
    // allowedOrigins 留空时同源自动放行（含 loopback + 显式 token）：否则浏览器带 Origin 的
    // 同源请求会 403，用户只能被迫放宽 origins 列表，反而削弱 CSRF 防线。
    ...(allowedOrigins.length === 0 ? { autoAllowSameOrigin: true } : {}),
    corePath: env.OWC_CORE_PATH ?? defaultCorePath(),
    dataDir,
    coreRequestTimeoutMs: positiveInteger(env.OWC_CORE_REQUEST_TIMEOUT_MS, DEFAULT_CORE_REQUEST_TIMEOUT_MS),
    execTimeoutMs: boundedNonNegativeInteger(env.OWC_EXEC_TIMEOUT_MS, DEFAULT_EXEC_TIMEOUT_MS, MAX_EXEC_TIMEOUT_MS),
    chatRunTimeoutMs: boundedNonNegativeInteger(env.OWC_CHAT_RUN_TIMEOUT_MS, DEFAULT_CHAT_RUN_TIMEOUT_MS, MAX_CHAT_RUN_TIMEOUT_MS),
    gcMaxBytes: positiveInteger(env.OWC_GC_MAX_BYTES, 2_147_483_648),
    usageLogCleanupMode: usageLogCleanupMode(env.OWC_USAGE_LOG_CLEANUP_MODE),
    usageLogRetentionDays: positiveInteger(env.OWC_USAGE_LOG_RETENTION_DAYS, 365),
    // 0 = 不逐出：允许显式关掉空闲释放（长跑常驻换更少的重读）
    sessionCacheIdleMinutes: nonNegativeInteger(env.OWC_SESSION_CACHE_IDLE_MINUTES, MAX_SESSION_CACHE_IDLE_MINUTES) ?? DEFAULT_SESSION_CACHE_IDLE_MINUTES,
    execConcurrency: boundedInteger(env.OWC_EXEC_CONCURRENCY, 8) ?? runtimeProfile(runtimeMode).execConcurrency,
    runtimeMode,
    memoryBudgetEnabled: env.OWC_MEMORY_BUDGET_ENABLED === "1" || env.OWC_MEMORY_BUDGET_ENABLED === "true",
    memoryBudgetMB: boundedInteger(env.OWC_MEMORY_BUDGET_MB, 32768) ?? null,
    agentMaxTurns: boundedInteger(env.OWC_AGENT_MAX_TURNS, 1000) ?? 50,
    attachmentTextBudgetChars: boundedNonNegativeInteger(env.OWC_ATTACHMENT_TEXT_BUDGET_CHARS, DEFAULT_ATTACHMENT_TEXT_BUDGET_CHARS, MAX_ATTACHMENT_TEXT_BUDGET_CHARS),
    subAgentMaxTurns: boundedInteger(env.OWC_SUB_AGENT_MAX_TURNS, 1000) ?? 100,
    subAgentConcurrency: boundedInteger(env.OWC_SUB_AGENT_CONCURRENCY, 16) ?? 2,
    spawnSwarmConcurrency: (() => {
      const parsed = boundedInteger(env.OWC_SPAWN_SWARM_CONCURRENCY, 16);
      if (parsed !== undefined && parsed < 2) {
        throw new Error(`Expected an integer >= 2, received ${env.OWC_SPAWN_SWARM_CONCURRENCY}`);
      }
      return parsed ?? 4;
    })(),
    ...(userAgent ? { userAgent } : {}),
    ...(providerStreamIdleMs !== undefined ? { providerStreamIdleMs } : {}),
    compactionThresholdPercent: (() => { const parsed = boundedInteger(env.OWC_COMPACTION_THRESHOLD_PERCENT, 100); if (parsed !== undefined && parsed < 50) throw new Error(`Expected an integer >= 50, received ${env.OWC_COMPACTION_THRESHOLD_PERCENT}`); return parsed ?? 85; })(),
    compactMaxTokens: (() => { const parsed = boundedInteger(env.OWC_COMPACT_MAX_TOKENS, 256_000); if (parsed !== undefined && parsed < 1024) throw new Error(`Expected an integer >= 1024, received ${env.OWC_COMPACT_MAX_TOKENS}`); return parsed ?? 65_536; })(),
    defaultLanguage: env.OWC_DEFAULT_LANGUAGE ?? "zh-CN",
    defaultCurrency: currency(env.OWC_DEFAULT_CURRENCY),
    pythonEnv: pythonEnv(env.OWC_PYTHON_ENV),
    nodeEnv: nodeEnv(env.OWC_NODE_ENV),
    trustProjectExecConfig: env.OWC_TRUST_PROJECT_EXEC_CONFIG === "1" || env.OWC_TRUST_PROJECT_EXEC_CONFIG === "true",
    exchangeRate: {
      ...(env.OWC_EXCHANGE_RATE_URL ? { url: env.OWC_EXCHANGE_RATE_URL } : {}),
      timeoutMs: positiveInteger(env.OWC_EXCHANGE_RATE_TIMEOUT_MS, 5_000),
      ...(env.OWC_USD_CNY_RATE ? { fixedUsdCnyRate: env.OWC_USD_CNY_RATE } : {}),
    },
    models: {
      ...(catalogSyncUrl ? { catalogSyncUrl } : {}),
      ...(pricingSyncUrl ? { pricingSyncUrl } : {}),
      syncIntervalMinutes: boundedNonNegativeInteger(env.OWC_MODELS_SYNC_INTERVAL_MINUTES, 0, MAX_SYNC_INTERVAL_MINUTES),
    },
    updateCheck: {
      enabled: env.OWC_UPDATE_CHECK_ENABLED === "1" || env.OWC_UPDATE_CHECK_ENABLED === "true",
      ...(env.OWC_UPDATE_CHECK_URL ? { url: env.OWC_UPDATE_CHECK_URL } : {}),
      intervalHours: boundedNonNegativeInteger(env.OWC_UPDATE_CHECK_INTERVAL_HOURS, 24, 24 * 30),
    },
    offlineMode: env.OWC_OFFLINE === "1" || env.OWC_OFFLINE === "true",
    proxy: {
      mode: proxyMode(env.OWC_PROXY_MODE),
      ...(env.OWC_PROXY_HTTP ? { httpProxy: env.OWC_PROXY_HTTP } : {}),
      ...(env.OWC_PROXY_HTTPS ? { httpsProxy: env.OWC_PROXY_HTTPS } : {}),
      ...(env.OWC_PROXY_NO_PROXY ? { noProxy: env.OWC_PROXY_NO_PROXY } : {}),
    },
    ...(allowPaths !== undefined || jobMemoryMB !== undefined || jobMaxProcesses !== undefined
      ? {
          sandbox: {
            ...(allowPaths !== undefined ? { allowPaths } : {}),
            ...(jobMemoryMB !== undefined || jobMaxProcesses !== undefined
              ? { jobObject: {
                  ...(jobMemoryMB !== undefined ? { memoryMB: jobMemoryMB } : {}),
                  ...(jobMaxProcesses !== undefined ? { maxProcesses: jobMaxProcesses } : {}),
                } }
              : {}),
          },
        }
      : {}),
  };
}
