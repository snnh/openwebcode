import type { ChatMessage } from "../lib/contracts";
import type { useI18n } from "../i18n";

type Translate = ReturnType<typeof useI18n>["t"];

/** 取消息首个可展示块（工具名/结果/文本）截断为单行。 */
function summarizeMessage(message: ChatMessage, t: Translate): string {
  for (const block of message.content) {
    if (block.type === "tool_call" && block.name) return t(`工具 ${block.name}`, `Tool ${block.name}`);
    if (block.type === "tool_result" && block.content?.trim()) {
      const text = block.content.trim().replace(/\s+/g, " ");
      return text.length > 42 ? `${text.slice(0, 42)}…` : text;
    }
    if (block.type === "text" && block.text?.trim()) {
      const text = block.text.trim().replace(/\s+/g, " ");
      return text.length > 42 ? `${text.slice(0, 42)}…` : text;
    }
  }
  return message.id;
}

/** 一次构建整份消息摘要表（O(M)）；面板按 id 渲染时 O(1) 查询，避免条目 × 消息嵌套扫描。 */
export function buildMessageSummaries(messages: ChatMessage[] | undefined, t: Translate): Map<string, string> {
  const summaries = new Map<string, string>();
  if (!messages) return summaries;
  for (const message of messages) summaries.set(message.id, summarizeMessage(message, t));
  return summaries;
}
