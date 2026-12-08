import { describe, expect, it } from "vitest";
import { shortModelName } from "../lib/model-name";
import { formatRelativeTime } from "../lib/format";

describe("shortModelName", () => {
  it("去掉 provider 路径前缀、日期后缀与 claude- 厂商前缀", () => {
    expect(shortModelName("anthropic/claude-sonnet-4-5-20250929")).toBe("sonnet-4-5");
    expect(shortModelName("claude-opus-4-1-20250805")).toBe("opus-4-1");
    expect(shortModelName("claude-haiku-4-5")).toBe("haiku-4-5");
    // 其余厂商前缀保留
    expect(shortModelName("gpt-5.1-codex")).toBe("gpt-5.1-codex");
    expect(shortModelName("openai/gpt-5.1")).toBe("gpt-5.1");
    expect(shortModelName("")).toBe("");
    expect(shortModelName(undefined)).toBe("");
  });
  it("仍超长时中间省略，保留首尾", () => {
    expect(shortModelName("some-very-long-model-name-20250101", 12)).toBe("some-v…-name");
    expect(shortModelName("abcdefghij", 10)).toBe("abcdefghij");
  });
});

describe("formatRelativeTime", () => {
  const now = Date.parse("2026-08-10T12:00:00.000Z");
  const at = (ms: number) => formatRelativeTime(now - ms, "zh-CN", now);
  it("刚刚 / 分钟 / 小时 / 昨天 / 天 / 日期（中文）", () => {
    expect(at(10_000)).toBe("刚刚");
    expect(at(5 * 60_000)).toBe("5 分钟前");
    expect(at(3 * 3_600_000)).toBe("3 小时前");
    expect(at(30 * 3_600_000)).toBe("昨天");
    expect(at(3 * 86_400_000)).toBe("3 天前");
    expect(at(30 * 86_400_000)).toBe("2026/07/11");
  });
  it("英文", () => {
    expect(formatRelativeTime(now - 10_000, "en-US", now)).toBe("just now");
    expect(formatRelativeTime(now - 5 * 60_000, "en-US", now)).toBe("5 min ago");
    expect(formatRelativeTime(now - 3 * 3_600_000, "en-US", now)).toBe("3 h ago");
    expect(formatRelativeTime(now - 30 * 3_600_000, "en-US", now)).toBe("yesterday");
    expect(formatRelativeTime(now - 3 * 86_400_000, "en-US", now)).toBe("3 days ago");
  });
  it("非法时间回落占位符", () => {
    expect(formatRelativeTime("not-a-date", "zh-CN", now)).toBe("-");
  });
});
