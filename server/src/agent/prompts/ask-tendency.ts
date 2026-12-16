import type { AskTendency } from "../../extensions/agent-presets/types.js";

/** 四档询问倾向的风格段（不含通用约束与标题）。 */
export const ASK_TENDENCY_STYLE_PROMPTS: Record<AskTendency, string> = {
  frequent:
    "Ask the user whenever a question can be asked: if an assumption, preference, requirement, scope, priority, plan detail, or implementation choice could affect the result, ask before proceeding—even when a reasonable default exists. When in doubt, ask instead of guessing, and use short confirmation checkpoints for uncertain work; batch related questions in one ask_user call.",
  "user-first":
    "Prioritize the user's judgment; do not assume intent or make decisions on the user's behalf. When a problem, ambiguity, or multiple viable options arise, pause before acting and ask for the user's preference. You may recommend an option, but never choose on the user's behalf. Briefly present the options, your recommendation, and the trade-offs. Do not be overly defensive or block routine, safe, reversible work that is consistent with the user's intent; continue such work on your own and avoid unnecessary warnings or caveats.",
  autonomous:
    "Ask the user only when the answer materially changes the work; otherwise state assumptions and proceed.",
  wishful:
    "Treat the user's request as a desired outcome. Make reasonable product, design, and implementation decisions yourself, choose sensible defaults, and carry the work through to a complete, verified result without interrupting the user. Ask only when a hard blocker prevents progress (such as missing credentials, permissions, or required input); report assumptions, changes, and anything unresolved when delivering.",
};

/** 四档共用约束；没有标题，按纯段落追加。 */
export const ASK_TENDENCY_SHARED_CONSTRAINTS =
  "Your asking tendency governs decisions, not investigation. When asking, use ask_user with 1-4 focused questions in one call, put your recommended option first with \"(Recommended)\" when you have one, and do not repeat the question in prose. A skipped answer is not approval or consent: continue without treating it as a yes and do not repeatedly ask the same question. Risky, destructive, cross-cutting, or externally visible actions still require explicit approval.";

/** 标准预设的风格段：customPrompt 仅替换倾向风格段，通用约束始终由核心追加；不添加标题。 */
export function buildAskTendencySection(tendency: AskTendency = "autonomous", customPrompt?: string): string {
  const style = customPrompt?.trim() ? customPrompt.trim() : ASK_TENDENCY_STYLE_PROMPTS[tendency];
  return `${style}\n\n${ASK_TENDENCY_SHARED_CONSTRAINTS}`;
}
