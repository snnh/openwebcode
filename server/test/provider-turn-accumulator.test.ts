import { describe, expect, it } from "vitest";
import type { Provider, ProviderEvent, StreamChatRequest } from "../src/providers/provider.js";
import { ProviderError } from "../src/providers/provider-error.js";
import { streamProviderTurn } from "../src/providers/retry.js";
import { ProviderTurnAccumulator } from "../src/providers/turn-accumulator.js";

const request = (signal: AbortSignal): StreamChatRequest => ({
  model: "test-model",
  system: "",
  messages: [],
  tools: [],
  signal,
});

const done: ProviderEvent = { type: "done", stopReason: "tool_use" };

describe("ProviderTurnAccumulator", () => {
  it("事件到达即折叠：文本/思考/工具/服务端搜索/usage 顺序与去重", () => {
    const accumulator = new ProviderTurnAccumulator({
      providerName: "test-provider",
      dedupeLabel: "test",
      webSearchProvider: true,
    });
    const signature = JSON.stringify({ id: "reasoning-1" });
    accumulator.push({ type: "text_delta", text: "he" });
    accumulator.push({ type: "text_delta", text: "llo" });
    accumulator.push({ type: "thinking_delta", text: "thin" });
    accumulator.push({ type: "thinking_end", text: "thinking", signature });
    accumulator.push({ type: "tool_call", id: "c1", name: "read_file", input: { path: "a" } });
    accumulator.push({ type: "tool_call", id: "c1", name: "read_file", input: { path: "duplicate" } });
    accumulator.push({ type: "tool_call", id: "c2", name: "grep", input: { pattern: "x" }, itemId: "fc_2", providerId: "p2" });
    accumulator.push({ type: "web_search_call", item: { id: "ws1", status: "completed" } });
    accumulator.push({ type: "usage", inputTokens: 10, outputTokens: 4, cacheRead: 2, cacheWrite: 0 });
    accumulator.push(done);

    expect(accumulator.content).toEqual([
      { type: "text", text: "hello" },
      { type: "thinking", text: "thinking", signature, provider: "test-provider" },
      { type: "tool_call", id: "c1", name: "read_file", input: { path: "a" } },
      { type: "tool_call", id: "c2", name: "grep", input: { pattern: "x" }, itemId: "fc_2", providerId: "p2" },
      { type: "web_search_call", signature: JSON.stringify({ id: "ws1", status: "completed" }), id: "ws1", status: "completed", provider: "test-provider" },
    ]);
    expect(accumulator.toolCalls.map((call) => call.id)).toEqual(["c1", "c2"]);
    expect(accumulator.usages).toEqual([{ type: "usage", inputTokens: 10, outputTokens: 4, cacheRead: 2, cacheWrite: 0 }]);
    expect([accumulator.text, accumulator.thinking, accumulator.stopReason]).toEqual(["hello", "thin", "tool_use"]);
  });

  it("text_end 用权威文本替换 delta 块并保留签名；deferToolCalls 保持 chat 历史顺序", () => {
    const accumulator = new ProviderTurnAccumulator({
      providerName: "p",
      dedupeLabel: "test",
      deferToolCalls: true,
    });
    accumulator.push({ type: "text_delta", text: "partial" });
    accumulator.push({ type: "text_end", text: "authoritative", signature: "sig" });
    accumulator.push({ type: "tool_call", id: "c1", name: "bash", input: {} });

    expect(accumulator.content).toEqual([{ type: "text", text: "authoritative", textSignature: "sig" }]);
    expect(accumulator.toolCalls).toHaveLength(1);
    expect(accumulator.text).toBe("partial");
  });

  it("reset 清空所有累计状态（重试/模型 fallback 复用同一实例）", () => {
    const accumulator = new ProviderTurnAccumulator({ providerName: "p", dedupeLabel: "test" });
    accumulator.push({ type: "text_delta", text: "bad" });
    accumulator.push({ type: "tool_call", id: "c1", name: "bash", input: {} });
    accumulator.push({ type: "usage", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0 });
    accumulator.push(done);
    accumulator.reset();

    expect([accumulator.content.length, accumulator.toolCalls.length, accumulator.usages.length]).toEqual([0, 0, 0]);
    expect([accumulator.text, accumulator.thinking, accumulator.stopReason]).toEqual(["", "", undefined]);
    // reset 后同一 tool_call id 可重新入账。
    accumulator.push({ type: "tool_call", id: "c1", name: "bash", input: {} });
    expect(accumulator.toolCalls).toHaveLength(1);
  });

  it("streamProviderTurn 重试时由 onRetry reset，只保留最终 attempt 的折叠结果", async () => {
    let attempts = 0;
    const provider: Provider = {
      name: "flaky",
      async *streamChat(): AsyncIterable<ProviderEvent> {
        attempts += 1;
        if (attempts === 1) {
          yield { type: "text_delta", text: "bad" };
          throw new ProviderError("overloaded", "boom", true);
        }
        yield { type: "text_delta", text: "ok" };
        yield { type: "done", stopReason: "end_turn" };
      },
    };
    const accumulator = new ProviderTurnAccumulator({ providerName: provider.name, dedupeLabel: "test" });
    const turn = await streamProviderTurn(provider, request(new AbortController().signal), {
      maxAttempts: 2,
      baseDelayMs: 1,
      onRetry: () => accumulator.reset(),
      onEvent: (event) => accumulator.push(event),
    });

    expect(turn.attemptId).toMatch(/[0-9a-f-]{36}/);
    expect(attempts).toBe(2);
    expect(accumulator.text).toBe("ok");
    expect(accumulator.stopReason).toBe("end_turn");
    expect(accumulator.content).toEqual([{ type: "text", text: "ok" }]);
  });
});
