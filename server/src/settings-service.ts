import { DEFAULT_SESSION_CACHE_IDLE_MINUTES, MAX_SESSION_CACHE_IDLE_MINUTES, setSessionCacheIdleMinutes } from "./cache-policy.js";
import { RUNTIME_MODES, DEFAULT_RUNTIME_MODE, effectiveIdleMinutes, isRuntimeMode, runtimeProfile, type RuntimeMode } from "./runtime-mode.js";
import { setCacheScale } from "./cache-limits.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { writeUtf8Atomically } from "./atomic-file.js";
import { ensureDirWithMode } from "./fs-utils.js";
import type { AgentRunner } from "./agent/agent-runner.js";
import { loadConfig, parseOriginList, defaultCorePath, DEFAULT_CHAT_RUN_TIMEOUT_MS, MAX_CHAT_RUN_TIMEOUT_MS, DEFAULT_ATTACHMENT_TEXT_BUDGET_CHARS, MAX_ATTACHMENT_TEXT_BUDGET_CHARS, SNAPSHOT_BACKENDS, type RoleModelParams, type RoleModelTier, type RoleParamMode, type RoleParamsConfig, type ServerConfig, type SnapshotBackendName } from "./config.js";
import { MAX_SYNC_INTERVAL_MINUTES } from "./remote-sync-scheduler.js";
import { DEFAULT_CORE_REQUEST_TIMEOUT_MS, DEFAULT_EXEC_TIMEOUT_MS, MAX_EXEC_TIMEOUT_MS } from "./exec-timeout.js";
import type { CoreClientLike } from "./core-client.js";
import type { EventBus } from "./events/event-bus.js";
import type { ProviderRegistry } from "./providers/provider.js";
import type { StorageGC } from "./storage-gc.js";
import type { FastModelClient } from "./fast-model.js";
import { isChatInterfaceType } from "./providers/interface-types.js";
import { DEFAULT_FAST_MODEL_TIMEOUT_MS } from "./fast-model.js";
import type { UsageLogCleanupMode } from "./usage-log.js";
import { USAGE_LOG_CLEANUP_MODES } from "./usage-log.js";
import type { ProviderProfilesService } from "./provider-profiles.js";
import type { ModelRegistry } from "./context/model-registry.js";
import type { UpdateChecker } from "./update-checker.js";
import type { NodeEnv, PythonEnv } from "./sessions/types.js";
import type { EffortLevel, ThinkingMode } from "./context/model-profile.js";
import { applyProxyConfig, sanitizeProxyUrl, type ProxyApplyResult, type ProxyConfig, type ProxyMode } from "./proxy.js";
import { setCustomUserAgent } from "./user-agent.js";
import { GITHUB_RELEASES_URL } from "./version.js";
import installDefaultsDocument from "./config/defaults.json" with { type: "json" };

export class SettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsValidationError";
  }
}

type SettingFieldType = "text" | "secret" | "number" | "boolean" | "select" | "pathList";
type SettingValue = string | number | boolean | string[];
type SettingSource = "default" | "env" | "file";

interface SettingOptionView {
  value: string;
  label: string;
}

interface SettingsFieldView {
  key: string;
  label: string;
  type: SettingFieldType;
  options?: SettingOptionView[];
  value: SettingValue | null;
  hasValue: boolean;
  masked?: string;
  source: SettingSource;
  editable: boolean;
  restartRequired: boolean;
  nullable: boolean;
  /** 安装目录默认值；当 source=file 且与 value 不同时，UI 可提示"采纳新默认"。 */
  installDefault?: SettingValue | null;
  description?: string;
}

interface SettingsGroupView {
  id: string;
  label: string;
  fields: SettingsFieldView[];
}

export interface SettingsView {
  groups: SettingsGroupView[];
}

interface FieldSpec {
  key: string;
  group: string;
  label: string;
  type: SettingFieldType;
  env: string;
  defaultValue: SettingValue | null;
  /** 运行时平台相关默认（如 corePath 的 POSIX 布局）；缺省回退安装默认/代码兜底。 */
  runtimeDefault?: () => SettingValue;
  restartRequired: boolean;
  options?: string[];
  fromEnv?: (raw: string) => SettingValue | undefined;
  validate?: (value: SettingValue) => void;
  /** secret 字段的自定义脱敏（如代理 URL 需隐去凭据但保留 host）；缺省用 maskSecret */
  mask?: (value: string) => string;
  description?: string;
}

interface RuntimeDependencies {
  providers: ProviderRegistry;
  core: CoreClientLike;
  agent: AgentRunner;
  events: EventBus;
  gc?: StorageGC;
  fastModel?: FastModelClient;
  profiles?: ProviderProfilesService;
  models?: ModelRegistry;
  updateChecker?: UpdateChecker;
  /** 出站代理热应用；缺省 proxy.ts 的真实全局 dispatcher 安装，测试注入 fake */
  applyProxy?: (config: ProxyConfig) => ProxyApplyResult;
  /** filtered 网络档 sidecar 编排；sandboxProxyDenyList 变更时重写活跃会话的 deny 文件 */
  sandboxProxy?: { refreshDenyFiles(): Promise<void> };
  /** usage-events 清理；usageLogCleanupMode/usageLogRetentionDays 变更时热触发一次 */
  usageLog?: { prune(options: { mode: UsageLogCleanupMode; retentionDays: number }): Promise<number> };
  /** 常驻缓存空闲清扫；sessionCacheIdleMinutes 变更时热触发一次 */
  sweepCaches?: () => void;
  /** 进阶内存上限：相关设置或运行模式变更时立即重评估一次 */
  memoryBudget?: { evaluate(): void };
  /** 模式切换时按新上限立即裁剪缓存 */
  trimCaches?: () => void;
  /** 出站 User-Agent 热应用；缺省 user-agent.ts 的模块级 setter，测试注入 fake 避免串模块状态 */
  userAgentApplier?: (ua: string | null) => void;
}

const GROUPS = [
  { id: "models", label: "模型接入" },
  { id: "modelSelection", label: "模型选择" },
  { id: "general", label: "通用" },
  // 会话默认与上下文/运行在 1.7.x 设置页重排中自 general 拆出；分组 id 仅决定 Web 端渲染归属
  { id: "defaults", label: "会话默认" },
  { id: "context", label: "上下文与运行" },
  { id: "executor", label: "执行器" },
  { id: "service", label: "存储与资源" },
  // 全局权限策略（放行规则/追加高危项）；Web 端在「权限」页签渲染
  { id: "permissions", label: "权限与安全" },
  // 监听地址/端口单独分组：Web 端在"远程访问"页签渲染；分组 id 保持稳定，渲染位置由 Web 端决定
  { id: "network", label: "监听与端口" },
  // 出站代理：Web 端在"联网服务"页签由专门组件渲染（secret 字段按 mask 脱敏）
  { id: "proxy", label: "出站代理" },
  // 联网组：Web 端在「联网服务」页签渲染（联网搜索模式 + 离线模式总开关）
  { id: "webSearch", label: "联网" },
  { id: "exchangeRate", label: "汇率" },
  { id: "updateCheck", label: "更新检查" },
];

const LANGUAGE_OPTIONS = ["zh-CN", "en-US", "zh-TW", "ja-JP", "ko-KR", "fr-FR", "de-DE", "es-ES", "ru-RU"];
const PYTHON_ENV_OPTIONS = ["global", "uv-workspace", "uv-config"];
const NODE_ENV_OPTIONS = ["global", "project", "fnm", "nvm"];
const THINKING_OPTIONS = ["disabled", "adaptive", "enabled"];
const EFFORT_OPTIONS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];
const ROLE_PARAM_MODE_OPTIONS = ["follow", "uniform", "custom"];
const PROXY_MODE_OPTIONS = ["off", "env", "custom"];
const WEB_SEARCH_MODE_OPTIONS = ["local", "model-api"];

export function encodeFastModelSelection(provider: string, model: string): string {
  return JSON.stringify([provider, model]);
}

function decodeFastModelSelection(value: unknown): [provider: string, model: string] | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2 ||
        typeof parsed[0] !== "string" || parsed[0].trim() === "" ||
        typeof parsed[1] !== "string" || parsed[1].trim() === "") return undefined;
    return [parsed[0], parsed[1]];
  } catch { return undefined; }
}

/** 编码为 [provider, model] JSON 串的模型选择键：共享 optionsFor 动态选项与 select 校验逻辑。 */
const MODEL_SELECTION_KEYS = new Set(["fastModel", "defaultModel", "roleModelPremium", "roleModelBalanced", "roleModelCheap"]);

function requireHttpUrl(value: SettingValue): void {
  let parsed: URL;
  try {
    parsed = new URL(String(value));
  } catch {
    throw new SettingsValidationError(`${String(value)} 不是合法的 URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SettingsValidationError("URL 仅支持 http/https");
  }
}

function requirePositiveDecimal(value: SettingValue): void {
  const text = String(value);
  if (!/^\d+(\.\d{1,6})?$/.test(text) || Number(text) <= 0) {
    throw new SettingsValidationError("必须是大于 0 的十进制数");
  }
}

function requireNonEmpty(value: SettingValue): void {
  if (String(value).trim() === "") throw new SettingsValidationError("不能为空");
}

/** 数据目录不能是文件系统根：root 身份下启动 chmod/chown 会波及整机。 */
function requireDataDir(value: SettingValue): void {
  requireNonEmpty(value);
  const resolved = path.resolve(String(value));
  if (resolved === path.parse(resolved).root) throw new SettingsValidationError("数据目录不能是文件系统根目录");
}

function requirePort(value: SettingValue): void {
  if (typeof value !== "number" || value < 1 || value > 65_535) {
    throw new SettingsValidationError("端口必须是 1-65535 的整数");
  }
}

function requireSyncIntervalMinutes(value: SettingValue): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_SYNC_INTERVAL_MINUTES) {
    throw new SettingsValidationError(`必须是 0–${MAX_SYNC_INTERVAL_MINUTES} 的整数`);
  }
}

function requireUpdateCheckIntervalHours(value: SettingValue): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 24 * 30) {
    throw new SettingsValidationError("必须是 0–720 的整数小时");
  }
}

function requireUsageLogCleanupMode(value: SettingValue): void {
  if (typeof value !== "string" || !USAGE_LOG_CLEANUP_MODES.includes(value as UsageLogCleanupMode)) {
    throw new SettingsValidationError("必须是 off / deleted-after-days / all-after-days / deleted-immediate-live-timeout / deleted-immediate-only");
  }
}

function requireUsageLogRetentionDays(value: SettingValue): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 3650) {
    throw new SettingsValidationError("保留天数必须是 1–3650 的整数");
  }
}

function requireSessionCacheIdleMinutes(value: SettingValue): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_SESSION_CACHE_IDLE_MINUTES) {
    throw new SettingsValidationError(`缓存空闲释放必须是 0–${MAX_SESSION_CACHE_IDLE_MINUTES} 的整数（0 = 不释放）`);
  }
}

function requireExecConcurrency(value: SettingValue): void {
  if (value === null) return;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 8) {
    throw new SettingsValidationError("执行并发需为 1–8 的整数，或留空跟随运行模式");
  }
}

function requireRuntimeMode(value: SettingValue): void {
  if (!isRuntimeMode(value)) throw new SettingsValidationError("运行模式必须是 performance、balanced 或 memory");
}

function requireMemoryBudgetMB(value: SettingValue): void {
  if (value === null) return;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 512 || value > 32768) {
    throw new SettingsValidationError("进阶内存上限需为 512–32768 MB 的整数，或留空");
  }
}

function requireNoProxyList(value: SettingValue): void {
  const entries = String(value).split(",").map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0 || entries.length > 64 ||
      entries.some((entry) => entry !== "*" && !/^(\*\.)?\.?[a-z0-9_-]+(\.[a-z0-9_-]+)*(:\d+)?$/i.test(entry))) {
    throw new SettingsValidationError("例外列表需为逗号分隔的主机名或域名后缀（最多 64 项）");
  }
}

function requireExecTimeoutMs(value: SettingValue): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_EXEC_TIMEOUT_MS) {
    throw new SettingsValidationError(`命令超时需为 0–${MAX_EXEC_TIMEOUT_MS} 的整数毫秒（0 = 不限）`);
  }
}

function requireChatRunTimeoutMs(value: SettingValue): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_CHAT_RUN_TIMEOUT_MS) {
    throw new SettingsValidationError(`Chat 运行超时需为 0–${MAX_CHAT_RUN_TIMEOUT_MS} 的整数毫秒（0 = 不限）`);
  }
}

function requireJobMemoryMB(value: SettingValue): void {
  if (typeof value !== "number" || value < 1 || value > 1_048_576) {
    throw new SettingsValidationError("Job 内存上限需为 1–1048576 MB (1 TB)");
  }
}

function requireJobMaxProcesses(value: SettingValue): void {
  if (typeof value !== "number" || value < 1 || value > 4096) {
    throw new SettingsValidationError("Job 进程数上限需为 1–4096");
  }
}

function requireAgentMaxTurns(value: SettingValue): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 1000) {
    throw new SettingsValidationError("单条消息最大轮次需为 1–1000 的整数");
  }
}

function requireAttachmentTextBudget(value: SettingValue): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_ATTACHMENT_TEXT_BUDGET_CHARS) {
    throw new SettingsValidationError(`附件文本直接注入预算需为 0–${MAX_ATTACHMENT_TEXT_BUDGET_CHARS} 的整数（0 = 全部暂存）`);
  }
}

function requireSubAgentMaxTurns(value: SettingValue): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 1000) {
    throw new SettingsValidationError("子代理最大轮次需为 1–1000 的整数");
  }
}

function requireSubAgentConcurrency(value: SettingValue): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 16) {
    throw new SettingsValidationError("子代理并行数需为 1–16 的整数");
  }
}

function requireSpawnSwarmConcurrency(value: SettingValue): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 2 || value > 16) {
    throw new SettingsValidationError("spawn_swarm 并发成员数需为 2–16 的整数（低于 2 无法构成并行 swarm）");
  }
}

function requireUserAgent(value: SettingValue): void {
  if (typeof value !== "string" || value.trim() === "" || value.length > 200 || /[\r\n]/.test(value)) {
    throw new SettingsValidationError("User-Agent 需为不含换行的非空字符串（≤200 字符）");
  }
}

function requireAllowedOrigins(value: SettingValue): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new SettingsValidationError("允许来源列表需为逗号分隔的 http(s) origin 列表");
  }
  try {
    parseOriginList(value);
  } catch (error) {
    throw new SettingsValidationError(`允许来源列表无效：${error instanceof Error ? error.message : String(error)}`);
  }
}

function requireProviderStreamIdleMs(value: SettingValue): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 86_400_000) {
    throw new SettingsValidationError("流空闲超时需为 0–86400000 的整数毫秒（0 表示关闭 idle 超时）");
  }
}

function requireCompactionThresholdPercent(value: SettingValue): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 50 || value > 100) {
    throw new SettingsValidationError("自动压缩水位需为 50–100 的整数百分比（100 表示关闭阈值型强制压缩）");
  }
}

function requireFastModelTimeoutMs(value: SettingValue): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1000 || value > 900_000) {
    throw new SettingsValidationError("快速模型超时需为 1000–900000 的整数毫秒（1s–15min）");
  }
}

function requireCompactMaxTokens(value: SettingValue): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1024 || value > 256_000) {
    throw new SettingsValidationError("压缩输出上限需为 1024–256000 的整数 tokens");
  }
}

function requirePathList(value: SettingValue): void {
  if (!Array.isArray(value) || value.length > 16 || value.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
    throw new SettingsValidationError("允许目录必须是最多 16 项的非空路径列表");
  }
}

function requireDomainList(value: SettingValue): void {
  if (!Array.isArray(value) || value.length > 64 ||
      value.some((entry) => typeof entry !== "string" || !/^\.?[a-z0-9_-]+(\.[a-z0-9_-]+)*$/i.test(entry.trim()))) {
    throw new SettingsValidationError("拦截域名必须是最多 64 项的域名列表（如 example.com）");
  }
}

function requireStringList(value: SettingValue, label: string, max: number): void {
  if (!Array.isArray(value) || value.length > max || value.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
    throw new SettingsValidationError(`${label}必须是最多 ${max} 项的非空字符串列表`);
  }
}

/** 全局放行规则：每行 `tool` 或 `tool|参数前缀`。 */
function requirePermissionRuleList(value: SettingValue): void {
  if (!Array.isArray(value) || value.length > 32) {
    throw new SettingsValidationError("全局放行规则必须是最多 32 项的列表");
  }
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new SettingsValidationError("全局放行规则不能包含空行");
    }
    const separator = entry.indexOf("|");
    const tool = (separator < 0 ? entry : entry.slice(0, separator)).trim();
    const prefix = separator < 0 ? "" : entry.slice(separator + 1).trim();
    if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(tool)) {
      throw new SettingsValidationError(`全局放行规则的工具名无效：${tool}`);
    }
    if (prefix.length > 512 || prefix.includes("\n") || prefix.includes("\r")) {
      throw new SettingsValidationError("全局放行规则的参数前缀必须是不超过 512 字符的单行文本");
    }
  }
}

function parsePermissionRules(lines: readonly string[]): Array<{ tool: string; argumentPrefix?: string }> {
  const rules: Array<{ tool: string; argumentPrefix?: string }> = [];
  for (const line of lines) {
    const raw = line.trim();
    if (!raw) continue;
    const separator = raw.indexOf("|");
    const tool = (separator < 0 ? raw : raw.slice(0, separator)).trim();
    const prefix = separator < 0 ? "" : raw.slice(separator + 1).trim();
    if (tool) rules.push(prefix ? { tool, argumentPrefix: prefix } : { tool });
  }
  return rules;
}

function envStringList(raw: string): SettingValue | undefined {
  const values = raw.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean);
  return values.length > 0 && values.length <= 32 ? values : undefined;
}

function envPermissionRuleList(raw: string): SettingValue | undefined {
  const values = envStringList(raw);
  if (!Array.isArray(values)) return undefined;
  try {
    requirePermissionRuleList(values);
    return values;
  } catch {
    return undefined;
  }
}

function envNumber(raw: string): SettingValue | undefined {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

function envNonNegativeInteger(raw: string): SettingValue | undefined {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function envAttachmentTextBudget(raw: string): SettingValue | undefined {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_ATTACHMENT_TEXT_BUDGET_CHARS ? parsed : undefined;
}

function envCompactionThresholdPercent(raw: string): SettingValue | undefined {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 50 && parsed <= 100 ? parsed : undefined;
}

function envFastModelTimeoutMs(raw: string): SettingValue | undefined {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1000 && parsed <= 900_000 ? parsed : undefined;
}

function envCompactMaxTokens(raw: string): SettingValue | undefined {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1024 && parsed <= 256_000 ? parsed : undefined;
}

function envSyncIntervalMinutes(raw: string): SettingValue | undefined {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_SYNC_INTERVAL_MINUTES ? parsed : undefined;
}

function envPathList(raw: string): SettingValue | undefined {
  const values = raw.split(path.delimiter).map((entry) => entry.trim()).filter(Boolean);
  return values.length > 0 && values.length <= 16 ? values : undefined;
}

function envDomainList(raw: string): SettingValue | undefined {
  const values = raw.split(/[,\n]/).map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  return values.length > 0 && values.length <= 64 ? values : undefined;
}

function envCurrency(raw: string): SettingValue | undefined {
  const normalized = raw.toUpperCase();
  if (normalized === "RMB") return "CNY";
  if (normalized === "USD" || normalized === "CNY") return normalized;
  return undefined;
}

function envBoolean(raw: string): SettingValue | undefined {
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return undefined;
}

function envUpdateCheckIntervalHours(raw: string): SettingValue | undefined {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 24 * 30 ? parsed : undefined;
}

function envProxyMode(raw: string): SettingValue | undefined {
  return raw === "off" || raw === "env" || raw === "custom" ? raw : undefined;
}

function envUsageLogCleanupMode(raw: string): SettingValue | undefined {
  return USAGE_LOG_CLEANUP_MODES.includes(raw as UsageLogCleanupMode) ? raw : undefined;
}

const FIELDS: FieldSpec[] = [
  // 模型目录同步；模型服务商连接由 provider-profiles.json 独立管理。
  { key: "catalogSyncUrl", group: "models", label: "远程模型目录 URL", type: "text", env: "OWC_MODELS_CATALOG_SYNC_URL", defaultValue: null, restartRequired: false, validate: requireHttpUrl, description: "留空则不从远程链接同步模型目录" },
  { key: "pricingSyncUrl", group: "models", label: "远程定价目录 URL", type: "text", env: "OWC_MODELS_PRICING_SYNC_URL", defaultValue: null, restartRequired: false, validate: requireHttpUrl, description: "留空则不从远程链接同步模型定价" },
  { key: "syncIntervalMinutes", group: "models", label: "远程同步间隔（分钟）", type: "number", env: "OWC_MODELS_SYNC_INTERVAL_MINUTES", defaultValue: 0, restartRequired: false, fromEnv: envSyncIntervalMinutes, validate: requireSyncIntervalMinutes, description: `0 表示仅手动同步；大于 0 时按此间隔自动同步，最大 ${MAX_SYNC_INTERVAL_MINUTES} 分钟` },
  { key: "providerStreamIdleMs", group: "models", label: "流空闲超时 (ms)", type: "number", env: "OWC_PROVIDER_STREAM_IDLE_MS", defaultValue: null, restartRequired: true, fromEnv: envNonNegativeInteger, validate: requireProviderStreamIdleMs, description: "SSE 流 idle 超时（半开连接兜底）：0 = 关闭 idle 超时；留空 = 由模型服务商内置默认决定。修改在下次 provider 注册时生效（重启或服务商配置变更）" },
  // 模型选择（modelSelection 组，顺序：会话默认 → 统一参数 → 极致 → 平衡 → 快速 → 廉价）：
  // 模型值统一为 [provider, model] 编码串，全部热生效；快速档直接复用既有 fastModel 键。
  // 四档角色参数各有来源模式：follow 跟随会话主模型 / uniform 使用统一参数 / custom 单独设置。
  { key: "defaultModel", group: "defaults", label: "会话默认模型", type: "select", env: "OWC_DEFAULT_MODEL", defaultValue: null, restartRequired: false, description: "新建会话的默认服务商与模型；留空回落第一个已启用服务商的首个目录模型；模型来自已启用服务商的统一模型目录" },
  { key: "roleParamUniformThinking", group: "modelSelection", label: "统一档位思考", type: "select", env: "OWC_ROLE_PARAM_UNIFORM_THINKING", defaultValue: "disabled", restartRequired: false, options: THINKING_OPTIONS, description: "任一档位参数来源设为「统一设置」时使用的思考开关" },
  { key: "roleParamUniformEffort", group: "modelSelection", label: "统一档位力度", type: "select", env: "OWC_ROLE_PARAM_UNIFORM_EFFORT", defaultValue: "none", restartRequired: false, options: EFFORT_OPTIONS, description: "任一档位参数来源设为「统一设置」时使用的思考力度；none 表示不设置（跟随模型默认）" },
  { key: "roleModelPremium", group: "modelSelection", label: "极致档模型", type: "select", env: "OWC_ROLE_MODEL_PREMIUM", defaultValue: null, restartRequired: false, description: "子代理 premium（极致）角色使用的模型：高难度推理/深度评审；未配置时回落平衡档" },
  { key: "roleParamModePremium", group: "modelSelection", label: "极致档参数来源", type: "select", env: "OWC_ROLE_PARAM_MODE_PREMIUM", defaultValue: "follow", restartRequired: false, options: ROLE_PARAM_MODE_OPTIONS, description: "follow = 跟随会话主模型的思考开关与力度；uniform = 使用统一档位参数；custom = 使用极致档单独参数" },
  { key: "roleParamPremiumThinking", group: "modelSelection", label: "极致档思考", type: "select", env: "OWC_ROLE_PARAM_PREMIUM_THINKING", defaultValue: "disabled", restartRequired: false, options: THINKING_OPTIONS, description: "极致档参数来源为「单独设置」时生效" },
  { key: "roleParamPremiumEffort", group: "modelSelection", label: "极致档力度", type: "select", env: "OWC_ROLE_PARAM_PREMIUM_EFFORT", defaultValue: "none", restartRequired: false, options: EFFORT_OPTIONS, description: "极致档参数来源为「单独设置」时生效；none 表示不设置" },
  { key: "roleModelBalanced", group: "modelSelection", label: "平衡档模型", type: "select", env: "OWC_ROLE_MODEL_BALANCED", defaultValue: null, restartRequired: false, description: "子代理 balanced（平衡）角色使用的模型：未指定角色时子代理默认走此档；未配置时回落会话默认" },
  { key: "roleParamModeBalanced", group: "modelSelection", label: "平衡档参数来源", type: "select", env: "OWC_ROLE_PARAM_MODE_BALANCED", defaultValue: "follow", restartRequired: false, options: ROLE_PARAM_MODE_OPTIONS, description: "follow = 跟随会话主模型的思考开关与力度；uniform = 使用统一档位参数；custom = 使用平衡档单独参数" },
  { key: "roleParamBalancedThinking", group: "modelSelection", label: "平衡档思考", type: "select", env: "OWC_ROLE_PARAM_BALANCED_THINKING", defaultValue: "disabled", restartRequired: false, options: THINKING_OPTIONS, description: "平衡档参数来源为「单独设置」时生效" },
  { key: "roleParamBalancedEffort", group: "modelSelection", label: "平衡档力度", type: "select", env: "OWC_ROLE_PARAM_BALANCED_EFFORT", defaultValue: "none", restartRequired: false, options: EFFORT_OPTIONS, description: "平衡档参数来源为「单独设置」时生效；none 表示不设置" },
  // 内部低延迟任务复用已启用模型服务商，不维护第二套端点或密钥。
  { key: "fastModel", group: "modelSelection", label: "快速模型", type: "select", env: "OWC_FAST_MODEL", defaultValue: null, restartRequired: false, description: "用于上下文压缩和内容透镜，同时作为子代理 fast（快速）角色；模型来自已启用服务商的统一模型目录" },
  { key: "roleParamModeFast", group: "modelSelection", label: "快速档参数来源", type: "select", env: "OWC_ROLE_PARAM_MODE_FAST", defaultValue: "custom", restartRequired: false, options: ROLE_PARAM_MODE_OPTIONS, description: "follow = 跟随会话主模型的思考开关与力度；uniform = 使用统一档位参数；custom = 使用快速档单独参数（默认）" },
  { key: "fastModelThinking", group: "modelSelection", label: "快速档思考", type: "select", env: "OWC_FAST_MODEL_THINKING", defaultValue: "disabled", restartRequired: false, options: THINKING_OPTIONS, description: "快速档参数来源为「单独设置」时生效；「跟随主模型」时压缩/内容透镜等内部任务仍以该值兜底" },
  { key: "fastModelEffort", group: "modelSelection", label: "快速档力度", type: "select", env: "OWC_FAST_MODEL_EFFORT", defaultValue: "none", restartRequired: false, options: EFFORT_OPTIONS, description: "快速档参数来源为「单独设置」时生效；none 表示不设置" },
  { key: "fastModelTimeoutMs", group: "modelSelection", label: "快速模型超时（毫秒）", type: "number", env: "OWC_FAST_MODEL_TIMEOUT_MS", defaultValue: DEFAULT_FAST_MODEL_TIMEOUT_MS, restartRequired: false, fromEnv: envFastModelTimeoutMs, validate: requireFastModelTimeoutMs, description: "快速模型单次请求的超时上限（1000–900000，默认 60000）；压缩/内容透镜等超时后按失败重试，思考型快速模型较慢时可调大" },
  { key: "roleModelCheap", group: "modelSelection", label: "廉价档模型", type: "select", env: "OWC_ROLE_MODEL_CHEAP", defaultValue: null, restartRequired: false, description: "子代理 cheap（廉价）角色使用的模型：批量、低风险的分发任务；未配置时回落平衡档" },
  { key: "roleParamModeCheap", group: "modelSelection", label: "廉价档参数来源", type: "select", env: "OWC_ROLE_PARAM_MODE_CHEAP", defaultValue: "follow", restartRequired: false, options: ROLE_PARAM_MODE_OPTIONS, description: "follow = 跟随会话主模型的思考开关与力度；uniform = 使用统一档位参数；custom = 使用廉价档单独参数" },
  { key: "roleParamCheapThinking", group: "modelSelection", label: "廉价档思考", type: "select", env: "OWC_ROLE_PARAM_CHEAP_THINKING", defaultValue: "disabled", restartRequired: false, options: THINKING_OPTIONS, description: "廉价档参数来源为「单独设置」时生效" },
  { key: "roleParamCheapEffort", group: "modelSelection", label: "廉价档力度", type: "select", env: "OWC_ROLE_PARAM_CHEAP_EFFORT", defaultValue: "none", restartRequired: false, options: EFFORT_OPTIONS, description: "廉价档参数来源为「单独设置」时生效；none 表示不设置" },
  // 通用（热生效）
  { key: "defaultLanguage", group: "general", label: "默认语言", type: "select", env: "OWC_DEFAULT_LANGUAGE", defaultValue: "zh-CN", restartRequired: false, options: LANGUAGE_OPTIONS },
  { key: "defaultCurrency", group: "general", label: "默认货币", type: "select", env: "OWC_DEFAULT_CURRENCY", defaultValue: "CNY", restartRequired: false, options: ["USD", "CNY"], fromEnv: envCurrency },
  // Chat 模式开关（热生效）：web 侧据此显示 chat/workbench 切换，默认关闭
  { key: "chatModeEnabled", group: "general", label: "启用 Chat 模式", type: "boolean", env: "OWC_CHAT_MODE_ENABLED", defaultValue: false, restartRequired: false, fromEnv: envBoolean, description: "默认关闭；开启后界面显示 Chat / Workbench 模式切换，可使用 ChatGPT 风格对话模式" },
  // 出站 User-Agent（热生效）：留空使用官方默认 owc/openwebcode{version}；agent-presets 扩展的拟态 UA 优先于自定义值；
  // 更新检查/更新应用链路恒走官方 UA，不受此项影响
  { key: "userAgent", group: "webSearch", label: "出站 User-Agent", type: "text", env: "OWC_USER_AGENT", defaultValue: null, restartRequired: false, validate: requireUserAgent, description: "自定义所有出站 HTTP 请求的 User-Agent（联网搜索/抓取、模型 API、MCP 等）；留空 = 官方默认 owc/openwebcode{版本号}；不含换行、≤200 字符。Agent 预设激活时以拟态值为准" },
  // 离线模式（热生效）：只关 server 自身的遥测/更新/同步类出站（更新检查、远程目录/定价后台同步、
  // 汇率在线刷新）；provider API、web_search/web_fetch、MCP 与扩展联网等用户/agent 主动网络行为不受影响。
  // 归联网组：Web 端在「联网服务」页签渲染。
  { key: "offlineMode", group: "webSearch", label: "离线模式", type: "boolean", env: "OWC_OFFLINE", defaultValue: false, restartRequired: false, fromEnv: envBoolean, description: "关闭 server 自身的启动期/周期性出站：更新检查、远程模型目录/定价后台同步、汇率在线刷新；不影响模型 API、联网搜索/抓取、MCP 与扩展联网" },
  // 会话默认（新建会话预填；热生效）
  { key: "defaultEffort", group: "defaults", label: "默认思考力度", type: "select", env: "OWC_DEFAULT_EFFORT", defaultValue: "none", restartRequired: false, options: EFFORT_OPTIONS, description: "新建会话的思考力度；none 表示不设置（跟随模型默认），模型声明不支持所选力度时静默跳过" },
  { key: "defaultSnapshotMode", group: "defaults", label: "默认快照方式", type: "select", env: "OWC_DEFAULT_SNAPSHOT_MODE", defaultValue: "auto", restartRequired: false, options: ["auto", "manual"], description: "新建会话的检查点创建方式：auto = 每轮用户消息前自动创建；manual = 仅手动创建" },
  { key: "snapshotBackend", group: "defaults", label: "快照后端", type: "select", env: "OWC_SNAPSHOT_BACKEND", defaultValue: "auto", restartRequired: false, options: ["auto", ...SNAPSHOT_BACKENDS], description: "新建会话的快照后端偏好；auto = 按探测链自动选择（btrfs/zfs/overlayfs → git-shadow）；指定后端在当前工作区不可用时回落自动并告警" },
  // 上下文与运行（热生效）
  { key: "compactionThresholdPercent", group: "context", label: "自动压缩水位（%）", type: "number", env: "OWC_COMPACTION_THRESHOLD_PERCENT", defaultValue: 85, restartRequired: false, fromEnv: envCompactionThresholdPercent, validate: requireCompactionThresholdPercent, description: "上下文占用达到该水位时自动压缩（50–100）；建议压缩水位为该值减 15 个百分点；100 表示关闭阈值型强制压缩（Provider 上下文溢出时仍会触发一次安全压缩）。核心安全网，不随 context-saver 扩展开关" },
  { key: "compactMaxTokens", group: "context", label: "压缩输出上限（tokens）", type: "number", env: "OWC_COMPACT_MAX_TOKENS", defaultValue: 65536, restartRequired: false, fromEnv: envCompactMaxTokens, validate: requireCompactMaxTokens, description: "上下文压缩时快速模型的输出上限（1024–256000）；思考型快速模型（fastModelThinking）需要较大余量，缺省 65536" },
  { key: "agentMaxTurns", group: "context", label: "单条消息最大轮次", type: "number", env: "OWC_AGENT_MAX_TURNS", defaultValue: 50, restartRequired: false, fromEnv: envNumber, validate: requireAgentMaxTurns, description: "每条用户消息允许的最大 agent 轮次，达到后当前任务以失败收尾；长任务可调大（1–1000）" },
  { key: "attachmentTextBudgetChars", group: "context", label: "附件文本直接注入预算（字符）", type: "number", env: "OWC_ATTACHMENT_TEXT_BUDGET_CHARS", defaultValue: DEFAULT_ATTACHMENT_TEXT_BUDGET_CHARS, restartRequired: false, fromEnv: envAttachmentTextBudget, validate: requireAttachmentTextBudget, description: `用户消息附件中的文本文件在总预算内直接内联进模型上下文；超出或单文件超过预算时暂存内存，由模型调用 read_attachment 分段读取（0–${MAX_ATTACHMENT_TEXT_BUDGET_CHARS}，0 = 全部暂存）` },
  { key: "chatRunTimeoutMs", group: "context", label: "Chat 单次运行超时 (ms)", type: "number", env: "OWC_CHAT_RUN_TIMEOUT_MS", defaultValue: DEFAULT_CHAT_RUN_TIMEOUT_MS, restartRequired: false, fromEnv: envNonNegativeInteger, validate: requireChatRunTimeoutMs, description: "Chat 模式单次运行的总时长兜底（0 = 不限）；默认 30 分钟，达到后中止当前 run 并保留已生成内容" },
  { key: "subAgentMaxTurns", group: "context", label: "子代理最大轮次", type: "number", env: "OWC_SUB_AGENT_MAX_TURNS", defaultValue: 100, restartRequired: false, fromEnv: envNumber, validate: requireSubAgentMaxTurns, description: "子代理（subagent / spawn_swarm / 手动启动）的默认最大轮次；subagent / spawn_swarm 可传 maxTurns 参数按次覆盖（1–1000）" },
  { key: "subAgentConcurrency", group: "context", label: "子代理并行数", type: "number", env: "OWC_SUB_AGENT_CONCURRENCY", defaultValue: 2, restartRequired: false, fromEnv: envNumber, validate: requireSubAgentConcurrency, description: "同一消息内多个 subagent 调用同时运行的数量上限（1–16，默认 2）：只限制并行数、不限制总执行数量——超出上限的调用排队依次执行。1 = 逐条串行；调大后（如 4）同一消息里的多个子代理可同时运行。spawn_swarm 成员并发由下一项单独控制" },
  { key: "spawnSwarmConcurrency", group: "context", label: "spawn_swarm 并发成员数", type: "number", env: "OWC_SPAWN_SWARM_CONCURRENCY", defaultValue: 4, restartRequired: false, fromEnv: envNumber, validate: requireSpawnSwarmConcurrency, description: "spawn_swarm 单次派发同时运行的成员数（2–16，默认 4）；成员总数上限仍为 16。spawn_swarm 是并行编排，低于 2 无法构成并行 swarm" },
  // 执行器
  { key: "corePath", group: "executor", label: "执行器路径", type: "text", env: "OWC_CORE_PATH", defaultValue: "../build/Debug/owc-exec.exe", runtimeDefault: () => defaultCorePath(), restartRequired: true, validate: requireNonEmpty },
  { key: "coreRequestTimeoutMs", group: "executor", label: "执行器请求超时 (ms)", type: "number", env: "OWC_CORE_REQUEST_TIMEOUT_MS", defaultValue: DEFAULT_CORE_REQUEST_TIMEOUT_MS, restartRequired: false, fromEnv: envNumber },
  { key: "execTimeoutMs", group: "executor", label: "命令超时 (ms)", type: "number", env: "OWC_EXEC_TIMEOUT_MS", defaultValue: DEFAULT_EXEC_TIMEOUT_MS, restartRequired: false, fromEnv: envNonNegativeInteger, validate: requireExecTimeoutMs, description: "前台/后台 bash 与持久 shell 共用的软超时（0 = 不限）；默认 30 分钟。RPC 等待自动取该值 + 10 秒" },
  { key: "sandboxAllowPaths", group: "executor", label: "沙盒额外允许目录", type: "pathList", env: "OWC_SANDBOX_ALLOW_PATHS", defaultValue: [], restartRequired: true, fromEnv: envPathList, validate: requirePathList, description: "每行一个目录，最多 16 个；执行时与会话工作目录合并并去重" },
  // 目录浏览根（热生效）：新建会话对话框的目录浏览器可遍历范围；留空默认家目录
  { key: "browseRoots", group: "executor", label: "目录浏览根", type: "pathList", env: "OWC_BROWSE_ROOTS", defaultValue: [], restartRequired: false, fromEnv: envPathList, validate: requirePathList, description: "新建会话时目录浏览器可遍历的根目录列表，每行一个绝对路径；留空则默认为用户家目录" },
  // filtered 网络档（Windows AppContainer）的 sidecar 代理拦截清单：热生效，sidecar 按 mtime 自重读
  { key: "sandboxProxyDenyList", group: "executor", label: "沙盒代理拦截域名", type: "pathList", env: "OWC_SANDBOX_PROXY_DENY_LIST", defaultValue: [], restartRequired: false, fromEnv: envDomainList, validate: requireDomainList, description: "filtered 网络档生效：每行一个域名（如 example.com，含其子域名），最多 64 个；命中的请求被沙盒代理拒绝（403），保存后对活跃会话热生效" },
  // 项目级执行入口配置（热生效）：.owc/hooks.json（宿主身份执行 shell）与 .owc/mcp.json（spawn 任意命令）
  // 默认不信任——克隆/下载的仓库可能自带这两个文件，打开会话即执行。开启前确认项目来源可信。
  { key: "trustProjectExecConfig", group: "executor", label: "信任项目级执行配置", type: "boolean", env: "OWC_TRUST_PROJECT_EXEC_CONFIG", defaultValue: false, restartRequired: false, fromEnv: envBoolean, description: "开启后才读取工作区内 .owc/hooks.json（事件钩子，宿主身份执行 shell）与 .owc/mcp.json（MCP server 配置，spawn 任意命令）；默认关闭，防止克隆来的恶意仓库携带执行入口配置。跳过时每个会话收到一次 hook.project_config_untrusted 通知" },
  // 全局权限策略（热生效）：放行规则与追加高危项对所有会话生效；会话规则优先匹配。
  { key: "permissionGlobalRules", group: "permissions", label: "全局放行规则", type: "pathList", env: "OWC_PERMISSION_GLOBAL_RULES", defaultValue: [], restartRequired: false, fromEnv: envPermissionRuleList, validate: requirePermissionRuleList, description: "每行一条，最多 32 条：`tool` 或 `tool|参数前缀`（如 `bash|git status`、`web_fetch|https://docs.example.com`）。对所有会话生效；会话内 allow_always 规则优先。显式规则可覆盖高危分类，请只放行可信操作" },
  { key: "permissionHighRiskCommands", group: "permissions", label: "追加高危命令", type: "pathList", env: "OWC_PERMISSION_HIGH_RISK_COMMANDS", defaultValue: [], restartRequired: false, fromEnv: envStringList, validate: (value) => requireStringList(value, "追加高危命令", 32), description: "每行一个命令前缀（最多 32 个），命中后强制人工确认（yolo 除外）；内置高危基线不可关闭，这里只追加" },
  { key: "permissionHighRiskTools", group: "permissions", label: "追加高危工具", type: "pathList", env: "OWC_PERMISSION_HIGH_RISK_TOOLS", defaultValue: [], restartRequired: false, fromEnv: envStringList, validate: (value) => requireStringList(value, "追加高危工具", 32), description: "每行一个工具名（最多 32 个），命中后强制人工确认（yolo 除外）；MCP/扩展工具也可填写" },
  { key: "pythonEnv", group: "executor", label: "Python 环境", type: "select", env: "OWC_PYTHON_ENV", defaultValue: "global", restartRequired: false, options: PYTHON_ENV_OPTIONS, description: "全局默认：bash 工具的 python 运行环境。global = 本机已有环境；uv-workspace = 在项目工作区 .owc/venv 创建 uv 虚拟环境；uv-config = 在数据目录 venvs/ 创建 uv 虚拟环境（POSIX 沙盒内读写挂载该 venv 目录，pip install 仅落进 venv，无法写入系统环境）。会话可在顶栏单独覆盖" },
  { key: "nodeEnv", group: "executor", label: "Node 环境", type: "select", env: "OWC_NODE_ENV", defaultValue: "global", restartRequired: false, options: NODE_ENV_OPTIONS, description: "全局默认：bash 工具的 node 运行环境。global = 本机已有环境；project = 工作区 node_modules/.bin 前置 PATH；fnm / nvm = 版本管理器激活（fnm 不支持 cmd；nvm 仅 POSIX bash/sh），POSIX 沙盒内读写挂载版本管理器目录，npm i -g 等安装仅落进该目录，无法写入整机环境。会话可在顶栏单独覆盖" },
  // 进程树资源限制（Windows Job Object / POSIX RLIMIT，重启生效）：注入 CoreRouter 全局下发，留空由 core 用默认值
  { key: "jobObjectMemoryMB", group: "executor", label: "Job 内存上限 (MB)", type: "number", env: "OWC_JOB_MEMORY_MB", defaultValue: null, restartRequired: true, fromEnv: envNumber, validate: requireJobMemoryMB, description: "进程树提交内存上限，缺省 4096；Windows 走 Job Object，POSIX 走 RLIMIT_AS。显式会话/工具限制优先" },
  { key: "jobObjectMaxProcesses", group: "executor", label: "Job 进程数上限", type: "number", env: "OWC_JOB_MAX_PROCESSES", defaultValue: null, restartRequired: true, fromEnv: envNumber, validate: requireJobMaxProcesses, description: "进程树活跃进程上限，缺省 64；Windows 走 Job Object，POSIX 走 RLIMIT_NPROC。显式会话/工具限制优先" },
  { key: "gcMaxBytes", group: "service", label: "存储上限 (字节)", type: "number", env: "OWC_GC_MAX_BYTES", defaultValue: 2_147_483_648, restartRequired: false, fromEnv: envNumber, description: "会话 artifacts 全局 LRU 上限，超出后从最旧开始清理" },
  // usage-events 清理（热生效）：模式 + 保留天数；off = 不清理（默认，保持历史行为）
  { key: "usageLogCleanupMode", group: "service", label: "用量日志清理模式", type: "select", env: "OWC_USAGE_LOG_CLEANUP_MODE", defaultValue: "off", restartRequired: false, options: USAGE_LOG_CLEANUP_MODES, fromEnv: envUsageLogCleanupMode, validate: requireUsageLogCleanupMode, description: "off = 不清理；deleted-after-days = 仅已删除会话的事件保留超过指定天数后清理（未删除保留）；all-after-days = 所有事件超过指定天数后清理，不分会话；deleted-immediate-live-timeout = 已删除会话的事件立即清理，未删除超过指定天数后清理；deleted-immediate-only = 已删除会话的事件立即清理，未删除不清理" },
  { key: "usageLogRetentionDays", group: "service", label: "用量日志保留天数", type: "number", env: "OWC_USAGE_LOG_RETENTION_DAYS", defaultValue: 365, restartRequired: false, fromEnv: envNumber, validate: requireUsageLogRetentionDays, description: "配合清理模式使用的保留天数（1–3650）；仅 after-days / live-timeout 分支生效" },
  // 常驻缓存的空闲释放（热生效）：0 = 不逐出（长跑常驻换更少的重读）
  { key: "sessionCacheIdleMinutes", group: "service", label: "缓存空闲释放（分钟）", type: "number", env: "OWC_SESSION_CACHE_IDLE_MINUTES", defaultValue: DEFAULT_SESSION_CACHE_IDLE_MINUTES, restartRequired: false, fromEnv: envNumber, validate: requireSessionCacheIdleMinutes, description: "打开过的会话/索引在多久没有访问后释放内存（0–1440 分钟；0 = 不释放，常驻更快但占用更高）" },
  { key: "execConcurrency", group: "service", label: "长命令执行并发", type: "number", env: "OWC_EXEC_CONCURRENCY", defaultValue: null, restartRequired: false, fromEnv: envNumber, validate: requireExecConcurrency, description: "同时执行的长命令数量（1–8）；留空跟随运行模式（性能 4 / 平衡 2 / 内存 1）。超出部分按会话公平排队；排队不消耗命令超时，可在性能面板取消" },
  { key: "runtimeMode", group: "service", label: "运行模式", type: "select", env: "OWC_RUNTIME_MODE", defaultValue: DEFAULT_RUNTIME_MODE, restartRequired: false, options: [...RUNTIME_MODES], validate: requireRuntimeMode, description: "性能优先 = 更大缓存/更高并发/预取；平衡 = 默认；内存优先 = 更小缓存/更低并发/更快释放。缓存上限始终受安全边界约束" },
  { key: "memoryBudgetEnabled", group: "service", label: "启用进阶内存上限", type: "boolean", env: "OWC_MEMORY_BUDGET_ENABLED", defaultValue: false, restartRequired: false, fromEnv: envBoolean, description: "开启后按 server + core + 扩展宿主三进程 RSS 判断；超过上限先温和压缩，仍超再全量压缩。浏览器堆单独按模式控制，不纳入该阈值" },
  { key: "memoryBudgetMB", group: "service", label: "进阶内存上限 (MB)", type: "number", env: "OWC_MEMORY_BUDGET_MB", defaultValue: null, restartRequired: false, fromEnv: envNumber, validate: requireMemoryBudgetMB, description: "512–32768 MB；留空表示不设置。超过上限触发压缩，低于上限 90% 自动恢复模式行为" },
  // 监听（重启生效）；Web 端归入"远程访问"页签
  { key: "host", group: "network", label: "监听地址", type: "text", env: "OWC_HOST", defaultValue: "127.0.0.1", restartRequired: true, validate: requireNonEmpty },
  { key: "port", group: "network", label: "监听端口", type: "number", env: "OWC_PORT", defaultValue: 3210, restartRequired: true, fromEnv: envNumber, validate: requirePort },
  // 浏览器来源白名单（重启生效）：留空 = 同源自动放行；显式填写后维持严格列表
  { key: "allowedOrigins", group: "network", label: "允许来源列表", type: "text", env: "OWC_ALLOWED_ORIGINS", defaultValue: null, restartRequired: true, validate: requireAllowedOrigins, description: "逗号分隔的浏览器来源白名单（如 https://a.example.com,https://b.example.com，≤16 个，纯 http(s) origin 不含路径）；留空 = 与请求 Host 同源的浏览器自动放行，访问令牌仍是唯一凭证" },
  {
    key: "dataDir",
    group: "service",
    label: "数据目录",
    type: "text",
    env: "OWC_DATA_DIR",
    defaultValue: "../.openwebcode",
    restartRequired: true,
    validate: requireDataDir,
    description: "显式 OWC_DATA_DIR 优先；安装启动器未设置时注入 Windows %USERPROFILE%\\openwebcode 或 Linux ${XDG_DATA_HOME:-~/.local/share}/openwebcode。仅直接运行 server/dist/index.js 才以相对 server 目录的 ../.openwebcode 作为启动/设置目录；环境变量未设时，此处保存的值会在重启后决定业务数据目录。建议填写绝对路径。",
  },
  // 汇率（重启生效）
  { key: "exchangeRateUrl", group: "exchangeRate", label: "汇率接口 URL", type: "text", env: "OWC_EXCHANGE_RATE_URL", defaultValue: null, restartRequired: true, validate: requireHttpUrl },
  { key: "exchangeRateTimeoutMs", group: "exchangeRate", label: "汇率请求超时 (ms)", type: "number", env: "OWC_EXCHANGE_RATE_TIMEOUT_MS", defaultValue: 5_000, restartRequired: true, fromEnv: envNumber },
  { key: "fixedUsdCnyRate", group: "exchangeRate", label: "固定美元汇率", type: "text", env: "OWC_USD_CNY_RATE", defaultValue: null, restartRequired: true, validate: requirePositiveDecimal, description: "填写后跳过在线汇率" },
  // 更新检查（默认关闭，热生效）：周期性查询 GitHub Releases 最新版本，结果仅在设置页静默展示
  { key: "updateCheckEnabled", group: "updateCheck", label: "启用更新检查", type: "boolean", env: "OWC_UPDATE_CHECK_ENABLED", defaultValue: false, restartRequired: false, fromEnv: envBoolean, description: "默认关闭；启用后周期性查询 GitHub Releases 最新版本" },
  { key: "updateCheckUrl", group: "updateCheck", label: "更新检查 URL", type: "text", env: "OWC_UPDATE_CHECK_URL", defaultValue: GITHUB_RELEASES_URL, restartRequired: false, validate: requireHttpUrl, description: "GitHub Releases API 端点" },
  { key: "updateCheckIntervalHours", group: "updateCheck", label: "检查间隔（小时）", type: "number", env: "OWC_UPDATE_CHECK_INTERVAL_HOURS", defaultValue: 24, restartRequired: false, fromEnv: envUpdateCheckIntervalHours, validate: requireUpdateCheckIntervalHours, description: "0 表示仅手动检查；最大 720 小时" },
  // 出站代理（热生效）：作用于模型 API、联网搜索/抓取、更新检测与在线更新等全部 Node 侧出站请求。
  // 代理 URL 可能含凭据，按 secret 处理（view 仅返回脱敏值，自定义 mask 保留 host 便于辨认）。
  { key: "proxyMode", group: "proxy", label: "出站代理模式", type: "select", env: "OWC_PROXY_MODE", defaultValue: "env", restartRequired: false, options: PROXY_MODE_OPTIONS, fromEnv: envProxyMode, description: "off = 全部直连；env = 跟随 HTTPS_PROXY/HTTP_PROXY/NO_PROXY 环境变量；custom = 使用下方自定义代理地址" },
  { key: "proxyHttp", group: "proxy", label: "HTTP 代理", type: "secret", env: "OWC_PROXY_HTTP", defaultValue: null, restartRequired: false, validate: requireHttpUrl, mask: sanitizeProxyUrl, description: "形如 http://127.0.0.1:7890，可含凭据；仅自定义模式生效；HTTPS 代理留空时兼作其回退" },
  { key: "proxyHttps", group: "proxy", label: "HTTPS 代理", type: "secret", env: "OWC_PROXY_HTTPS", defaultValue: null, restartRequired: false, validate: requireHttpUrl, mask: sanitizeProxyUrl, description: "访问 https 目标时使用的代理；留空回退 HTTP 代理" },
  { key: "proxyNoProxy", group: "proxy", label: "代理例外列表", type: "text", env: "OWC_PROXY_NO_PROXY", defaultValue: null, restartRequired: false, validate: requireNoProxyList, description: "逗号分隔的主机名或域名后缀（如 internal.example.com），这些地址跳过代理；本机回环地址始终跳过" },
  // 联网搜索模式（热生效）：local = 本地 web_search 工具经联网服务商执行；model-api = 由模型服务商在
  // 服务端执行（请求级 serverWebSearch 标记，仅 OpenAI Responses 接口生效，此时本地 web_search 不再注入，
  // 非 Responses 接口的会话将没有搜索能力）；web_fetch 两种模式均不受影响。
  { key: "webSearchMode", group: "webSearch", label: "联网搜索模式", type: "select", env: "OWC_WEB_SEARCH_MODE", defaultValue: "local", restartRequired: false, options: WEB_SEARCH_MODE_OPTIONS, description: "local = 本地 web_search 工具经联网服务商执行；model-api = 由模型服务商在服务端执行（仅 OpenAI Responses 接口生效，此时本地 web_search 不再注入）；web_fetch 两种模式均可用" },
];

const FIELD_MAP = new Map(FIELDS.map((field) => [field.key, field]));

/**
 * 安装目录默认配置（config/defaults.json，随构建发布、跟随更新）。
 * 数据目录的 server-settings.json 只存用户覆盖；effectiveValue 按
 * env > 用户覆盖 > 安装默认 > 代码兜底（FIELDS.defaultValue）组合。
 */
const INSTALL_DEFAULTS = new Map<string, SettingValue>(
  Object.entries(installDefaultsDocument as Record<string, unknown>)
    .filter(([, value]) => value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean" ||
      (Array.isArray(value) && value.every((entry) => typeof entry === "string")))
    .map(([key, value]) => [key, value as SettingValue]),
);

function maskSecret(value: string): string {
  if (value.length <= 12) return "••••••";
  return `${value.slice(0, 7)}…${value.slice(-4)}`;
}

function sameSettingValue(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) &&
      left.length === right.length && left.every((value, index) => value === right[index]);
  }
  return left === right;
}

export class SettingsService {
  private overrides: Record<string, SettingValue> = {};
  private deps: RuntimeDependencies | undefined;
  /** effective() 快照缓存：设置不变时热路径复用同一对象，update 提交 overrides 后失效。 */
  private cachedEffective: ServerConfig | undefined;

  private constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly filePath: string,
  ) {}

  static async load(options: { env: NodeJS.ProcessEnv; filePath: string }): Promise<SettingsService> {
    const service = new SettingsService(options.env, options.filePath);
    try {
      const raw = await readFile(options.filePath, "utf8");
      const parsed = JSON.parse(raw) as { overrides?: unknown };
      if (parsed && typeof parsed === "object" && parsed.overrides && typeof parsed.overrides === "object") {
        for (const [key, value] of Object.entries(parsed.overrides as Record<string, unknown>)) {
          // 未知键不再进入内存，并会在下一次持久化时从文件中消失；
          // 非法值同样忽略，避免损坏的 interval 被 Node timer 钳制为 1 ms。
          const field = FIELD_MAP.get(key);
          if (!field) continue;
          if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" ||
              (Array.isArray(value) && value.every((entry) => typeof entry === "string"))) {
            try {
              service.validateValue(field, value);
              service.overrides[key] = value;
            } catch {
              // Invalid persisted values fall back to the field default.
            }
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        process.stderr.write(`[settings] 无法读取 ${options.filePath}，按无覆盖处理：${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    return service;
  }

  bind(deps: RuntimeDependencies): void {
    this.deps = deps;
  }

  private envValue(field: FieldSpec): SettingValue | undefined {
    const raw = this.env[field.env];
    if (raw === undefined || raw === "") return undefined;
    if (field.fromEnv) return field.fromEnv(raw);
    return raw;
  }

  private source(field: FieldSpec): SettingSource {
    if (this.envValue(field) !== undefined) return "env";
    if (field.key in this.overrides) return "file";
    return "default";
  }

  /** 安装目录默认值（config/defaults.json）；缺失时回退代码内 FIELDS.defaultValue。 */
  private installDefault(field: FieldSpec): SettingValue | null {
    return INSTALL_DEFAULTS.has(field.key) ? INSTALL_DEFAULTS.get(field.key)! : field.defaultValue;
  }

  private effectiveValue(field: FieldSpec): SettingValue | null {
    const fromEnv = this.envValue(field);
    if (fromEnv !== undefined) return fromEnv;
    if (field.key in this.overrides) return this.overrides[field.key]!;
    return field.runtimeDefault?.() ?? this.installDefault(field);
  }

  private optionsFor(field: FieldSpec): SettingOptionView[] | undefined {
    if (!MODEL_SELECTION_KEYS.has(field.key)) {
      return field.options?.map((value) => ({ value, label: value }));
    }
    const enabled = new Set(this.deps?.profiles?.modelProfiles()
      .filter((profile) => profile.enabled && isChatInterfaceType(profile.interfaceType))
      .map((profile) => profile.id) ?? []);
    const options = (this.deps?.models?.list() ?? [])
      .filter((model) => enabled.has(model.provider) && model.capabilities.decision !== true)
      .map((model) => ({
        value: encodeFastModelSelection(model.provider, model.id),
        label: `${model.id}【${model.provider}】`,
      }))
      .sort((left, right) => left.label.localeCompare(right.label));
    const current = this.effectiveValue(field);
    if (typeof current === "string" && decodeFastModelSelection(current) && !options.some((option) => option.value === current)) {
      const [provider, model] = decodeFastModelSelection(current)!;
      options.unshift({ value: current, label: `${model}【${provider}】（不可用）` });
    }
    return options;
  }

  effective(): ServerConfig {
    if (this.cachedEffective) return this.cachedEffective;
    const value = (key: string) => this.effectiveValue(FIELD_MAP.get(key)!);
    const exchangeRateUrl = value("exchangeRateUrl");
    const fixedUsdCnyRate = value("fixedUsdCnyRate");
    const fastModelSelection = decodeFastModelSelection(value("fastModel"));
    const defaultModelSelection = decodeFastModelSelection(value("defaultModel"));
    const roleModelPremium = decodeFastModelSelection(value("roleModelPremium"));
    const roleModelBalanced = decodeFastModelSelection(value("roleModelBalanced"));
    const roleModelCheap = decodeFastModelSelection(value("roleModelCheap"));
    const fastModelThinking = value("fastModelThinking");
    const fastModelEffort = value("fastModelEffort");
    // 四档角色参数：模式/统一参数/单独参数（非法值按枚举收敛，避免 env 直写进入请求）
    const thinkingValue = (raw: unknown): ThinkingMode => raw === "adaptive" || raw === "enabled" ? raw : "disabled";
    const effortValue = (raw: unknown): EffortLevel | undefined =>
      raw === "low" || raw === "medium" || raw === "high" || raw === "xhigh" || raw === "max" || raw === "ultra" ? raw : undefined;
    const paramModeValue = (raw: unknown, fallback: RoleParamMode): RoleParamMode =>
      raw === "follow" || raw === "uniform" || raw === "custom" ? raw : fallback;
    const roleParamModes: Record<RoleModelTier, RoleParamMode> = {
      premium: paramModeValue(value("roleParamModePremium"), "follow"),
      balanced: paramModeValue(value("roleParamModeBalanced"), "follow"),
      fast: paramModeValue(value("roleParamModeFast"), "custom"),
      cheap: paramModeValue(value("roleParamModeCheap"), "follow"),
    };
    const roleParamUniform: RoleModelParams = {
      thinking: thinkingValue(value("roleParamUniformThinking")),
      ...(effortValue(value("roleParamUniformEffort")) ? { effort: effortValue(value("roleParamUniformEffort"))! } : {}),
    };
    const tierParams = (thinkingKey: string, effortKey: string): RoleModelParams => {
      const effort = effortValue(value(effortKey));
      return { thinking: thinkingValue(value(thinkingKey)), ...(effort ? { effort } : {}) };
    };
    const fastCustomEffort = effortValue(fastModelEffort);
    const roleParamCustom: Record<RoleModelTier, RoleModelParams> = {
      premium: tierParams("roleParamPremiumThinking", "roleParamPremiumEffort"),
      balanced: tierParams("roleParamBalancedThinking", "roleParamBalancedEffort"),
      fast: { thinking: thinkingValue(fastModelThinking), ...(fastCustomEffort ? { effort: fastCustomEffort } : {}) },
      cheap: tierParams("roleParamCheapThinking", "roleParamCheapEffort"),
    };
    const roleParams: RoleParamsConfig = { modes: roleParamModes, uniform: roleParamUniform, custom: roleParamCustom };
    const fastEffectiveParams = roleParamModes.fast === "uniform" ? roleParamUniform : roleParamCustom.fast;
    const defaultEffort = value("defaultEffort");
    const snapshotBackend = value("snapshotBackend");
    const jobObjectMemoryMB = value("jobObjectMemoryMB");
    const jobObjectMaxProcesses = value("jobObjectMaxProcesses");
    const sandboxAllowPaths = value("sandboxAllowPaths") as string[];
    const browseRoots = value("browseRoots") as string[];
    const sandboxProxyDenyList = (value("sandboxProxyDenyList") as string[]).map((entry) => entry.trim().toLowerCase()).filter(Boolean);
    const permissionGlobalRules = parsePermissionRules(value("permissionGlobalRules") as string[]);
    const permissionHighRiskCommands = value("permissionHighRiskCommands") as string[];
    const permissionHighRiskTools = value("permissionHighRiskTools") as string[];
    const catalogSyncUrl = value("catalogSyncUrl");
    const pricingSyncUrl = value("pricingSyncUrl");
    const proxyHttp = value("proxyHttp");
    const proxyHttps = value("proxyHttps");
    const proxyNoProxy = value("proxyNoProxy");
    const host = value("host") as string;
    // The listener address is editable in persisted settings. The access token
    // stays environment-overridable but is auto-generated and persisted on
    // non-loopback startup (access-token.ts); allowed origins fall back to
    // same-origin auto-allow unless set explicitly (settings allowedOrigins or
    // OWC_ALLOWED_ORIGINS env). Re-run their validation against the effective
    // host so a saved remote address cannot bypass the startup guard in loadConfig().
    const allowedOriginsText = value("allowedOrigins");
    const listenerSecurity = loadConfig({
      ...this.env,
      OWC_HOST: host,
      ...(typeof allowedOriginsText === "string" && allowedOriginsText.trim() !== "" ? { OWC_ALLOWED_ORIGINS: allowedOriginsText } : {}),
    });
    const userAgent = value("userAgent");
    const providerStreamIdleMs = value("providerStreamIdleMs");
    // userAgent 允许首尾空白由保存校验把关；此处再归一 trim 一次，防 env 直写携带空白进请求头
    const normalizedUserAgent = typeof userAgent === "string" ? userAgent.trim() : null;
    const config: ServerConfig = {
      host,
      port: value("port") as number,
      ...(listenerSecurity.accessToken ? { accessToken: listenerSecurity.accessToken } : {}),
      allowedOrigins: listenerSecurity.allowedOrigins,
      ...(listenerSecurity.autoAllowSameOrigin ? { autoAllowSameOrigin: true } : {}),
      corePath: value("corePath") as string,
      dataDir: value("dataDir") as string,
      coreRequestTimeoutMs: value("coreRequestTimeoutMs") as number,
      execTimeoutMs: value("execTimeoutMs") as number,
      chatRunTimeoutMs: value("chatRunTimeoutMs") as number,
      gcMaxBytes: value("gcMaxBytes") as number,
      usageLogCleanupMode: value("usageLogCleanupMode") as UsageLogCleanupMode,
      usageLogRetentionDays: value("usageLogRetentionDays") as number,
      sessionCacheIdleMinutes: value("sessionCacheIdleMinutes") as number,
      execConcurrency: (value("execConcurrency") as number | null) ?? runtimeProfile(isRuntimeMode(value("runtimeMode")) ? value("runtimeMode") as RuntimeMode : DEFAULT_RUNTIME_MODE).execConcurrency,
      runtimeMode: isRuntimeMode(value("runtimeMode")) ? value("runtimeMode") as RuntimeMode : DEFAULT_RUNTIME_MODE,
      memoryBudgetEnabled: value("memoryBudgetEnabled") as boolean,
      memoryBudgetMB: (value("memoryBudgetMB") as number | null),
      agentMaxTurns: value("agentMaxTurns") as number,
      attachmentTextBudgetChars: value("attachmentTextBudgetChars") as number,
      subAgentMaxTurns: value("subAgentMaxTurns") as number,
      subAgentConcurrency: value("subAgentConcurrency") as number,
      spawnSwarmConcurrency: value("spawnSwarmConcurrency") as number,
      ...(normalizedUserAgent ? { userAgent: normalizedUserAgent } : {}),
      ...(typeof providerStreamIdleMs === "number" ? { providerStreamIdleMs } : {}),
      compactionThresholdPercent: value("compactionThresholdPercent") as number,
      compactMaxTokens: value("compactMaxTokens") as number,
      defaultLanguage: value("defaultLanguage") as string,
      defaultCurrency: value("defaultCurrency") as "USD" | "CNY",
      pythonEnv: value("pythonEnv") as PythonEnv,
      nodeEnv: value("nodeEnv") as NodeEnv,
      trustProjectExecConfig: value("trustProjectExecConfig") as boolean,
      ...(permissionGlobalRules.length > 0 ? { permissionGlobalRules } : {}),
      ...(permissionHighRiskCommands.length > 0 || permissionHighRiskTools.length > 0
        ? { permissionHighRisk: { commands: permissionHighRiskCommands, tools: permissionHighRiskTools } }
        : {}),
      exchangeRate: {
        ...(typeof exchangeRateUrl === "string" ? { url: exchangeRateUrl } : {}),
        timeoutMs: value("exchangeRateTimeoutMs") as number,
        ...(typeof fixedUsdCnyRate === "string" ? { fixedUsdCnyRate } : {}),
      },
      models: {
        ...(typeof catalogSyncUrl === "string" ? { catalogSyncUrl } : {}),
        ...(typeof pricingSyncUrl === "string" ? { pricingSyncUrl } : {}),
        syncIntervalMinutes: value("syncIntervalMinutes") as number,
      },
      updateCheck: {
        enabled: value("updateCheckEnabled") as boolean,
        ...(typeof value("updateCheckUrl") === "string" ? { url: value("updateCheckUrl") as string } : {}),
        intervalHours: value("updateCheckIntervalHours") as number,
      },
      offlineMode: value("offlineMode") as boolean,
      proxy: {
        mode: value("proxyMode") as ProxyMode,
        ...(typeof proxyHttp === "string" ? { httpProxy: proxyHttp } : {}),
        ...(typeof proxyHttps === "string" ? { httpsProxy: proxyHttps } : {}),
        ...(typeof proxyNoProxy === "string" ? { noProxy: proxyNoProxy } : {}),
      },
      ...(defaultModelSelection
        ? { defaultModel: { provider: defaultModelSelection[0], model: defaultModelSelection[1] } }
        : {}),
      // 新建会话默认（app.ts 创建路由消费；defaultEffort 的 none = 不设置，不进 ServerConfig）
      // 存储前校验：仅枚举内合法力度进 ServerConfig（非法值如 env 直写在此丢弃，app.ts 仍有兜底校验）
      ...(typeof defaultEffort === "string" && defaultEffort !== "none" && EFFORT_OPTIONS.includes(defaultEffort)
        ? { defaultEffort: defaultEffort as EffortLevel }
        : {}),
      defaultSnapshotMode: value("defaultSnapshotMode") as "auto" | "manual",
      // 快照后端偏好（app.ts 创建路由消费；auto = 探测链自动选择，不进 ServerConfig）
      ...(typeof snapshotBackend === "string" && (SNAPSHOT_BACKENDS as readonly string[]).includes(snapshotBackend)
        ? { snapshotBackend: snapshotBackend as SnapshotBackendName }
        : {}),
      // 联网搜索模式（agent-runner 消费；仅枚举内合法值进 ServerConfig，非法值回落 local）
      webSearchMode: value("webSearchMode") === "model-api" ? "model-api" : "local",
      ...(roleModelPremium || roleModelBalanced || roleModelCheap
        ? {
            roleModels: {
              ...(roleModelPremium ? { premium: { provider: roleModelPremium[0], model: roleModelPremium[1] } } : {}),
              ...(roleModelBalanced ? { balanced: { provider: roleModelBalanced[0], model: roleModelBalanced[1] } } : {}),
              ...(roleModelCheap ? { cheap: { provider: roleModelCheap[0], model: roleModelCheap[1] } } : {}),
            },
          }
        : {}),
      roleParams,
      ...(sandboxAllowPaths.length > 0 || typeof jobObjectMemoryMB === "number" || typeof jobObjectMaxProcesses === "number"
        ? {
            sandbox: {
              ...(sandboxAllowPaths.length > 0 ? { allowPaths: sandboxAllowPaths } : {}),
              ...(typeof jobObjectMemoryMB === "number" || typeof jobObjectMaxProcesses === "number"
                ? { jobObject: {
                    ...(typeof jobObjectMemoryMB === "number" ? { memoryMB: jobObjectMemoryMB } : {}),
                    ...(typeof jobObjectMaxProcesses === "number" ? { maxProcesses: jobObjectMaxProcesses } : {}),
                  } }
                : {}),
            },
          }
        : {}),
      // filtered 网络档 sidecar 拦截清单（filtered-proxy 管理器现读；空表不进 ServerConfig）
      ...(sandboxProxyDenyList.length > 0 ? { sandboxProxyDenyList } : {}),
      // 目录浏览根（app.ts /api/browse 路由消费；空 = 默认家目录，不进 ServerConfig）
      ...(browseRoots.length > 0 ? { browseRoots } : {}),
      ...(fastModelSelection
        ? {
            fastModel: {
              provider: fastModelSelection[0],
              model: fastModelSelection[1],
              ...(fastEffectiveParams.thinking ? { thinking: fastEffectiveParams.thinking } : {}),
              ...(fastEffectiveParams.effort ? { effort: fastEffectiveParams.effort } : {}),
              // 参数模式：follow 时调用方带会话主模型参数则覆盖；无会话参数仍用上面的值兜底
              paramMode: roleParamModes.fast,
              // 单次尝试超时（设置项 fastModelTimeoutMs，热生效；见 FastModelConfig.timeoutMs）
              timeoutMs: value("fastModelTimeoutMs") as number,
            },
        }
        : {}),
    };
    this.cachedEffective = config;
    return config;
  }

  view(): SettingsView {
    return {
      groups: GROUPS.map((group) => ({
        ...group,
        fields: FIELDS.filter((field) => field.group === group.id).map((field) => {
          const source = this.source(field);
          const value = this.effectiveValue(field);
          const options = this.optionsFor(field);
          const base = {
            key: field.key,
            label: field.label,
            type: field.type,
            ...(options !== undefined ? { options } : {}),
            source,
            editable: source !== "env",
            restartRequired: field.restartRequired,
            nullable: field.defaultValue === null,
            installDefault: this.installDefault(field),
            ...(field.description ? { description: field.description } : {}),
          } satisfies Omit<SettingsFieldView, "value" | "hasValue" | "masked">;
          if (field.type === "secret") {
            const hasValue = typeof value === "string" && value.length > 0;
            return { ...base, value: null, hasValue, ...(hasValue ? { masked: (field.mask ?? maskSecret)(value as string) } : {}) };
          }
          return { ...base, value, hasValue: value !== null };
        }),
      })).filter((group) => group.fields.length > 0),
    };
  }

  async update(patch: Record<string, unknown>): Promise<SettingsView> {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new SettingsValidationError("overrides 必须是对象");
    }
    const entries = Object.entries(patch);
    for (const [key, value] of entries) {
      const field = FIELD_MAP.get(key);
      if (!field) throw new SettingsValidationError(`未知配置项：${key}`);
      if (this.envValue(field) !== undefined) {
        throw new SettingsValidationError(`${field.label} 由环境变量 ${field.env} 控制，无法在界面修改`);
      }
      if (value === null) continue;
      this.validateValue(field, value);
    }
    const next = { ...this.overrides };
    const changed: string[] = [];
    for (const [key, value] of entries) {
      const field = FIELD_MAP.get(key)!;
      // 写入与安装默认值相同的值视为清除覆盖，避免无意义的"已覆盖"残留
      if (value === null || sameSettingValue(value, this.installDefault(field))) {
        if (key in next) {
          delete next[key];
          changed.push(key);
        }
      } else if (!sameSettingValue(next[key], value)) {
        next[key] = value as SettingValue;
        changed.push(key);
      }
    }
    if (changed.length === 0) return this.view();
    this.validateProxyCombination(next);
    this.overrides = next;
    this.cachedEffective = undefined;
    await this.persist();
    this.hotApply(changed);
    this.deps?.events.publish({
      source: "server",
      type: "server.settings_updated",
      payload: { keys: changed },
    });
    return this.view();
  }

  /** Names of chat providers whose required connection credentials are configured. */
  configuredProviderNames(): string[] {
    if (this.deps?.profiles) {
      return this.deps.profiles.modelProfiles()
        .filter((profile) => profile.enabled && isChatInterfaceType(profile.interfaceType))
        .map((profile) => profile.id);
    }
    return this.deps?.providers.list() ?? [];
  }

  private hotApply(changed: string[]): void {
    if (!this.deps) return;
    if (changed.includes("defaultLanguage")) this.deps.agent.setDefaultLanguage(this.effective().defaultLanguage);
    if (changed.includes("coreRequestTimeoutMs")) this.deps.core.setRequestTimeoutMs(this.effective().coreRequestTimeoutMs);
    if ((changed.some((key) => key.startsWith("fastModel"))
      || changed.includes("roleParamModeFast")
      || changed.includes("roleParamUniformThinking")
      || changed.includes("roleParamUniformEffort")) && this.deps.fastModel) {
      this.deps.fastModel.setConfig(this.effective().fastModel);
    }
    if (changed.includes("gcMaxBytes") && this.deps.gc) {
      const gc = this.deps.gc;
      gc.setMaxBytes(this.effective().gcMaxBytes);
      void gc.collect().catch((error: unknown) => process.stderr.write(`[settings] 存储 GC 失败：${error instanceof Error ? error.message : String(error)}\n`));
    }
    // usage-events 清理热生效：模式或保留天数变更时立即按新策略清理一次（失败仅记日志）
    if ((changed.includes("usageLogCleanupMode") || changed.includes("usageLogRetentionDays")) && this.deps.usageLog) {
      const effective = this.effective();
      void this.deps.usageLog.prune({
        mode: effective.usageLogCleanupMode,
        retentionDays: effective.usageLogRetentionDays,
      }).catch((error: unknown) => process.stderr.write(`[settings] 用量日志清理失败：${error instanceof Error ? error.message : String(error)}\n`));
    }
    // 运行模式热生效：缓存倍率、空闲逐出、执行并发一起切换；降低上限后立即清一次。
    if (changed.includes("runtimeMode")) {
      const effective = this.effective();
      const profile = runtimeProfile(effective.runtimeMode);
      setCacheScale(profile.cacheScale);
      setSessionCacheIdleMinutes(effectiveIdleMinutes(effective.runtimeMode, effective.sessionCacheIdleMinutes));
      this.deps.core.setExecConcurrency?.(effective.execConcurrency);
      this.deps.sweepCaches?.();
      this.deps.trimCaches?.();
    }
    if (changed.includes("runtimeMode") || changed.includes("memoryBudgetEnabled") || changed.includes("memoryBudgetMB")) {
      void this.deps.memoryBudget?.evaluate();
    }
    // 显式执行并发/空闲释放覆盖模式默认值（两者同时变更时以显式值为准）。
    if (changed.includes("execConcurrency") && !changed.includes("runtimeMode")) {
      this.deps.core.setExecConcurrency?.(this.effective().execConcurrency);
    }
    if (changed.includes("sessionCacheIdleMinutes") && !changed.includes("runtimeMode")) {
      const effective = this.effective();
      setSessionCacheIdleMinutes(effectiveIdleMinutes(effective.runtimeMode, effective.sessionCacheIdleMinutes));
      this.deps.sweepCaches?.();
    }
    // 更新检查热应用；离线模式下整体关闭（含手动 refresh——更新检查属纯遥测，无用户刚需入口）
    if ((changed.some((key) => key.startsWith("updateCheck")) || changed.includes("offlineMode")) && this.deps.updateChecker) {
      const cfg = this.effective().updateCheck;
      const enabled = cfg.enabled && !this.effective().offlineMode;
      this.deps.updateChecker.configure({ ...cfg, enabled });
      if (enabled) void this.deps.updateChecker.refresh().catch(() => undefined);
    }
    // 出站代理热重应用：全局 dispatcher 立即替换，摘要已脱敏可写日志
    if (changed.some((key) => key.startsWith("proxy"))) {
      try {
        const description = (this.deps.applyProxy ?? applyProxyConfig)(this.effective().proxy);
        process.stderr.write(`[proxy] ${description.summary}\n`);
      } catch (error) {
        process.stderr.write(`[proxy] 代理配置应用失败：${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    // 出站 User-Agent 热应用：模块级 setter（测试经 userAgentApplier 注入 fake 防串状态）
    if (changed.includes("userAgent")) {
      const apply = this.deps.userAgentApplier ?? setCustomUserAgent;
      apply(this.effective().userAgent ?? null);
    }
    // 子代理并行/审核模型无需主动推送：AgentRunner 经惰性 getter 每次现读
    // filtered 拦截清单热生效：重写所有活跃 filtered 会话的 deny 文件（sidecar 按 mtime 自重读）
    if (changed.includes("sandboxProxyDenyList") && this.deps.sandboxProxy) {
      void this.deps.sandboxProxy.refreshDenyFiles().catch((error: unknown) => process.stderr.write(`[settings] 沙盒代理拦截清单热更新失败：${error instanceof Error ? error.message : String(error)}\n`));
    }
    // defaultCurrency 无需主动推送：app 路由经 getPreferences 每次实时读取
  }

  /**
   * 跨字段校验：自定义代理模式下 HTTP/HTTPS 代理至少一个非空。
   * 按「env > 新覆盖 > 安装默认」计算保存后的生效值（overrides 尚未替换）。
   */
  private validateProxyCombination(next: Record<string, SettingValue>): void {
    const modeField = FIELD_MAP.get("proxyMode")!;
    const mode = this.envValue(modeField) ?? next["proxyMode"] ?? this.installDefault(modeField);
    if (mode !== "custom") return;
    const httpProxy = this.envValue(FIELD_MAP.get("proxyHttp")!) ?? next["proxyHttp"];
    const httpsProxy = this.envValue(FIELD_MAP.get("proxyHttps")!) ?? next["proxyHttps"];
    if (typeof httpProxy !== "string" && typeof httpsProxy !== "string") {
      throw new SettingsValidationError("自定义代理模式下，HTTP/HTTPS 代理至少填写一个");
    }
  }

  private validateValue(field: FieldSpec, value: unknown): void {
    switch (field.type) {
      case "text":
      case "secret":
        if (typeof value !== "string" || value.trim() === "") {
          throw new SettingsValidationError(`${field.label} 必须是非空字符串（清除请传 null）`);
        }
        break;
      case "number":
        if (typeof value !== "number" || !Number.isSafeInteger(value) ||
            value < (field.key === "syncIntervalMinutes" || field.key === "providerStreamIdleMs" ? 0 : 1) ||
            ((field.key === "syncIntervalMinutes" || field.key === "providerStreamIdleMs") && value > 86_400_000) ||
            (field.key === "syncIntervalMinutes" && value > MAX_SYNC_INTERVAL_MINUTES)) {
          throw new SettingsValidationError(field.key === "syncIntervalMinutes"
            ? `${field.label} 必须是 0–${MAX_SYNC_INTERVAL_MINUTES} 的整数`
            : field.key === "providerStreamIdleMs"
              ? `${field.label} 必须是 0–86400000 的整数（0 表示关闭 idle 超时）`
              : `${field.label} 必须是正整数`);
        }
        break;
      case "boolean":
        if (typeof value !== "boolean") throw new SettingsValidationError(`${field.label} 必须是布尔值`);
        break;
      case "select":
        if (typeof value !== "string") throw new SettingsValidationError(`${field.label} 必须是字符串`);
        if (MODEL_SELECTION_KEYS.has(field.key)) {
          if (!decodeFastModelSelection(value)) throw new SettingsValidationError(`${field.label}选择无效`);
          if (this.deps && !this.optionsFor(field)?.some((option) => option.value === value)) {
            throw new SettingsValidationError(`${field.label}必须来自已启用服务商的模型目录`);
          }
        } else if (!field.options?.includes(value)) {
          throw new SettingsValidationError(`${field.label} 必须是 ${field.options?.join(" / ")} 之一`);
        }
        break;
      case "pathList":
        if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
          throw new SettingsValidationError(`${field.label} 必须是非空字符串数组`);
        }
        break;
    }
    field.validate?.(value as SettingValue);
  }

  private async persist(): Promise<void> {
    // server-settings.json 可能含敏感覆盖：目录 0700、文件 0600（POSIX；Windows no-op）
    await ensureDirWithMode(path.dirname(this.filePath), 0o700);
    const document = { version: 1, updatedAt: new Date().toISOString(), overrides: this.overrides };
    await writeUtf8Atomically(this.filePath, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
  }
}
