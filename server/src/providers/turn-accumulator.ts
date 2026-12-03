import type { MessageContent, ToolCallContent, WebSearchCallContent } from "../sessions/types.js";
import type { ProviderEvent } from "./provider.js";
import { recordToolCallId } from "./shared.js";
import { replaceThinkingBlockById } from "./thinking-merge.js";

type UsageEvent = Extract<ProviderEvent, { type: "usage" }>;
type DoneEvent = Extract<ProviderEvent, { type: "done" }>;

export interface ProviderTurnAccumulatorOptions {
  /** thinking/web_search_call 块归属的 provider 名（回放同源校验）。 */
  providerName: string;
  /** tool_call id 去重日志标签（agent-runner / sub-agent / chat-runner）。 */
  dedupeLabel: string;
  /** web_search_call 是否写 provider 字段；chat 模式历史没有该字段，保持原样。 */
  webSearchProvider?: boolean;
  /** tool_call 块是否延后由调用方追加；chat-runner 历史顺序是正文/思考在前、调用在后。 */
  deferToolCalls?: boolean;
  /** 首个同 id tool_call 回调（chat-runner 用于实时上抛）。 */
  onToolCall?: (call: ToolCallContent) => void;
}

/**
 * Provider 流式事件 → assistant 消息块增量累加器。
 *
 * 关键点：事件在到达时立即折叠成消息块，不再把整轮 ProviderEvent[] 留在内存里。
 * 重试/模型 fallback 时调用 reset() 丢弃上一 attempt 的增量；调用方仍保留 onEvent
 * 做实时 WS/SSE 推送。数组只保存最终消息块，不保存 delta 分片。
 */
export class ProviderTurnAccumulator {
  readonly content: MessageContent[] = [];
  readonly toolCalls: ToolCallContent[] = [];
  readonly usages: UsageEvent[] = [];
  /** text_delta 累计（abort 部分落盘/子代理结论用；text_end 仅在没有 delta 时兜底）。 */
  text = "";
  /** thinking_delta 累计（快速模型正文为空时兜底）。 */
  thinking = "";
  stopReason: DoneEvent["stopReason"] | undefined;

  private activeTextIndex: number | undefined;
  private activeThinkingIndex: number | undefined;
  private readonly toolCallIds = new Set<string>();

  constructor(private readonly options: ProviderTurnAccumulatorOptions) {}

  /** 重试/fallback 前清空：保留对象本身，避免重新分配大数组。 */
  reset(): void {
    this.content.length = 0;
    this.toolCalls.length = 0;
    this.usages.length = 0;
    this.text = "";
    this.thinking = "";
    this.stopReason = undefined;
    this.activeTextIndex = undefined;
    this.activeThinkingIndex = undefined;
    this.toolCallIds.clear();
  }

  push(event: ProviderEvent): void {
    switch (event.type) {
      case "text_delta": {
        this.text += event.text;
        const active = this.activeTextIndex === undefined ? undefined : this.content[this.activeTextIndex];
        if (active?.type === "text") active.text = `${active.text ?? ""}${event.text}`;
        else {
          this.content.push({ type: "text", text: event.text });
          this.activeTextIndex = this.content.length - 1;
        }
        return;
      }
      case "text_end": {
        const completed: MessageContent = {
          type: "text",
          text: event.text,
          ...(event.signature ? { textSignature: event.signature } : {}),
        };
        if (this.activeTextIndex === undefined) this.content.push(completed);
        else this.content[this.activeTextIndex] = completed;
        this.activeTextIndex = undefined;
        if (this.text === "") this.text = event.text;
        return;
      }
      case "thinking_delta": {
        this.thinking += event.text;
        const active = this.activeThinkingIndex === undefined ? undefined : this.content[this.activeThinkingIndex];
        if (active?.type === "thinking") active.text = `${active.text ?? ""}${event.text}`;
        else {
          this.content.push({ type: "thinking", text: event.text, provider: this.options.providerName });
          this.activeThinkingIndex = this.content.length - 1;
        }
        return;
      }
      case "thinking_end": {
        const completed: MessageContent = {
          type: "thinking",
          text: event.text,
          ...(event.signature ? { signature: event.signature } : {}),
          ...(event.redacted ? { redacted: event.redacted } : {}),
          provider: this.options.providerName,
        };
        if (this.activeThinkingIndex !== undefined) {
          // 活动槽位（thinking_delta 累积中）：原位替换。
          this.content[this.activeThinkingIndex] = completed;
        } else if (event.signature !== undefined && replaceThinkingBlockById(this.content, event.signature, completed)) {
          // B3（Azure encrypted_content 回填）：同一 reasoning item 的第二次 thinking_end
          // 以 enriched signature 原位替换早期块，避免追加出重复块。
        } else {
          this.content.push(completed);
        }
        this.activeThinkingIndex = undefined;
        if (this.thinking === "") this.thinking = event.text;
        return;
      }
      case "tool_call": {
        if (!recordToolCallId(this.toolCallIds, event.id, event.name, this.options.dedupeLabel)) return;
        const call: ToolCallContent = {
          type: "tool_call",
          id: event.id,
          ...(event.itemId ? { itemId: event.itemId } : {}),
          ...(event.signature ? { signature: event.signature } : {}),
          ...(event.providerId ? { providerId: event.providerId } : {}),
          name: event.name,
          input: event.input,
        };
        this.toolCalls.push(call);
        if (!this.options.deferToolCalls) this.content.push(call);
        this.options.onToolCall?.(call);
        return;
      }
      case "web_search_call": {
        if (typeof event.item?.id !== "string") return;
        const block: WebSearchCallContent = {
          type: "web_search_call",
          signature: JSON.stringify(event.item),
          id: event.item.id,
          ...(typeof event.item.status === "string" ? { status: event.item.status } : {}),
          ...(this.options.webSearchProvider ? { provider: this.options.providerName } : {}),
        };
        this.content.push(block);
        return;
      }
      case "usage": {
        this.usages.push(event);
        return;
      }
      case "done": {
        this.stopReason = event.stopReason;
        return;
      }
      default:
        // 其余分片（tool_call_delta/server_tool）只用于实时展示，不落盘。
        return;
    }
  }
}
