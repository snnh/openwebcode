import { createHash } from "node:crypto";
import { createLLM, isLLMError, type LLM, type LLMEvent, type LLMConfig, type RawBodyChatRequest, type ResponsesResponse, type StopReason } from "@snnh/llm-api";
import { getUserAgent } from "../user-agent.js";
import { buildAnthropicBody, type AnthropicProviderOptions } from "./anthropic-request.js";
import { buildGeminiBody, normalizeGeminiBaseURL } from "./gemini-request.js";
import { classifyHttpError, normalizeProviderError, ProviderError } from "./provider-error.js";
import type { Provider, ProviderEvent, StreamChatRequest } from "./provider.js";
import { buildOpenAICompatibleBody, type OpenAICompatibleProviderOptions } from "./openai-compatible-provider.js";
import { buildOpenAIResponsesBody, type OpenAIResponsesProviderOptions } from "./openai-responses-provider.js";
import { encodeTextSignatureV1 } from "./responses-replay.js";
import { parseArguments } from "./shared.js";
import type { ChatInterfaceType } from "./interface-types.js";

/** llm-api 0.4.1 的 provider id 接受 ASCII 与 CJK；OWC 配置名还允许空格等字符。 */
const LLM_API_ID = /^[A-Za-z0-9._:/\-\u3007\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]{1,64}$/;

/** 把 llm-api 停止原因收敛到 OWC 的 ProviderEvent 联合：pause_turn 表示服务端工具暂停，
 *  OWC 无对应续跑语义，按正常结束处理（避免当作流截断触发重试）。 */
function mapStopReason(reason: StopReason): Extract<ProviderEvent, { type: "done" }>["stopReason"] {
  return reason === "pause_turn" ? "end_turn" : reason;
}

/** 把用户可见的配置名稳定映射为库内合法 id，注册表仍使用原始名称。 */
export function llmApiProviderId(name: string): string {
  if (LLM_API_ID.test(name)) return name;
  return `owc-${createHash("sha256").update(name).digest("hex").slice(0, 16)}`;
}

export interface LLMApiProviderOptions {
  name: string;
  interfaceType: ChatInterfaceType;
  baseURL?: string;
  /** 接口路径（可选；缺省按接口协议默认路径）。 */
  path?: string;
  apiKey?: string;
  /** 自定义 API Key 请求头 / 认证方案（决策端点或 Azure 等需要）。 */
  authHeader?: string;
  authScheme?: string;
  promptCaching?: boolean;
  includeUsage?: boolean;
  extraBody?: Record<string, unknown>;
  streamIdleTimeoutMs?: number;
  /** Test/embedding override; production uses global fetch. */
  fetch?: typeof fetch;
}

/**
 * DeepSeek 等 OpenAI 兼容端点把缓存命中放在 usage 顶层
 * `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`，而当前 `@snnh/llm-api`
 * 只解析 `prompt_tokens_details.cached_tokens`。用其 onRawEvent 钩子补读顶层字段，
 * 让缓存命中率与前缀复用率拿到真实值；字段缺失/非法时返回 undefined，不影响主链路。
 */
function parseTopLevelCacheRead(raw: string): number | undefined {
  if (!raw.includes("prompt_cache_hit_tokens") && !raw.includes("prompt_cache_miss_tokens")) return undefined;
  try {
    const parsed = JSON.parse(raw) as {
      usage?: {
        prompt_tokens?: unknown;
        prompt_cache_hit_tokens?: unknown;
        prompt_cache_miss_tokens?: unknown;
      };
    };
    const usage = parsed.usage;
    if (!usage || typeof usage.prompt_tokens !== "number" || !Number.isSafeInteger(usage.prompt_tokens) || usage.prompt_tokens < 0) {
      return undefined;
    }
    const promptTokens = usage.prompt_tokens;
    const hit = usage.prompt_cache_hit_tokens;
    if (typeof hit === "number" && Number.isSafeInteger(hit) && hit >= 0 && hit <= promptTokens) return hit;
    const miss = usage.prompt_cache_miss_tokens;
    if (typeof miss === "number" && Number.isSafeInteger(miss) && miss >= 0 && miss <= promptTokens) return promptTokens - miss;
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * @snnh/llm-api 传输适配层：协议请求体仍由各 provider 的纯函数构造，统一交给
 * llm-api 做认证、超时、重试关闭后的单次请求与 SSE 事件归一。
 *
 * 这样 OWC 的 Responses 原样回放、Anthropic 工具配对、prompt cache 断点等既有语义
 * 不因换调用层而改变；llm-api 负责统一的错误/事件边界，后续可以把请求体构造也
 * 逐步收敛进库。
 */
export class LLMApiProvider implements Provider {
  readonly name: string;
  readonly interfaceType: LLMApiProviderOptions["interfaceType"];
  readonly promptCaching: boolean;
  private readonly llm: LLM;
  private readonly apiProviderId: string;
  private readonly bodyCache = new WeakMap<StreamChatRequest, Record<string, unknown>>();

  constructor(private readonly options: LLMApiProviderOptions) {
    this.name = options.name;
    this.interfaceType = options.interfaceType;
    this.promptCaching = options.promptCaching ?? true;
    this.apiProviderId = llmApiProviderId(options.name);
    this.llm = createLLM(this.config(), {
      env: process.env,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  private config(): LLMConfig {
    const anthropic = this.interfaceType === "anthropic-messages";
    const anthropicBase = (this.options.baseURL ?? "https://api.anthropic.com").replace(/\/+$/, "");
    const anthropicPath = anthropicBase.endsWith("/v1") ? "/messages" : "/v1/messages";
    const baseURL = this.interfaceType === "gemini-generate-content"
      ? normalizeGeminiBaseURL(this.options.baseURL)
      : this.options.baseURL;
    const resolverPath = this.options.path ?? (anthropic ? anthropicPath : undefined);
    const customAuth = this.options.authHeader !== undefined || this.options.authScheme !== undefined;
    return {
      version: 1,
      force: true,
      providers: [{
        id: this.apiProviderId,
        displayName: this.name,
        interfaceType: this.interfaceType,
        // Anthropic SDK 的 baseURL 语义是「站点根」，messages 路径固定为 /v1/messages；
        // OWC 档案预设同样保存站点根（如 https://api.anthropic.com）。OpenAI 系的
        // baseURL 则已含 /v1，故只在 Anthropic 上补 path；档案显式配置 path 时优先。
        ...(anthropic
          ? { baseUrl: anthropicBase, ...(resolverPath ? { path: resolverPath } : {}) }
          : baseURL ? { baseUrl: baseURL } : {}),
        ...(!anthropic && resolverPath ? { path: resolverPath } : {}),
        ...(this.options.apiKey ? { apiKey: this.options.apiKey } : {}),
        ...(customAuth
          ? { auth: {
              ...(this.options.authHeader ? { header: this.options.authHeader } : {}),
              ...(this.options.authScheme !== undefined ? { scheme: this.options.authScheme } : {}),
            } }
          : {}),
        // 生产并发上限由 ProviderRegistry 的 ConcurrencyLimitedProvider 统一包装，
        // 这里不再叠加第二队列。重试同理收口在 retry.ts。
        caching: anthropic ? (this.promptCaching ? "explicit" : "none") : "auto",
        includeUsage: this.options.includeUsage !== false,
        // llm-api 0.2 起 maxAttempts 是包含首次请求的总次数，1 表示关闭库内重试。
        // OWC 的重试统一收口在 collectProviderTurn。
        retry: { maxAttempts: 1 },
        family: "default",
        ...(this.options.streamIdleTimeoutMs !== undefined
          ? { streamIdleTimeoutMs: this.options.streamIdleTimeoutMs }
          : {}),
      }],
      families: [{
        id: "default",
        provider: this.apiProviderId,
        match: ["^"],
        force: true,
        contextWindow: 1_000_000,
        maxOutput: 64_000,
        // 请求体由 OWC 的协议纯函数构造并经 rawBody 下发，库不负责映射思考参数；
        // 因此这里只声明工具能力，避免库按自身 thinkingStyle 规则做无意义校验。
        capabilities: { tools: true },
      }],
    };
  }

  private body(request: StreamChatRequest): Record<string, unknown> {
    const cached = this.bodyCache.get(request);
    if (cached) return cached;
    let body: Record<string, unknown>;
    if (this.interfaceType === "anthropic-messages") {
      const options: AnthropicProviderOptions = {
        ...(this.options.extraBody ? { extraBody: this.options.extraBody } : {}),
        promptCaching: this.promptCaching,
      };
      body = buildAnthropicBody(request, options);
    } else if (this.interfaceType === "gemini-generate-content") {
      body = buildGeminiBody(request, {
        providerName: this.name,
        ...(this.options.extraBody ? { extraBody: this.options.extraBody } : {}),
      });
    } else if (this.interfaceType === "openai-responses") {
      const options: OpenAIResponsesProviderOptions = {
        name: this.name,
        baseURL: this.options.baseURL ?? "https://api.openai.com/v1",
        ...(this.options.extraBody ? { extraBody: this.options.extraBody } : {}),
      };
      body = buildOpenAIResponsesBody(request, options);
    } else {
      const options: OpenAICompatibleProviderOptions = {
        name: this.name,
        baseURL: this.options.baseURL ?? "https://api.openai.com/v1",
        ...(this.options.extraBody ? { extraBody: this.options.extraBody } : {}),
        ...(this.options.includeUsage !== undefined ? { includeUsage: this.options.includeUsage } : {}),
      };
      body = buildOpenAICompatibleBody(request, options);
    }
    this.bodyCache.set(request, body);
    return body;
  }

  async *streamChat(request: StreamChatRequest): AsyncIterable<ProviderEvent> {
    // 持续思考（GPT-6.3 persistent reasoning）走 Responses 后台生命周期：rawBody 只用于
    // 保留 OWC 的消息回放语义，库负责 create/retrieve/wait 与错误归一。
    if (this.interfaceType === "openai-responses" && request.persistentReasoning === "24h") {
      yield* this.streamPersistent(request);
      return;
    }
    const body = this.body(request);
    const chat: RawBodyChatRequest = {
      model: request.model,
      provider: this.apiProviderId,
      rawBody: body,
      headers: { "user-agent": getUserAgent() },
      signal: request.signal,
    };
    let streamStarted = false;
    // 顶层缓存字段在 usage 事件之前到达；每个请求独立，避免跨请求串值。
    let cacheReadOverride: number | undefined;
    const onRawEvent = this.interfaceType === "openai-chat-completions"
      ? (raw: string): void => {
          const parsed = parseTopLevelCacheRead(raw);
          if (parsed !== undefined) cacheReadOverride = parsed;
        }
      : undefined;
    try {
      for await (const event of this.llm.chatStream(chat, onRawEvent ? { onRawEvent } : {})) {
        const mapped = this.mapEvent(event, cacheReadOverride);
        if (mapped) {
          streamStarted = true;
          yield mapped;
        }
      }
    } catch (error) {
      throw this.mapError(error, streamStarted);
    }
  }

  /** persistentReasoning 的 rawBody：强制 background / 24h deadline / hosted clock。 */
  private persistentBody(request: StreamChatRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      ...this.body(request),
      stream: false,
      background: true,
    };
    const tools = Array.isArray(body.tools) ? [...body.tools] : [];
    if (!tools.some((tool) => {
      const item = tool && typeof tool === "object" ? tool as Record<string, unknown> : undefined;
      return item?.type === "clock";
    })) {
      tools.push({ type: "clock" });
    }
    body.tools = tools;
    const reasoning = body.reasoning && typeof body.reasoning === "object" && !Array.isArray(body.reasoning)
      ? { ...(body.reasoning as Record<string, unknown>) }
      : {};
    // 持久思考不能同时下发 effort；deadline 由库在普通路径自动注入，rawBody 路径在此补齐。
    delete reasoning.effort;
    delete reasoning.mode;
    reasoning.experimental = { persistent: { deadline: "24h" } };
    body.reasoning = reasoning;
    // 持久任务默认要求可回放的加密推理；显式 include 让无状态端点也能返回密文。
    const include = Array.isArray(body.include) ? [...body.include] : [];
    if (!include.includes("reasoning.encrypted_content")) include.push("reasoning.encrypted_content");
    body.include = include;
    return body;
  }

  private async *streamPersistent(request: StreamChatRequest): AsyncIterable<ProviderEvent> {
    let job: ResponsesResponse;
    try {
      job = await this.llm.responses.create({
        model: request.model,
        provider: this.apiProviderId,
        messages: [],
        rawBody: this.persistentBody(request),
        headers: { "user-agent": getUserAgent() },
        signal: request.signal,
      });
    } catch (error) {
      throw this.mapError(error, false);
    }
    // 复用 server_tool 活动链路：前端显示后台任务运行中，完成后收尾。
    yield { type: "server_tool", tool: "background", phase: "start" };
    let done: ResponsesResponse;
    try {
      done = await this.llm.responses.wait(job.id, {
        intervalMs: 2_000,
        timeoutMs: 25 * 60 * 60 * 1000,
        signal: request.signal,
      });
    } catch (error) {
      // 用户中止只停止本地等待；主动取消上游后台任务，避免继续计费。
      if (request.signal.aborted) await this.llm.responses.cancel(job.id).catch(() => undefined);
      yield { type: "server_tool", tool: "background", phase: "end" };
      throw this.mapError(error, true);
    }
    // done 必须是流末事件：先收尾活动标签，再回放最终 output。
    yield { type: "server_tool", tool: "background", phase: "end" };
    yield* this.persistentEvents(done);
  }

  /** 后台 Responses 快照 → OWC ProviderEvent；output items 保持有序回放语义。 */
  private *persistentEvents(response: ResponsesResponse): Iterable<ProviderEvent> {
    if (response.status === "failed") {
      throw new ProviderError("unknown", response.error?.message ?? "Responses background job failed", false);
    }
    if (response.status === "cancelled") {
      throw new DOMException("Responses background job was cancelled", "AbortError");
    }
    let emittedText = false;
    let emittedTool = false;
    for (const raw of response.output ?? []) {
      const item = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
      if (!item) continue;
      if (item.type === "reasoning") {
        const text = responseItemText(item, ["content", "summary"]);
        if (text) {
          yield { type: "thinking_end", text, signature: JSON.stringify(item) };
        }
        continue;
      }
      if (item.type === "message") {
        const text = responseItemText(item, ["content"]);
        if (!text) continue;
        const id = typeof item.id === "string" ? item.id : undefined;
        const phase = typeof item.phase === "string" ? item.phase : undefined;
        yield {
          type: "text_end",
          text,
          ...(id ? { signature: encodeTextSignatureV1(id, phase) } : {}),
        };
        emittedText = true;
        continue;
      }
      if (item.type === "function_call") {
        const name = typeof item.name === "string" ? item.name : "";
        const id = typeof item.call_id === "string" ? item.call_id : typeof item.id === "string" ? item.id : "";
        if (!name || !id) continue;
        const rawArguments = item.arguments;
        const input = typeof rawArguments === "string"
          ? parseArguments(rawArguments)
          : rawArguments && typeof rawArguments === "object" && !Array.isArray(rawArguments)
            ? rawArguments as Record<string, unknown>
            : {};
        yield {
          type: "tool_call",
          id,
          name,
          input,
          ...(typeof item.id === "string" && item.id.startsWith("fc_") ? { itemId: item.id } : {}),
        };
        emittedTool = true;
        continue;
      }
      if (item.type === "web_search_call") {
        yield { type: "web_search_call", item };
      }
    }
    // 兼容端点可能只回 normalized 字段（output 缺失/裁剪）：补发文本与工具调用。
    if (!emittedText && response.outputText) {
      yield { type: "text_end", text: response.outputText };
    }
    if (!emittedTool) {
      for (const call of response.toolCalls ?? []) {
        yield {
          type: "tool_call",
          id: call.id,
          name: call.name,
          input: call.input,
          ...(call.itemId ? { itemId: call.itemId } : {}),
          ...(call.signature ? { signature: call.signature } : {}),
          ...(call.providerId ? { providerId: call.providerId } : {}),
        };
        emittedTool = true;
      }
    }
    const usage = response.usage;
    const cacheRead = usage?.cacheRead ?? 0;
    const cacheWrite = usage?.cacheWrite ?? 0;
    yield {
      type: "usage",
      inputTokens: Math.max(0, (usage?.inputTokens ?? 0) - cacheRead - cacheWrite),
      outputTokens: usage?.outputTokens ?? 0,
      cacheRead,
      cacheWrite,
    };
    const stopReason = response.stopReason
      ?? (response.status === "incomplete" ? "max_tokens" : emittedTool ? "tool_use" : "end_turn");
    yield {
      type: "done",
      stopReason: mapStopReason(stopReason),
      ...(response.serviceTier ? { serviceTier: response.serviceTier } : {}),
    };
  }

  private mapEvent(event: LLMEvent, cacheReadOverride?: number): ProviderEvent | undefined {
    switch (event.type) {
      case "text_delta":
      case "thinking_delta":
      case "tool_call_delta":
      case "tool_call":
      case "server_tool":
      case "web_search_call":
        return event;
      case "done":
        // OWC 的 ProviderEvent 以 stopReason=error 表达截断；不向上透传新版的
        // truncated 辅助字段，避免改变 turn 累加器与落盘事件形状。
        return {
          type: "done",
          stopReason: mapStopReason(event.stopReason),
          ...(event.serviceTier ? { serviceTier: event.serviceTier } : {}),
        };
      case "text_end":
        // Gemini 的 text_end.signature 是原生 thoughtSignature；Responses 则是 v1 item 签名。
        if (this.interfaceType === "gemini-generate-content") {
          return { type: "text_end", text: event.text, ...(event.signature ? { signature: event.signature } : {}) };
        }
        if (this.interfaceType !== "openai-responses") return undefined;
        return {
          type: "text_end",
          text: event.text,
          ...(event.signature
            ? { signature: event.signature }
            : event.itemId
              ? { signature: encodeTextSignatureV1(event.itemId, event.phase) }
              : {}),
        };
      case "thinking_end": {
        const signature = this.interfaceType === "openai-responses" && event.item
          ? JSON.stringify(event.item)
          : event.signature;
        return {
          type: "thinking_end",
          text: event.text,
          ...(signature ? { signature } : {}),
          ...(event.redacted ? { redacted: event.redacted } : {}),
        };
      }
      case "usage": {
        // OpenAI 系（chat / Responses）的 input_tokens 含 cache 读写；OWC 计费/水位
        // 口径要求拆开。Anthropic 的 input_tokens 本身不含 cache 读写，保持原值。
        const cacheRead = cacheReadOverride ?? event.cacheRead;
        const inputTokens = this.interfaceType === "anthropic-messages"
          ? event.inputTokens
          : Math.max(0, event.inputTokens - cacheRead - event.cacheWrite);
        return { type: "usage", inputTokens, outputTokens: event.outputTokens, cacheRead, cacheWrite: event.cacheWrite };
      }
      case "error":
        throw event.error;
      default:
        return undefined;
    }
  }

  private mapError(error: unknown, streamStarted: boolean): unknown {
    if (error instanceof Error && error.name === "AbortError") return error;
    if (isLLMError(error)) {
      if (error.code === "ABORTED") return new DOMException(error.message, "AbortError");
      // 额度耗尽不是瞬时限流；必须在 HTTP status 归类前处理，否则 429/403 会
      // 分别落成可重试 rate_limit / 不可重试 permission，丢失结构化原因。
      if (error.code === "QUOTA_EXHAUSTED") {
        return new ProviderError("quota", error.message, false, error.retryAfterMs, { cause: error });
      }
      // 工具参数被截断通常意味着流在工具块中途断开，值得按流中断重试；
      // 真正的 JSON 非法（reason 不同）仍按不可重试的请求错误处理。
      if (error.code === "INVALID_TOOL_ARGUMENTS") {
        return error.reason === "tool-arguments-truncated"
          ? new ProviderError("stream_interrupted", error.message, true, error.retryAfterMs, { cause: error })
          : new ProviderError("invalid_request", error.message, false, undefined, { cause: error });
      }
      if (error.status !== undefined) {
        return classifyHttpError(error.status, error.message, error.retryAfterMs);
      }
      switch (error.code) {
        case "RATE_LIMITED":
        case "QUOTA":
          return new ProviderError("rate_limit", error.message, true, error.retryAfterMs);
        case "MISSING_CREDENTIAL":
          return new ProviderError("authentication", error.message, false);
        case "CONTEXT_WINDOW_EXCEEDED":
        case "INVALID_REQUEST":
        case "INVALID_CONFIG":
        case "UNSUPPORTED_FEATURE":
        case "UNKNOWN_MODEL":
          return new ProviderError("invalid_request", error.message, false);
        case "TRANSPORT":
          return streamStarted
            ? new ProviderError("stream_interrupted", error.message, true, error.retryAfterMs)
            : new ProviderError("network", error.message, true, error.retryAfterMs);
        default:
          return new ProviderError("unknown", error.message, false, undefined, { cause: error });
      }
    }
    return normalizeProviderError(error);
  }
}

/** Responses item 的文本内容（message.content / reasoning.content/summary）。 */
function responseItemText(item: Record<string, unknown>, fields: string[]): string {
  for (const field of fields) {
    const value = item[field];
    if (!Array.isArray(value)) continue;
    const text = value
      .map((part) => part && typeof part === "object" && !Array.isArray(part)
        ? (part as Record<string, unknown>).text
        : undefined)
      .filter((part): part is string => typeof part === "string")
      .join("");
    if (text) return text;
  }
  return "";
}
