import { describe, expect, it } from "vitest";
import { configErrorMessage } from "../lib/config-error";

const t = (zh: string, en: string) => `${zh}|${en}`;

describe("会话配置错误本地化", () => {
  it("已知 400 错误映射为中英双语，未知错误原样返回", () => {
    expect(configErrorMessage(new Error("persistentReasoning cannot be combined with effort"), t))
      .toBe("持续思考（24h）不能与思考强度同时开启|Persistent reasoning (24h) cannot be combined with thinking effort");
    expect(configErrorMessage(new Error("persistentReasoning cannot be combined with reasoningMode pro"), t))
      .toContain("Pro");
    expect(configErrorMessage(new Error("Provider foo does not support serviceTier"), t))
      .toBe("服务商 foo 不支持服务层级|Provider foo does not support service tiers");
    expect(configErrorMessage(new Error("Model bar does not declare reasoningMode pro"), t))
      .toContain("模型 bar 未声明该推理模式能力");
    expect(configErrorMessage(new Error("something else"), t)).toBe("something else");
    expect(configErrorMessage(undefined, t)).toBe("模式切换失败|Mode change failed");
  });
});
