/** 会话配置更新（PUT /api/sessions/:id/config）已知 400 错误的中文本地化。 */
type Translate = (zh: string, en: string) => string;

export function configErrorMessage(error: unknown, t: Translate): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const message = raw.trim();
  if (!message) return t("模式切换失败", "Mode change failed");
  if (/^persistentReasoning cannot be combined with effort$/i.test(message)) {
    return t("持续思考（24h）不能与思考强度同时开启", "Persistent reasoning (24h) cannot be combined with thinking effort");
  }
  if (/^persistentReasoning cannot be combined with reasoningMode pro$/i.test(message)) {
    return t("持续思考（24h）不能与 Pro 推理模式同时开启", "Persistent reasoning (24h) cannot be combined with Pro reasoning mode");
  }
  if (/^reasoningMode must be standard or pro$/i.test(message)) {
    return t("推理模式只能是 Standard 或 Pro", "Reasoning mode must be Standard or Pro");
  }
  if (/^persistentReasoning must be a boolean$/i.test(message)) {
    return t("持续思考开关取值无效", "Invalid persistent reasoning value");
  }
  if (/^serviceTier must match/i.test(message)) {
    return t("服务层级格式无效", "Invalid service tier");
  }
  const fieldLabels = (field: string): { zh: string; en: string } => field === "serviceTier"
    ? { zh: "服务层级", en: "service tiers" }
    : field === "reasoningMode" ? { zh: "推理模式", en: "reasoning modes" } : { zh: "持续思考", en: "persistent reasoning" };
  let match = /^Provider (.+) does not support (serviceTier|reasoningMode|persistentReasoning)$/i.exec(message);
  if (match) {
    const { zh, en } = fieldLabels(match[2]!);
    return t(`服务商 ${match[1]} 不支持${zh}`, `Provider ${match[1]} does not support ${en}`);
  }
  match = /^Model (.+) does not declare (serviceTier|reasoningMode|persistentReasoning)(?: (.+))?$/i.exec(message);
  if (match) {
    const { zh, en } = fieldLabels(match[2]!);
    return t(`模型 ${match[1]} 未声明该${zh}能力`, `Model ${match[1]} does not declare this ${en} capability`);
  }
  return message;
}
