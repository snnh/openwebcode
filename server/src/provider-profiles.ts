import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { writeUtf8Atomically } from "./atomic-file.js";
import { ensureDirWithMode } from "./fs-utils.js";
import { MODEL_INTERFACE_TYPES, isDecisionInterfaceType, type ModelInterfaceType } from "./providers/interface-types.js";

export type WebCapability = "search" | "fetch";
type WebProviderType = "jina" | "brave" | "tavily" | "custom" | "bing" | "searxng" | "exa" | "linkup" | "bocha" | "firecrawl" | "baidu" | "scrapingbee" | "scraperapi" | "zenrows";

export interface ModelProviderProfile {
  id: string;
  enabled: boolean;
  interfaceType: ModelInterfaceType;
  apiKey?: string;
  baseURL?: string;
  /** 接口路径（可选；支持 `{model}` 模板，如决策端点的 /systemone、/decisions、/@cf/cloudflare/{model}）。 */
  path?: string;
  /** 自定义 API Key 请求头（缺省按接口协议默认：authorization / x-api-key / x-goog-api-key）。 */
  authHeader?: string;
  /** 自定义认证方案（与 API Key 前缀拼接；空串表示直接发送 API Key，未设置按协议默认）。 */
  authScheme?: string;
  promptCaching?: boolean;
  /** Chat Completions 流式 usage 兼容性开关；部分网关不接受 stream_options。 */
  includeUsage?: boolean;
  /** 自定义请求体：浅合并进每次模型请求 body（如 temperature/top_p/max_tokens），
   * 核心字段（model/messages/stream/tools）由 server 强制，不允许覆盖。 */
  extraBody?: Record<string, unknown>;
}

export interface WebProviderProfile {
  id: string;
  provider: WebProviderType;
  capabilities: WebCapability[];
  apiKey?: string;
  searchBaseURL?: string;
  fetchBaseURL?: string;
  searchDepth?: "basic" | "advanced";
  /** 百度 AI 搜索版本：standard 标准版（默认）/ turbo 增强版 / pro 旗舰版（计费与能力不同）。 */
  searchEdition?: "standard" | "turbo" | "pro";
  /** 百度 AI 搜索国内外内容控制（仅 turbo 生效）：domestic 国内（默认）/ abroad 国外 / auto 按 query 语言自动。 */
  complianceScene?: "domestic" | "abroad" | "auto";
  /** 百度 AI 搜索：开启 query_policy.enable_rewrite 长查询改写。 */
  queryRewrite?: boolean;
  /** 百度 AI 搜索：search_recency_filter 网页发布时间范围。 */
  searchRecency?: "week" | "month" | "semiyear" | "year";
  /** 百度 AI 搜索：safe_search 安全搜索。 */
  safeSearch?: boolean;
  /** 百度 AI 搜索：search_filter.match.site 指定站点（最多 100 个）。 */
  searchSites?: string[];
  /** 百度 AI 搜索：block_websites 屏蔽站点（最多 20 个）。 */
  blockWebsites?: string[];
  /** 百度 AI 搜索：search_filter.geo.city 地理位置（只支持一个城市）。 */
  geoCity?: string;
  /** 百度 AI 搜索：chunks_per_doc 摘要片段数（turbo/pro 有效，1-3）。 */
  chunksPerDoc?: 1 | 2 | 3;
  resultCount?: number;
}

interface ProviderProfilesDocument {
  version: 1;
  updatedAt: string;
  models: ModelProviderProfile[];
  web: WebProviderProfile[];
  activeWeb: { search?: string; fetch?: string };
}

interface SecretView {
  hasApiKey: boolean;
  maskedApiKey?: string;
}

type ModelProviderProfileView = Omit<ModelProviderProfile, "apiKey"> & SecretView;
type WebProviderProfileView = Omit<WebProviderProfile, "apiKey"> & SecretView;

interface ProviderProfilesView {
  modelProviders: ModelProviderProfileView[];
  webProviders: WebProviderProfileView[];
  activeWeb: { search?: string; fetch?: string };
}

export class ProviderProfilesValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderProfilesValidationError";
  }
}

function maskSecret(value: string): string {
  return value.length <= 12 ? "••••••" : `${value.slice(0, 7)}…${value.slice(-4)}`;
}

function requireId(value: unknown): string {
  if (typeof value !== "string") throw new ProviderProfilesValidationError("配置名称必须是字符串");
  const id = value.trim();
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._ -]{0,63}$/u.test(id)) {
    throw new ProviderProfilesValidationError("配置名称需为 1–64 个字母、数字、空格、点、下划线或连字符");
  }
  return id;
}

function optionalHttpUrl(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ProviderProfilesValidationError(`${label} 必须是字符串`);
  const text = value.trim();
  let parsed: URL;
  try { parsed = new URL(text); } catch { throw new ProviderProfilesValidationError(`${label} 不是合法 URL`); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ProviderProfilesValidationError(`${label} 仅支持 http/https`);
  }
  return text;
}

function optionalSecret(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ProviderProfilesValidationError("API Key 必须是字符串");
  return value.trim() || undefined;
}

function uniqueCapabilities(value: unknown): WebCapability[] {
  if (!Array.isArray(value)) throw new ProviderProfilesValidationError("capabilities 必须是数组");
  const result: WebCapability[] = [];
  for (const item of value) {
    if (item !== "search" && item !== "fetch") throw new ProviderProfilesValidationError("联网能力仅支持 search / fetch");
    if (!result.includes(item)) result.push(item);
  }
  if (result.length === 0) throw new ProviderProfilesValidationError("至少声明一项联网能力");
  return result;
}

function capabilitiesFor(provider: WebProviderType, requested?: unknown): WebCapability[] {
  if (provider === "jina" || provider === "tavily" || provider === "firecrawl" || provider === "exa") return ["search", "fetch"];
  if (provider === "brave" || provider === "bing" || provider === "linkup" || provider === "bocha" || provider === "searxng" || provider === "baidu") return ["search"];
  if (provider === "scrapingbee" || provider === "scraperapi" || provider === "zenrows") return ["fetch"];
  return uniqueCapabilities(requested);  // custom
}

/** 自定义请求体禁止覆盖的字段：这些由 server 按协议语义强制构造。 */
const RESERVED_BODY_KEYS = new Set(["model", "messages", "stream", "tools", "system"]);

function optionalExtraBody(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ProviderProfilesValidationError("自定义请求体必须是 JSON 对象");
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return undefined;
  for (const [key] of entries) {
    if (RESERVED_BODY_KEYS.has(key)) {
      throw new ProviderProfilesValidationError(`自定义请求体不允许覆盖核心字段：${key}`);
    }
  }
  const maxTokens = (value as Record<string, unknown>).max_tokens;
  if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || (maxTokens as number) < 1)) {
    throw new ProviderProfilesValidationError("自定义请求体的 max_tokens 必须是正整数");
  }
  return Object.fromEntries(entries);
}

function optionalInterfacePath(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ProviderProfilesValidationError("接口路径必须是字符串");
  const text = value.trim();
  if (!text) return undefined;
  if (text.length > 256 || !text.startsWith("/") || /\s/.test(text)) {
    throw new ProviderProfilesValidationError("接口路径必须以 / 开头、不含空白且不超过 256 字符");
  }
  return text;
}

function optionalAuthHeader(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ProviderProfilesValidationError("API Key 请求头必须是字符串");
  const text = value.trim();
  if (!text) return undefined;
  if (!/^[A-Za-z0-9-]{1,64}$/.test(text)) throw new ProviderProfilesValidationError("API Key 请求头必须是合法的 HTTP header 名");
  return text;
}

function optionalAuthScheme(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new ProviderProfilesValidationError("认证方案必须是字符串");
  const text = value.trim();
  if (/[\r\n]/.test(text) || text.length > 32) throw new ProviderProfilesValidationError("认证方案不能包含换行且不超过 32 字符");
  return text;
}

export function normalizeModel(value: unknown): ModelProviderProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ProviderProfilesValidationError("模型服务商配置必须是对象");
  const raw = value as Record<string, unknown>;
  const id = requireId(raw.id);
  if (!(MODEL_INTERFACE_TYPES as readonly unknown[]).includes(raw.interfaceType)) {
    throw new ProviderProfilesValidationError(`接口类型必须是 ${MODEL_INTERFACE_TYPES.join("、")}`);
  }
  const baseURL = optionalHttpUrl(raw.baseURL, "Base URL");
  const apiKey = optionalSecret(raw.apiKey);
  const path = optionalInterfacePath(raw.path);
  const authHeader = optionalAuthHeader(raw.authHeader);
  const authScheme = optionalAuthScheme(raw.authScheme);
  const enabled = raw.enabled !== false;
  if (enabled && raw.interfaceType === "anthropic-messages" && !apiKey) {
    throw new ProviderProfilesValidationError("Anthropic Messages 接口必须配置 API Key");
  }
  if (enabled && isDecisionInterfaceType(raw.interfaceType) && !apiKey) {
    throw new ProviderProfilesValidationError("决策模型接口必须配置 API Key");
  }
  if (raw.promptCaching !== undefined && typeof raw.promptCaching !== "boolean") {
    throw new ProviderProfilesValidationError("promptCaching 必须是布尔值");
  }
  if (raw.includeUsage !== undefined && typeof raw.includeUsage !== "boolean") {
    throw new ProviderProfilesValidationError("includeUsage 必须是布尔值");
  }
  const extraBody = optionalExtraBody(raw.extraBody);
  return {
    id,
    enabled,
    interfaceType: raw.interfaceType as ModelInterfaceType,
    ...(apiKey ? { apiKey } : {}),
    ...(baseURL ? { baseURL } : {}),
    ...(path ? { path } : {}),
    ...(authHeader ? { authHeader } : {}),
    ...(authScheme !== undefined ? { authScheme } : {}),
    ...(raw.interfaceType === "anthropic-messages" ? { promptCaching: raw.promptCaching !== false } : {}),
    ...(raw.includeUsage !== undefined ? { includeUsage: raw.includeUsage } : {}),
    ...(extraBody ? { extraBody } : {}),
  };
}

const BAIDU_RECENCY = new Set(["week", "month", "semiyear", "year"]);

/** 百度布尔选项：只保留开启值；显式 false/null 会清除旧配置。 */
function optionalTrue(value: unknown, label: string): true | undefined {
  if (value === undefined || value === null || value === false) return undefined;
  if (value !== true) throw new ProviderProfilesValidationError(`${label} 必须是布尔值`);
  return true;
}

/** 站点列表：接受数组或逗号/换行分隔字符串，去掉协议和路径并去重。 */
function optionalSiteList(value: unknown, label: string, max: number): string[] | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const rawItems = typeof value === "string" ? value.split(/[,，\n]/) : value;
  if (!Array.isArray(rawItems)) throw new ProviderProfilesValidationError(`${label} 必须是数组或逗号分隔字符串`);
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of rawItems) {
    if (typeof item !== "string") throw new ProviderProfilesValidationError(`${label} 每一项必须是字符串`);
    const text = item.trim();
    if (!text) continue;
    const host = text.replace(/^https?:\/\//i, "").replace(/[/?#].*$/, "").toLowerCase();
    if (!host || /\s/.test(host)) throw new ProviderProfilesValidationError(`${label} 包含无效站点：${item}`);
    if (seen.has(host)) continue;
    seen.add(host);
    result.push(host);
  }
  if (result.length > max) throw new ProviderProfilesValidationError(`${label} 最多 ${max} 个站点`);
  return result.length > 0 ? result : undefined;
}

function optionalBaiduRecency(value: unknown): "week" | "month" | "semiyear" | "year" | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !BAIDU_RECENCY.has(value)) {
    throw new ProviderProfilesValidationError("百度搜索时间范围必须是 week / month / semiyear / year");
  }
  return value as "week" | "month" | "semiyear" | "year";
}

function optionalBaiduCity(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ProviderProfilesValidationError("百度搜索城市必须是字符串");
  const city = value.trim();
  if (!city || city.length > 64 || /[\r\n]/.test(city)) {
    throw new ProviderProfilesValidationError("百度搜索城市需为 1–64 个字符的单行文本");
  }
  return city;
}

function optionalBaiduChunks(value: unknown): 1 | 2 | 3 | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value !== 1 && value !== 2 && value !== 3) {
    throw new ProviderProfilesValidationError("百度搜索摘要片段数必须是 1、2 或 3");
  }
  return value;
}

function normalizeWeb(value: unknown): WebProviderProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ProviderProfilesValidationError("联网服务商配置必须是对象");
  const raw = value as Record<string, unknown>;
  const id = requireId(raw.id);
  const VALID_PROVIDERS: readonly string[] = ["jina", "brave", "tavily", "custom", "bing", "searxng", "exa", "linkup", "bocha", "firecrawl", "baidu", "scrapingbee", "scraperapi", "zenrows"];
  if (typeof raw.provider !== "string" || !VALID_PROVIDERS.includes(raw.provider)) {
    throw new ProviderProfilesValidationError(`联网服务类型必须是 ${VALID_PROVIDERS.join(" / ")}`);
  }
  const provider = raw.provider as WebProviderType;
  const capabilities = capabilitiesFor(provider, raw.capabilities);
  const apiKey = optionalSecret(raw.apiKey);
  const searchBaseURL = optionalHttpUrl(raw.searchBaseURL, "Search Base URL");
  const fetchBaseURL = optionalHttpUrl(raw.fetchBaseURL, "Fetch Base URL");
  const searchDepth = raw.searchDepth === "advanced" ? "advanced" as const : raw.searchDepth === "basic" ? "basic" as const : undefined;
  const searchEdition = raw.searchEdition === "turbo" ? "turbo" as const
    : raw.searchEdition === "pro" ? "pro" as const
      : raw.searchEdition === "standard" ? "standard" as const : undefined;
  const complianceScene = raw.complianceScene === "abroad" ? "abroad" as const
    : raw.complianceScene === "auto" ? "auto" as const
      : raw.complianceScene === "domestic" ? "domestic" as const : undefined;
  const queryRewrite = optionalTrue(raw.queryRewrite, "百度搜索查询改写");
  const searchRecency = optionalBaiduRecency(raw.searchRecency);
  const safeSearch = optionalTrue(raw.safeSearch, "百度搜索安全搜索");
  const searchSites = optionalSiteList(raw.searchSites, "百度搜索指定站点", 100);
  const blockWebsites = optionalSiteList(raw.blockWebsites, "百度搜索屏蔽站点", 20);
  const geoCity = optionalBaiduCity(raw.geoCity);
  const chunksPerDoc = optionalBaiduChunks(raw.chunksPerDoc);
  const resultCount = raw.resultCount !== undefined ? (Number.isSafeInteger(raw.resultCount) && (raw.resultCount as number) > 0 ? raw.resultCount as number : undefined) : undefined;
  // API Key 要求：brave/tavily/exa/linkup/bocha/firecrawl/baidu/scrapingbee/scraperapi/zenrows 必须配置；bing 可选（用 Ocp-Apim-Subscription-Key）；searxng 可无认证
  const requiresKey = provider === "brave" || provider === "tavily" || provider === "exa" || provider === "linkup" || provider === "bocha" || provider === "firecrawl" || provider === "baidu" || provider === "scrapingbee" || provider === "scraperapi" || provider === "zenrows";
  if (requiresKey && !apiKey) {
    throw new ProviderProfilesValidationError(`${provider} 必须配置 API Key`);
  }
  if (provider === "searxng" && !searchBaseURL) {
    throw new ProviderProfilesValidationError("SearXNG 必须配置实例地址（Search Base URL）");
  }
  if (provider === "custom") {
    if (capabilities.includes("search") && !searchBaseURL) throw new ProviderProfilesValidationError("自定义 search 能力必须配置 Search Base URL");
    if (capabilities.includes("fetch") && (!fetchBaseURL || !fetchBaseURL.includes("{url}"))) {
      throw new ProviderProfilesValidationError("自定义 fetch 能力必须配置包含 {url} 的 Fetch Base URL");
    }
  }
  return {
    id,
    provider,
    capabilities,
    ...(apiKey ? { apiKey } : {}),
    ...(searchBaseURL ? { searchBaseURL } : {}),
    ...(fetchBaseURL ? { fetchBaseURL } : {}),
    ...(searchDepth ? { searchDepth } : {}),
    ...(searchEdition ? { searchEdition } : {}),
    ...(complianceScene ? { complianceScene } : {}),
    ...(provider === "baidu" && queryRewrite ? { queryRewrite } : {}),
    ...(provider === "baidu" && searchRecency ? { searchRecency } : {}),
    ...(provider === "baidu" && safeSearch ? { safeSearch } : {}),
    ...(provider === "baidu" && searchSites ? { searchSites } : {}),
    ...(provider === "baidu" && blockWebsites ? { blockWebsites } : {}),
    ...(provider === "baidu" && geoCity ? { geoCity } : {}),
    ...(provider === "baidu" && chunksPerDoc ? { chunksPerDoc } : {}),
    ...(resultCount ? { resultCount } : {}),
  };
}

function assertUnique<T extends { id: string }>(items: T[], label: string): void {
  const folded = new Set<string>();
  for (const item of items) {
    const key = item.id.toLocaleLowerCase();
    if (folded.has(key)) throw new ProviderProfilesValidationError(`${label}配置名称重复：${item.id}`);
    folded.add(key);
  }
}

export class ProviderProfilesService {
  private document: ProviderProfilesDocument;
  private listeners = new Set<() => void>();

  private constructor(private readonly filePath: string, document: ProviderProfilesDocument) {
    this.document = document;
  }

  static async load(options: { filePath: string }): Promise<ProviderProfilesService> {
    try {
      const raw = JSON.parse(await readFile(options.filePath, "utf8")) as Record<string, unknown>;
      if (raw.version !== 1 || !Array.isArray(raw.models) || !Array.isArray(raw.web)) {
        throw new ProviderProfilesValidationError("provider-profiles.json 格式无效");
      }
      const models = raw.models.map(normalizeModel);
      const web = raw.web.map(normalizeWeb);
      assertUnique(models, "模型服务商");
      assertUnique(web, "联网服务商");
      const active = raw.activeWeb && typeof raw.activeWeb === "object" ? raw.activeWeb as Record<string, unknown> : {};
      const activeWeb = {
        ...(typeof active.search === "string" && web.some((item) => item.id === active.search && item.capabilities.includes("search")) ? { search: active.search } : {}),
        ...(typeof active.fetch === "string" && web.some((item) => item.id === active.fetch && item.capabilities.includes("fetch")) ? { fetch: active.fetch } : {}),
      };
      return new ProviderProfilesService(options.filePath, {
        version: 1,
        updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
        models,
        web,
        activeWeb,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return new ProviderProfilesService(options.filePath, {
      version: 1,
      updatedAt: new Date().toISOString(),
      models: [],
      web: [],
      activeWeb: {},
    });
  }

  view(): ProviderProfilesView {
    const secret = (apiKey: string | undefined): SecretView => ({
      hasApiKey: Boolean(apiKey),
      ...(apiKey ? { maskedApiKey: maskSecret(apiKey) } : {}),
    });
    return {
      modelProviders: this.document.models.map(({ apiKey, ...profile }) => ({ ...profile, ...secret(apiKey) })),
      webProviders: this.document.web.map(({ apiKey, ...profile }) => ({ ...profile, capabilities: [...profile.capabilities], ...secret(apiKey) })),
      activeWeb: { ...this.document.activeWeb },
    };
  }

  modelProfiles(): ModelProviderProfile[] {
    return this.document.models.map((profile) => ({ ...profile }));
  }

  selectedWebProfiles(): { search?: WebProviderProfile; fetch?: WebProviderProfile } {
    const find = (id: string | undefined) => this.document.web.find((item) => item.id === id);
    const search = find(this.document.activeWeb.search);
    const fetch = find(this.document.activeWeb.fetch);
    return { ...(search ? { search } : {}), ...(fetch ? { fetch } : {}) };
  }

  onChanged(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async upsertModel(id: string | undefined, patch: Record<string, unknown>): Promise<ProviderProfilesView> {
    const existing = id ? this.document.models.find((item) => item.id === id) : undefined;
    const merged = { ...(existing ?? {}), ...patch, id: patch.id ?? id ?? `model-${randomUUID().slice(0, 8)}` };
    if (patch.apiKey === undefined && existing?.apiKey) merged.apiKey = existing.apiKey;
    const profile = normalizeModel(merged);
    const next = this.document.models.filter((item) => item.id !== id);
    if (next.some((item) => item.id.toLocaleLowerCase() === profile.id.toLocaleLowerCase())) throw new ProviderProfilesValidationError(`模型服务商配置名称重复：${profile.id}`);
    next.push(profile);
    this.document.models = next;
    await this.changed();
    return this.view();
  }

  async deleteModel(id: string): Promise<ProviderProfilesView> {
    const next = this.document.models.filter((item) => item.id !== id);
    if (next.length === this.document.models.length) throw new ProviderProfilesValidationError(`模型服务商不存在：${id}`);
    this.document.models = next;
    await this.changed();
    return this.view();
  }

  async upsertWeb(id: string | undefined, patch: Record<string, unknown>): Promise<ProviderProfilesView> {
    const existing = id ? this.document.web.find((item) => item.id === id) : undefined;
    const merged = { ...(existing ?? {}), ...patch, id: patch.id ?? id ?? `web-${randomUUID().slice(0, 8)}` };
    if (patch.apiKey === undefined && existing?.apiKey) merged.apiKey = existing.apiKey;
    const profile = normalizeWeb(merged);
    const next = this.document.web.filter((item) => item.id !== id);
    if (next.some((item) => item.id.toLocaleLowerCase() === profile.id.toLocaleLowerCase())) throw new ProviderProfilesValidationError(`联网服务商配置名称重复：${profile.id}`);
    next.push(profile);
    this.document.web = next;
    for (const capability of ["search", "fetch"] as const) {
      if (this.document.activeWeb[capability] === id && !profile.capabilities.includes(capability)) delete this.document.activeWeb[capability];
      else if (this.document.activeWeb[capability] === id) this.document.activeWeb[capability] = profile.id;
    }
    await this.changed();
    return this.view();
  }

  async deleteWeb(id: string): Promise<ProviderProfilesView> {
    const next = this.document.web.filter((item) => item.id !== id);
    if (next.length === this.document.web.length) throw new ProviderProfilesValidationError(`联网服务商不存在：${id}`);
    this.document.web = next;
    if (this.document.activeWeb.search === id) delete this.document.activeWeb.search;
    if (this.document.activeWeb.fetch === id) delete this.document.activeWeb.fetch;
    await this.changed();
    return this.view();
  }

  async selectWeb(capability: WebCapability, id: string | null): Promise<ProviderProfilesView> {
    if (id === null || id === "") delete this.document.activeWeb[capability];
    else {
      const profile = this.document.web.find((item) => item.id === id);
      if (!profile?.capabilities.includes(capability)) throw new ProviderProfilesValidationError(`${id} 未声明 ${capability} 能力`);
      this.document.activeWeb[capability] = id;
    }
    await this.changed();
    return this.view();
  }

  private async changed(): Promise<void> {
    this.document.updatedAt = new Date().toISOString();
    await this.persist();
    for (const listener of this.listeners) listener();
  }

  private async persist(): Promise<void> {
    // provider-profiles.json 含明文 API Key：目录 0700、文件 0600（POSIX；Windows no-op）
    await ensureDirWithMode(path.dirname(this.filePath), 0o700);
    await writeUtf8Atomically(this.filePath, `${JSON.stringify(this.document, null, 2)}\n`, { mode: 0o600 });
  }
}
