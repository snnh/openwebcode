import type { ChatMessage, ContextTokenUsage } from "./contracts";

interface CacheHitStats {
  /** 命中率：cacheRead / 总输入；无数据或总输入为 0 时为 null。 */
  rate: number | null;
  cacheRead: number;
  cacheWrite: number;
  /** 总输入 = 未缓存输入 + 缓存读取。 */
  totalInput: number;
  /** 缓存写入占总输入的份额；无数据或总输入为 0 时为 null（供 title 明细，不直接出百分比）。 */
  writeShare: number | null;
}

/**
 * prompt cache 命中率（Anthropic 口径：inputTokens 是未缓存输入）。
 * usage 为 null/undefined 或总输入为 0 时 rate 为 null。
 */
export function cacheHitRate(usage: ContextTokenUsage | null | undefined): CacheHitStats {
  const cacheRead = usage?.cacheRead ?? 0;
  const cacheWrite = usage?.cacheWrite ?? 0;
  const totalInput = (usage?.inputTokens ?? 0) + cacheRead;
  return {
    rate: totalInput > 0 ? cacheRead / totalInput : null,
    cacheRead,
    cacheWrite,
    totalInput,
    writeShare: totalInput > 0 ? cacheWrite / totalInput : null,
  };
}

/**
 * 命中率展示分档阈值（启发式体验档，与计费无关）：
 * ≥ good 不标注（默认色），warn–good 之间 amber，< warn danger。
 */
const CACHE_TONE_THRESHOLDS = { good: 0.6, warn: 0.3 } as const;

type CacheTone = "good" | "warn" | "bad";

/** rate 为 null 的调用方不渲染 pill，这里只处理有数情形。 */
export function cacheRateTone(rate: number | null): CacheTone {
  if (rate === null || rate >= CACHE_TONE_THRESHOLDS.good) return "good";
  return rate >= CACHE_TONE_THRESHOLDS.warn ? "warn" : "bad";
}

/** rate 为 null 的调用方不渲染 pill，这里只处理有数情形。 */
export function cacheTone(stats: CacheHitStats): CacheTone {
  return cacheRateTone(stats.rate);
}

/**
 * 前缀复用率展示分档：上一轮上下文是否被本轮完整接住。
 * ≥90% 默认；90%–80% amber（警告）；<80% danger（红色）。与缓存命中率分档独立。
 */
const PREFIX_REUSE_TONE_THRESHOLDS = { good: 0.9, warn: 0.8 } as const;

export function prefixReuseTone(rate: number | null): CacheTone {
  if (rate === null || rate >= PREFIX_REUSE_TONE_THRESHOLDS.good) return "good";
  return rate >= PREFIX_REUSE_TONE_THRESHOLDS.warn ? "warn" : "bad";
}

/**
 * 前缀复用率：本轮缓存读取 / 上一轮总输入（inputTokens + cacheRead + cacheWrite）。
 *
 * 与 cacheHitRate 的区别：cacheHitRate 看“本轮所有输入里有多少命中”，新用户消息会拉低
 * 分母；前缀复用只看“上一轮上下文有多少被下一轮完整接住”。上一轮 10K、本轮命中 10K
 * 即 100%，对齐 DeepSeek 上下文缓存文档中“第二轮完整复用第一轮前缀”的口径。
 */
export interface PrefixReuseStats {
  /** 0..1；上一轮总输入为 0 或缺少任一轮 usage 时为 null。 */
  rate: number | null;
  /** 实际缓存读取；估算模式下为本地前缀 token 估算。 */
  matchedTokens: number;
  /** 上一轮总输入（分母）。 */
  previousInputTokens: number;
  /** true：Provider 没有回报缓存读取/写入，按本地上下文前缀估算。 */
  estimated: boolean;
}

function totalPromptTokens(usage: ContextTokenUsage): number {
  return Math.max(0, usage.inputTokens) + Math.max(0, usage.cacheRead) + Math.max(0, usage.cacheWrite);
}

/**
 * 计算前缀复用率。Provider 回报了 cacheRead/cacheWrite 时以真实缓存读取为准；本轮与上一轮
 * 都为 0 时才视为端点未回报缓存指标，使用调用方给出的本地可复用前缀 token 估算（并标记
 * estimated）。上一轮已出现缓存读写说明端点会回报字段，本轮 0 应如实显示 0%，不冒充估算。
 */
export function prefixReuseRate(
  previousUsage: ContextTokenUsage | null | undefined,
  currentUsage: ContextTokenUsage | null | undefined,
  estimatedPrefixTokens?: number | undefined,
): PrefixReuseStats | null {
  if (!previousUsage || !currentUsage) return null;
  const previousInputTokens = totalPromptTokens(previousUsage);
  if (previousInputTokens <= 0) return null;
  const currentReported = currentUsage.cacheRead > 0 || currentUsage.cacheWrite > 0;
  const previousReported = previousUsage.cacheRead > 0 || previousUsage.cacheWrite > 0;
  const reported = currentReported || previousReported;
  if (!reported && estimatedPrefixTokens === undefined) return null;
  const rawMatched = currentReported ? currentUsage.cacheRead : reported ? 0 : estimatedPrefixTokens ?? 0;
  // 本轮命中可能包含上一轮输出（也属于可复用前缀），不超过上一轮总输入即封顶 100%。
  const matchedTokens = Math.min(previousInputTokens, Math.max(0, rawMatched));
  return {
    rate: matchedTokens / previousInputTokens,
    matchedTokens,
    previousInputTokens,
    estimated: !reported,
  };
}

/** 与 server 的 estimateTokens 同口径：ASCII 约 4 字符/token，非 ASCII 约 1.5 字符/token。 */
function estimateTextTokens(value: string): number {
  let units = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code > 0x7f) {
      units += 1 / 1.5;
      if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
        const low = value.charCodeAt(index + 1);
        if (low >= 0xdc00 && low <= 0xdfff) index += 1;
      }
    } else {
      units += 1 / 4;
    }
  }
  return Math.max(1, Math.ceil(units));
}

/** 单条消息的本地 token 估算（仅用于前缀复用回退，不参与账单/水位）。 */
function estimateMessageTokens(message: ChatMessage): number {
  let total = 4;
  for (const block of message.content) {
    if (typeof block.text === "string") total += estimateTextTokens(block.text);
    if (typeof block.content === "string") total += estimateTextTokens(block.content);
    if (block.input) total += estimateTextTokens(JSON.stringify(block.input)) + 8;
    if (typeof block.signature === "string") total += estimateTextTokens(block.signature);
    if (block.type === "image" || block.type === "video") total += 1_600;
    for (const media of block.media ?? []) {
      if (media.data || media.ref) total += 1_600;
    }
  }
  return total;
}

/**
 * 本地可复用前缀估算：当前上下文总量减去最后一条用户消息。仅在“最后一轮是新的用户输入”
 * 时有效（工具续轮没有新用户消息，回退会低估，此时返回 undefined 让调用方隐藏估算值）。
 * 与 provider 的实际缓存命中一起作为“两者结合”的回退路径。
 */
export function estimateReusablePrefixTokens(
  messages: readonly ChatMessage[] | null | undefined,
  totalContextTokens: number | null | undefined,
): number | undefined {
  if (!messages || messages.length === 0 || totalContextTokens == null || totalContextTokens <= 0) return undefined;
  const last = messages[messages.length - 1];
  if (last?.role !== "user") return undefined;
  return Math.max(0, totalContextTokens - estimateMessageTokens(last));
}

/** 前缀复用 pill 的悬浮明细：口径 + 命中/上一轮输入 tokens + 估算来源。 */
export function formatPrefixReuseTitle(
  stats: PrefixReuseStats,
  t: (zh: string, en: string) => string,
  formatTokensShort: (value: number) => string,
): string {
  const rateText = stats.rate !== null ? `${(stats.rate * 100).toFixed(1)}%` : "—";
  const base = stats.estimated
    ? t(
        `前缀复用（估算）${rateText}：本轮命中 ${formatTokensShort(stats.matchedTokens)} / 上一轮输入 ${formatTokensShort(stats.previousInputTokens)}`,
        `Prefix reuse (estimated) ${rateText}: matched ${formatTokensShort(stats.matchedTokens)} / previous input ${formatTokensShort(stats.previousInputTokens)}`,
      )
    : t(
        `前缀复用 ${rateText}：本轮命中 ${formatTokensShort(stats.matchedTokens)} / 上一轮输入 ${formatTokensShort(stats.previousInputTokens)}`,
        `Prefix reuse ${rateText}: matched ${formatTokensShort(stats.matchedTokens)} / previous input ${formatTokensShort(stats.previousInputTokens)}`,
      );
  return stats.estimated
    ? `${base}${t("；Provider 未回报缓存读取，按本地上下文前缀估算", "; provider did not report cache reads; estimated from the local context prefix")}`
    : `${base}${t("；分母为上一轮总输入，命中按本轮缓存读取计算", "; denominator is the previous call's total input; hits use this call's cache reads")}`;
}

/**
 * 缓存 pill 的统一悬浮明细（顶栏与上下文面板共用，消除重复拼接）：
 * 口径（本轮/累计）+ 精确命中率 + 读/写 tokens + 低价计费提示。
 */
export function formatCacheTitle(
  stats: CacheHitStats,
  opts: { cumulative: boolean },
  t: (zh: string, en: string) => string,
  formatTokensShort: (value: number) => string,
): string {
  const scope = opts.cumulative ? t("累计", "Session") : t("本轮", "Last call");
  const rateText = stats.rate !== null ? `${(stats.rate * 100).toFixed(1)}%` : "—";
  const base = t(
    `${scope}缓存命中 ${rateText}：读取 ${formatTokensShort(stats.cacheRead)} · 写入 ${formatTokensShort(stats.cacheWrite)}`,
    `${opts.cumulative ? "Session" : "Last-call"} cache hit ${rateText}: read ${formatTokensShort(stats.cacheRead)} · write ${formatTokensShort(stats.cacheWrite)}`,
  );
  return stats.cacheRead > 0
    ? `${base}${t("；缓存读取按低价计费", "; cached reads are billed at the lower cache rate")}`
    : base;
}
