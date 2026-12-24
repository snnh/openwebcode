/** 模型服务商接口协议词汇表：四种对话协议 + 两种决策模型协议（@snnh/llm-api 0.4.5 起）。 */
export const MODEL_INTERFACE_TYPES = [
  "anthropic-messages",
  "openai-chat-completions",
  "openai-responses",
  "gemini-generate-content",
  "systemone",
  "openai-decisions",
] as const;

export type ModelInterfaceType = (typeof MODEL_INTERFACE_TYPES)[number];
export type DecisionInterfaceType = "systemone" | "openai-decisions";
export type ChatInterfaceType = Exclude<ModelInterfaceType, DecisionInterfaceType>;

export function isDecisionInterfaceType(value: unknown): value is DecisionInterfaceType {
  return value === "systemone" || value === "openai-decisions";
}

export function isChatInterfaceType(value: unknown): value is ChatInterfaceType {
  return value === "anthropic-messages" || value === "openai-chat-completions"
    || value === "openai-responses" || value === "gemini-generate-content";
}
