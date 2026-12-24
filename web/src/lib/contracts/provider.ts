export type ModelInterfaceType = "anthropic-messages" | "openai-chat-completions" | "openai-responses" | "gemini-generate-content" | "systemone" | "openai-decisions";
export type WebCapability = "search" | "fetch";
export type WebProviderType = "jina" | "brave" | "tavily" | "custom" | "bing" | "searxng" | "exa" | "linkup" | "bocha" | "firecrawl" | "baidu" | "scrapingbee" | "scraperapi" | "zenrows";

export interface ModelProviderProfileView {
  id: string;
  enabled: boolean;
  interfaceType: ModelInterfaceType;
  baseURL?: string;
  /** 接口路径（可选；决策端点如 /systemone、/decisions、/@cf/cloudflare/{model}）。 */
  path?: string;
  /** 自定义 API Key 请求头 / 认证方案（缺省按接口协议默认）。 */
  authHeader?: string;
  authScheme?: string;
  promptCaching?: boolean;
  reasoningSummary?: boolean;
  extraBody?: Record<string, unknown>;
  hasApiKey: boolean;
  maskedApiKey?: string;
}

export interface WebProviderProfileView {
  id: string;
  provider: WebProviderType;
  capabilities: WebCapability[];
  searchBaseURL?: string;
  fetchBaseURL?: string;
  searchDepth?: "basic" | "advanced";
  /** 百度 AI 搜索版本：standard 标准版（默认）/ turbo 增强版 / pro 旗舰版（计费与能力不同）。 */
  searchEdition?: "standard" | "turbo" | "pro";
  /** 百度 AI 搜索国内外内容控制（仅 turbo 生效）：domestic 国内（默认）/ abroad 国外 / auto 按 query 语言自动。 */
  complianceScene?: "domestic" | "abroad" | "auto";
  /** 百度 AI 搜索：query_policy.enable_rewrite 长查询改写。 */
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
  hasApiKey: boolean;
  maskedApiKey?: string;
}

export interface ProviderProfilesView {
  modelProviders: ModelProviderProfileView[];
  webProviders: WebProviderProfileView[];
  activeWeb: { search?: string; fetch?: string };
}

/** POST /api/provider-profiles/test 的返回：ok 时带延迟（429 限流视为可达并附 note），失败时给中文可操作错误 */
export interface ProviderConnectionTestResult {
  ok: boolean;
  latencyMs?: number;
  note?: string;
  error?: string;
}
