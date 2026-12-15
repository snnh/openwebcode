import type { AudioContent, ChatMessage, ImageContent, ThinkingContent, ToolCallContent } from "../sessions/types.js";
import type { ThinkingMode, ThinkingStyle } from "../context/model-profile.js";
import { normalizeProviderError, ProviderError } from "./provider-error.js";
import { collectToolOutputs, parseArguments, providerRequestHeaders, requireResponseBody } from "./shared.js";
import { chatAudioFormat, collectToolMedia, openaiCompatibleMediaMessage, type ToolMediaItem } from "./tool-result-media.js";
import type { Provider, ProviderEvent, StreamChatRequest } from "./provider.js";

export interface OpenAICompatibleProviderOptions {
  name?: string;
  apiKey?: string;
  baseURL: string;
  /** 显式设置才发送 max_tokens；缺省不限制输出长度（端点自行决定）。 */
  maxTokens?: number;
  /** 自定义请求体：浅合并进 chat/completions 请求体，核心字段（model/messages/stream/tools 等）优先。 */
  extraBody?: Record<string, unknown>;
  reasoningEffort?: boolean;
  /** 思维链保留回传：历史 assistant 消息中的同源 thinking 块以 reasoning_content 回带
   * （deepseek/qwen/glm/kimi 等新模型要求；端点不识别该字段时可显式 false 关闭）。 */
  reasoningContent?: boolean;
  includeUsage?: boolean;
  /** SSE 流连续无 data 事件的最大毫秒数（心跳注释不计），超时判为半开连接断开并走重试；<=0 关闭。 */
  streamIdleTimeoutMs?: number;
  fetch?: typeof fetch;
}

interface ToolAccumulator {
  id: string;
  name: string;
  arguments: string;
}

/** 思考开关参数（OpenAI 兼容 /chat/completions 的 key 分发）：按模型目录声明的思考方式
 * （thinkingStyle）决定发哪种 key；值（enabled/disabled）原样不设限。adaptive 为 Anthropic
 * 特有模式（各家 OpenAI 兼容端点无此值），此处不发送。 */
function thinkingSwitchParam(style: ThinkingStyle | undefined, thinking: ThinkingMode | undefined): Record<string, unknown> {
  if (thinking === undefined || thinking === "adaptive") return {};
  switch (style) {
    case "thinking":
    case "fixed":
      // fixed（如 kimi-for-coding / glm-5.3）：官方不推荐传参，但用户显式选择仍尝试发送
      return { thinking: { type: thinking } };
    case "enable_thinking":
      return { enable_thinking: thinking === "enabled" };
    default:
      // effort_only / extended / adaptive / 未声明：无开关表达，不发（effort 已随 reasoning_effort 发送）
      return {};
  }
}

/** SSE 流 idle 默认上限：5 分钟无 data 事件判半开。思考型模型在端点缓冲思考时可能长时间静默，
 * 该值需覆盖此类场景；代理/网关的心跳注释不会重置计时（见 readSseData）。 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;

/** 单个 SSE 事件的字节上限：异常端点/代理可能持续喂字节却永不发送事件边界（空行），
 * 无界 buffer 会拖垮内存；超限属确定性协议错误，按不可重试处理（见 readSseData）。 */
export const MAX_SSE_EVENT_BYTES = 8 * 1024 * 1024;

/** 构造 chat/completions 请求体（provider 类与 llm-api 传输层共用；纯函数，便于两条路径逐字一致）。 */
export function buildOpenAICompatibleBody(
  request: StreamChatRequest,
  options: OpenAICompatibleProviderOptions,
): Record<string, unknown> {
  const maxTokens = request.maxTokens ?? options.maxTokens;
  // 思维链回传：请求级（模型能力声明）优先，回落 provider 级配置（默认开）
  const reasoningContent = request.reasoningContent ?? (options.reasoningContent !== false);
  return {
    ...options.extraBody,
    model: request.model,
    stream: true,
    ...(options.includeUsage !== false ? { stream_options: { include_usage: true } } : {}),
    // 未显式配置则不发送 max_tokens：不限制输出长度
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    // 请求级采样参数（chat 模式助手预设下发）；undefined 时不发，由端点默认决定
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.topP !== undefined ? { top_p: request.topP } : {}),
    ...(options.reasoningEffort !== false && request.effort ? { reasoning_effort: request.effort } : {}),
    // OpenAI service_tier（llm-api 0.4 双条件门控的宿主侧镜像：路由已按模型目录白名单校验）
    ...(request.serviceTier ? { service_tier: request.serviceTier } : {}),
    // 思考开关按模型目录声明（thinkingStyle）分发 key；值不设限（用户选什么传什么）：
    // - thinking/fixed：thinking:{type:enabled/disabled}（fixed 用户显式选择时仍尝试发送）
    // - enable_thinking：顶层 enable_thinking:bool（qwen）
    // - effort_only/extended/adaptive/未声明：不发开关（由模型自动；effort 有值已随 reasoning_effort 发）
    // 声明为本地：端点差异见 model-metadata.ts 各模型族默认。
    ...thinkingSwitchParam(request.thinkingStyle, request.thinking),
    messages: toOpenAIMessages(request.system, request.messages, options.name, reasoningContent),
    ...(request.tools.length > 0
      ? {
          tools: request.tools.map((tool) => ({
            type: "function",
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.inputSchema,
            },
          })),
        }
      : {}),
  };
}

/** 旧直连实现：仅保留协议请求体构造/回归测试；生产注册走 llm-api-provider.ts。 */
export class OpenAICompatibleProvider implements Provider {
  readonly name: string;
  readonly interfaceType = "openai-chat-completions" as const;
  private readonly fetch: typeof fetch;
  private readonly maxTokens: number | undefined;
  /** 同一 request 对象的序列化 body 缓存（见 requestBody）。 */
  private readonly requestBodyCache = new WeakMap<StreamChatRequest, string>();

  constructor(private readonly options: OpenAICompatibleProviderOptions) {
    this.name = options.name ?? "openai";
    this.fetch = options.fetch ?? globalThis.fetch;
    this.maxTokens = options.maxTokens;
  }

  /**
   * 序列化请求体（按 request 对象缓存）：streamProviderTurn 的重试逐 attempt 调 streamChat
   * 且复用同一 request 对象；大会话视图的转换（toOpenAIMessages 逐块 join/拷贝）+
   * JSON.stringify 单次即可达数十 MB，undici 还会再把整串编码成 Buffer——逐 attempt 重建
   * 会把这份瞬时分配放大数倍（默认 3 次）。WeakMap 以 request 为 key、随其释放自动回收；
   * 调用方每轮构建新 request 对象字面量，不存在同对象内容变更后复用旧 body 的路径。
   */
  private requestBody(request: StreamChatRequest): string {
    const cached = this.requestBodyCache.get(request);
    if (cached !== undefined) return cached;
    const body = JSON.stringify(buildOpenAICompatibleBody(request, this.options));
    this.requestBodyCache.set(request, body);
    return body;
  }

  async *streamChat(request: StreamChatRequest): AsyncIterable<ProviderEvent> {
    let response: Response;
    try {
      response = await this.fetch(`${this.options.baseURL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: providerRequestHeaders(this.options.apiKey),
      body: this.requestBody(request),
        signal: request.signal,
      });
    } catch (error) {
      throw normalizeProviderError(error);
    }
    const body = await requireResponseBody(response, "OpenAI-compatible provider");

    const tools = new Map<number, ToolAccumulator>();
    let stopReason: string | null = null;
    // 是否收到显式流结束哨兵（[DONE]）与是否已有产出：用于区分「端点不发 finish_reason
    // 但正常收尾」与「连接被截断/代理中断」——后者保持 error 以走 provider 重试层
    // （与 openai-responses-provider 同口径）。
    let sawStreamEnd = false;
    let sawOutput = false;
    let streamStarted = false;
    try {
      for await (const data of readSseData(body, { idleTimeoutMs: this.options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS })) {
        streamStarted = true;
        if (data === "[DONE]") {
          sawStreamEnd = true;
          break;
        }
        const chunk = JSON.parse(data) as OpenAIChunk;
        if (chunk.usage) {
          const cachedTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
          if (!Number.isSafeInteger(cachedTokens) || cachedTokens < 0 || cachedTokens > chunk.usage.prompt_tokens) {
            throw new Error("OpenAI-compatible provider returned invalid cached token usage");
          }
          yield {
            type: "usage",
            inputTokens: chunk.usage.prompt_tokens - cachedTokens,
            outputTokens: chunk.usage.completion_tokens,
            cacheRead: cachedTokens,
            cacheWrite: 0,
          };
        }
        for (const choice of chunk.choices ?? []) {
          stopReason = choice.finish_reason ?? stopReason;
          if (choice.delta.content) {
            sawOutput = true;
            yield { type: "text_delta", text: choice.delta.content };
          }
          if (choice.delta.reasoning_content) {
            sawOutput = true;
            yield { type: "thinking_delta", text: choice.delta.reasoning_content };
          }
          for (const call of choice.delta.tool_calls ?? []) {
            const current = tools.get(call.index) ?? { id: "", name: "", arguments: "" };
            if (call.id) current.id = call.id;
            if (call.function?.name) current.name += call.function.name;
            if (call.function?.arguments) current.arguments += call.function.arguments;
            tools.set(call.index, current);
            // 参数流式分片：id 就绪后上报（首个分片通常即携带 id/name）
            if (current.id) {
              sawOutput = true;
              yield {
                type: "tool_call_delta",
                id: current.id,
                ...(current.name ? { name: current.name } : {}),
                argumentsDelta: call.function?.arguments ?? "",
              };
            }
          }
        }
      }
    } catch (error) {
      throw normalizeProviderError(error, streamStarted);
    }

    for (const call of [...tools.entries()].sort(([a], [b]) => a - b).map(([, call]) => call)) {
      yield {
        type: "tool_call",
        id: call.id,
        name: call.name,
        input: parseArguments(call.arguments),
      };
    }
    yield { type: "done", stopReason: mapStopReason(stopReason, sawStreamEnd, sawOutput, tools.size > 0) };
  }
}

interface SseReadOptions {
  /** 连续无 data 事件的最大毫秒数（心跳注释不重置计时），超时判为半开连接；<=0 关闭。 */
  idleTimeoutMs?: number;
}

export async function* readSseData(body: ReadableStream<Uint8Array>, options?: SseReadOptions): AsyncIterable<string> {
  const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  /** 已消费/已搜索到的块内下标：事件逐个切片只前进游标，不反复拷贝整个 buffer。 */
  let consumed = 0;
  let searchStart = 0;
  const boundary = /\r?\n\r?\n/g;
  // 计时只在产出 data 事件时重置：代理/网关的心跳注释（": ping"）会持续喂字节，
  // 按字节或按 chunk 计时都会被心跳无限续命，半开连接永远暴露不出来
  let idleDeadline = Date.now() + idleTimeoutMs;
  const read = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (idleTimeoutMs <= 0) return reader.read();
    const remaining = idleDeadline - Date.now();
    if (remaining <= 0) throw idleTimeoutError(idleTimeoutMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(idleTimeoutError(idleTimeoutMs)), remaining);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    while (true) {
      const { done, value } = await read();
      buffer += decoder.decode(value, { stream: !done });
      // 从上次搜索位置继续找事件边界（分隔符最长 4 字节，跨 chunk 时保留尾部重扫）
      while (true) {
        boundary.lastIndex = Math.max(consumed, searchStart);
        const match = boundary.exec(buffer);
        if (!match || match.index === undefined) break;
        const event = buffer.slice(consumed, match.index).replace(/\r/g, "");
        consumed = match.index + match[0].length;
        searchStart = consumed;
        const data = sseEventData(event);
        if (data) {
          idleDeadline = Date.now() + idleTimeoutMs;
          yield data;
        }
      }
      if (done) {
        // 流末尾残留 buffer 可能无空行终止（端点提前关连接）：按最后一个事件再解析一次，
        // 否则收尾事件（如 [DONE]）被静默丢弃，成功响应会因此判失败
        const data = sseEventData(buffer.slice(consumed).replace(/\r/g, ""));
        if (data) yield data;
        break;
      }
      // 单事件字节上限：先按 UTF-16 长度做零成本上界判断（UTF-8 字节数 ≤ 3×length），
      // 仅当长度落入可能超限的区间时才计算真实字节数。
      const remainingLength = buffer.length - consumed;
      if (remainingLength > MAX_SSE_EVENT_BYTES ||
          (remainingLength > MAX_SSE_EVENT_BYTES / 3 && Buffer.byteLength(buffer.slice(consumed), "utf8") > MAX_SSE_EVENT_BYTES)) {
        throw new ProviderError(
          "stream_interrupted",
          `SSE event exceeded ${MAX_SSE_EVENT_BYTES} bytes without an event boundary`,
          false,
        );
      }
      // 下一轮从末尾回退最多 3 个字符，覆盖被 chunk 切开的 \r\n\r\n 分隔符
      searchStart = Math.max(consumed, buffer.length - 3);
      // 及时丢弃已消费前缀，避免大量事件后 buffer 长期持有旧内容；单事件很大时不会触发
      if (consumed > 64 * 1024) {
        buffer = buffer.slice(consumed);
        searchStart = Math.max(0, searchStart - consumed);
        consumed = 0;
      }
    }
  } finally {
    // 超时/中断路径上读者可能还挂着 pending read：先 cancel 释放连接再 releaseLock
    try { await reader.cancel(); } catch { /* 流已关闭时忽略 */ }
    reader.releaseLock();
  }
}
/** 从一个 SSE 事件块（已去 \r）中提取 data 载荷：多行 data: 按 SSE 规范以 \n 拼接。 */
function sseEventData(event: string): string {
  return event
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
}

function idleTimeoutError(idleTimeoutMs: number): ProviderError {
  return new ProviderError(
    "stream_interrupted",
    `SSE stream produced no data events for ${Math.round(idleTimeoutMs / 1000)}s (treating the connection as half-open)`,
    true,
  );
}

function toOpenAIMessages(system: string, messages: ChatMessage[], providerName?: string, reasoningContent = true): Array<Record<string, unknown>> {
  // 配对修复（与 openai-responses-provider 同款）：tool_call 与 tool 消息必须一一对应，
  // 否则端点 400（"tool_call_id is not found" / "must be followed by tool messages"）。
  // 孤儿来源：!shell 直写 shell-* tool_result（无 assistant tool_call）、中断/崩溃时
  // 结果未落盘、压缩边界裁掉 assistant 留结果。先收集 tool_result 映射，tool_call 发出后
  // 立即内联对应 tool 消息（缺失补占位），tool 角色消息不再单独输出（游离结果丢弃）。
  const outputs = collectToolOutputs(messages);
  // 候补输出池用游标顺序扫描（O(输出数) 均摊）：旧实现对每个 tool_call 线性 find，
  // 长会话工具调用密集时是 O(N×M)。consumedOutputIds 仍可被精确 call id 提前标记，
  // 游标遇到已消费 id 会跳过，语义与旧 find 完全一致。
  const fallbackIds = [...outputs.keys()];
  let fallbackCursor = 0;
  const consumedOutputIds = new Set<string>();
  const nextFallbackOutput = (): [string, string] | undefined => {
    while (fallbackCursor < fallbackIds.length) {
      const id = fallbackIds[fallbackCursor]!;
      if (consumedOutputIds.has(id)) { fallbackCursor += 1; continue; }
      return [id, outputs.get(id)!];
    }
    return undefined;
  };
  const toolMedia = collectToolMedia(messages);
  const result: Array<Record<string, unknown>> = [{ role: "system", content: system }];
  const emitted = new Set<string>();
  for (const message of messages) {
    if (message.role === "user") {
      const images = message.content.filter((block): block is ImageContent & { data: string } =>
        block.type === "image" && typeof block.data === "string");
      const audios = message.content.filter((block): block is AudioContent & { data: string } =>
        block.type === "audio" && typeof block.data === "string");
      const text = message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
      // 无媒体时维持纯字符串 content（兼容只认字符串的端点）；有媒体时走 parts 数组。
      // 空正文块不下发（纯附件的历史消息/占位缺失时可能留空串，部分端点会拒收空 text part）。
      // Chat Completions 的 input_audio 只接受 wav/mp3；其他格式以文本占位，避免整个请求 400。
      const audioParts = audios.flatMap((block): Record<string, unknown>[] => {
        const format = chatAudioFormat(block.mediaType);
        return format
          ? [{ type: "input_audio", input_audio: { data: block.data, format } }]
          : [{ type: "text", text: "(audio omitted: chat/completions supports only wav/mp3)" }];
      });
      result.push({
        role: "user",
        content: images.length === 0 && audioParts.length === 0
          ? text
          : [
              ...images.map((block) => ({ type: "image_url", image_url: { url: `data:${block.mediaType};base64,${block.data}` } })),
              ...audioParts,
              ...(text ? [{ type: "text", text }] : []),
            ],
      });
    } else if (message.role === "assistant") {
      // 同一 id 在多条 assistant 消息重复出现时只发一次（重复 tool_calls 会被端点拒绝）
      const toolCalls = message.content
        // 仅回放已有结果的调用；中断/截断留下的孤儿 call 若伪造占位结果，
        // 部分原厂会以「No tool output found」拒绝整个请求。
        .filter((block): block is ToolCallContent => {
          if (block.type !== "tool_call" || emitted.has(block.id)) return false;
          if (outputs.has(block.id)) return true;
          return nextFallbackOutput() !== undefined;
        })
        .map((block) => ({
          id: block.id,
          type: "function",
          function: { name: block.name, arguments: JSON.stringify(block.input) },
        }));
      for (const call of toolCalls) emitted.add(call.id);
      // 思维链保留回传：只回带同源 provider 的 thinking 块（Anthropic 走自己的签名回放，
      // 异 provider 的 thinking 对当前端点无意义），含 tool_calls 的消息同样回带。
      const reasoning = reasoningContent && providerName
        ? message.content
            .filter((block): block is ThinkingContent => block.type === "thinking" && block.provider === providerName)
            .map((block) => block.text)
            .join("\n")
        : "";
      result.push({
        role: "assistant",
        content: message.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("") || null,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });
      // 每个 tool_call 立即跟对应 tool 消息；结果缺失（中断未落盘）补占位，保证配对。
      // 附带媒体（read_media）抽出为工具批次结束后的**一条**合成 user 消息（多条 tool 消息
      // 之间不能插 user——端点要求 tool 消息紧跟各自 assistant 且连续；批量合并保持结构合法）。
      const batchMedia: ToolMediaItem[] = [];
      for (const call of toolCalls) {
        const exactOutput = outputs.get(call.id);
        const fallbackOutput = exactOutput === undefined ? nextFallbackOutput() : undefined;
        consumedOutputIds.add(exactOutput !== undefined ? call.id : (fallbackOutput?.[0] ?? call.id));
        result.push({
          role: "tool",
          tool_call_id: call.id,
          content: exactOutput ?? fallbackOutput?.[1] ?? "The run was interrupted before this tool finished; no result was produced.",
        });
        batchMedia.push(...(toolMedia.get(call.id) ?? []));
      }
      if (batchMedia.length > 0) result.push(openaiCompatibleMediaMessage(batchMedia));
    }
    // tool 角色消息的 tool_result 已内联到对应 assistant 之后，游离者丢弃（见上文）
  }
  return result;
}

/** finish_reason 缺失/未知时不能一概判失败：收到显式结束哨兵（[DONE]）且已有产出即为正常
 * 收尾（兼容只发哨兵、不发 finish_reason 的网关，与 openai-responses-provider 同判定）；
 * 无哨兵的 EOF 视作连接截断，保持 error 以走 provider 重试层。 */
function mapStopReason(
  reason: string | null,
  sawStreamEnd: boolean,
  sawOutput: boolean,
  hasToolCalls: boolean,
): "end_turn" | "tool_use" | "max_tokens" | "refusal" | "error" {
  if (reason === "tool_calls" || reason === "function_call") return "tool_use";
  if (reason === "length") return "max_tokens";
  if (reason === "content_filter") return "refusal";
  if (reason === "stop") return "end_turn";
  if (sawStreamEnd && sawOutput) return hasToolCalls ? "tool_use" : "end_turn";
  return "error";
}

interface OpenAIChunk {
  choices?: Array<{
    finish_reason: string | null;
    delta: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number };
  } | null;
}
