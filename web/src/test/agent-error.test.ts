import { describe, expect, it } from "vitest";
import { agentErrorGuidance, agentErrorToastText } from "../lib/agent-error";

const t = (zh: string, _en: string): string => zh;

describe("agent error guidance", () => {
  it("额度耗尽指向模型设置且不提供重试", () => {
    const guidance = agentErrorGuidance({ kind: "quota", retryable: false }, t);
    expect(guidance).toMatchObject({ settingsTab: "models", retryable: false });
    expect(guidance.hint).toContain("额度");
    expect(agentErrorToastText({ kind: "quota" }, t)).toContain("额度");
  });
});
