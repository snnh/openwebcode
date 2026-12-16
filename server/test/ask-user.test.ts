import { describe, expect, it } from "vitest";
import type { InteractionRequest } from "../src/agent/interaction-coordinator.js";
import { ASK_USER_PROMPT_SECTION, ASK_USER_TOOL } from "../src/agent/tool-schemas.js";
import { makeAgentHarness, toolResultOf } from "./helpers/agent-harness.js";
import { makeStubProvider } from "./helpers/stub-provider.js";
import { waitForEvent } from "./helpers/wait-event.js";

async function runAskUser(input: Record<string, unknown>, answer?: unknown | ((item: InteractionRequest) => unknown)) {
  let call = 0;
  const systems: string[] = [];
  const provider = makeStubProvider("ask-user-stub", async function* (request) {
    call += 1;
    if (call === 1) {
      systems.push(request.system);
      yield { type: "tool_call", id: "call-ask", name: "ask_user", input };
      yield { type: "usage", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0 };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    yield { type: "text_delta", text: "done" };
    yield { type: "usage", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0 };
    yield { type: "done", stopReason: "end_turn" };
  });
  const harness = await makeAgentHarness({ provider });
  try {
    const requested = waitForEvent(harness.events, "interaction.requested", { sessionId: harness.session.id });
    const running = harness.agent.run(harness.session.id, "ask me");
    const event = await requested;
    const interaction = event.payload as InteractionRequest;
    if (answer !== undefined) {
      const value = typeof answer === "function" ? answer(interaction) : answer;
      await harness.agent.respondInteraction(harness.session.id, interaction.id, value);
    }
    await running;
    const detail = await harness.sessions.get(harness.session.id);
    const block = toolResultOf(detail, "call-ask");
    return {
      systems,
      interaction,
      block,
      result: block?.type === "tool_result" && !block.isError ? JSON.parse(block.content) as unknown : undefined,
    };
  } finally {
    await harness.app.close();
  }
}

describe("ask_user 工具与交互协议", () => {
  it("单题生成稳定 id；结果包含结构化 selected/answer；动态提示段注入提问规范", async () => {
    const { systems, interaction, result } = await runAskUser(
      {
        questions: [{
          question: "选择执行顺序？",
          header: "执行顺序",
          type: "single_select",
          options: [
            { label: "先易后难 (Recommended)", description: "风险更低" },
            { label: "先难后易", description: "更快暴露阻塞" },
          ],
        }],
      },
      "opt-0",
    );
    expect(interaction).toMatchObject({
      kind: "single_select",
      title: "执行顺序",
      prompt: "选择执行顺序？",
      allowOther: true,
      options: [
        { id: "opt-0", label: "先易后难 (Recommended)", description: "风险更低" },
        { id: "opt-1", label: "先难后易", description: "更快暴露阻塞" },
      ],
    });
    expect(interaction.questions).toBeUndefined();
    expect(result).toEqual([{
      id: "q1",
      question: "选择执行顺序？",
      type: "single_select",
      answer: ["先易后难 (Recommended)"],
      selected: ["先易后难 (Recommended)"],
    }]);
    expect(systems[0]).toContain("## Asking the user");
    expect(systems[0]).toContain("(Recommended)");
    expect(ASK_USER_TOOL.description).toContain("skipped");
    expect(ASK_USER_PROMPT_SECTION).toContain("skipped");
  });

  it("批量问题一次交互落盘并一次提交；未提供 id 自动生成；结果保留 id 与自定义回答", async () => {
    const { interaction, result } = await runAskUser(
      {
        questions: [
          {
            id: "order",
            header: "执行顺序",
            question: "先做哪项？",
            type: "single_select",
            options: [{ label: "补测试" }, { label: "改文档" }],
          },
          {
            question: "补充说明？",
            type: "text",
          },
        ],
      },
      { answers: { order: "opt-0", q2: "优先补测试" } },
    );
    expect(interaction.title).toBe("2 questions");
    expect(interaction.questions).toHaveLength(2);
    expect(interaction.questions?.[0]).toMatchObject({
      id: "order",
      header: "执行顺序",
      question: "先做哪项？",
      kind: "single_select",
      allowOther: true,
    });
    expect(interaction.questions?.[1]).toMatchObject({ id: "q2", question: "补充说明？", kind: "text" });
    expect(result).toEqual([
      {
        id: "order",
        question: "先做哪项？",
        type: "single_select",
        answer: ["补测试"],
        selected: ["补测试"],
      },
      { id: "q2", question: "补充说明？", type: "text", answer: "优先补测试" },
    ]);
  });

  it("跳过作为显式 skipped 返回，不视为确认或授权；支持「其他」自定义回答", async () => {
    const skipped = await runAskUser(
      { questions: [{ id: "confirm-skip", question: "继续执行？", type: "confirm" }] },
      { skipped: true },
    );
    expect(skipped.result).toEqual([{ id: "confirm-skip", question: "继续执行？", type: "confirm", skipped: true }]);

    const custom = await runAskUser(
      {
        questions: [{
          id: "mode",
          question: "发布方式？",
          type: "multi_select",
          options: [{ label: "灰度" }, { label: "全量" }],
        }],
      },
      ["opt-0", "other:小流量试验"],
    );
    expect(custom.result).toEqual([{
      id: "mode",
      question: "发布方式？",
      type: "multi_select",
      answer: ["灰度", "小流量试验"],
      selected: ["灰度", "小流量试验"],
      custom: "小流量试验",
    }]);
  });

  it("校验问题 id 唯一、问题与选项长度，非法输入以工具错误返回且不产生交互", async () => {
    const runInvalid = async (input: Record<string, unknown>) => {
      let call = 0;
      const provider = makeStubProvider("ask-user-invalid", async function* () {
        call += 1;
        if (call === 1) {
          yield { type: "tool_call", id: "call-invalid", name: "ask_user", input };
          yield { type: "usage", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0 };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "recovered" };
        yield { type: "usage", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0 };
        yield { type: "done", stopReason: "end_turn" };
      });
      const harness = await makeAgentHarness({ provider });
      try {
        await harness.agent.run(harness.session.id, "invalid ask");
        const detail = await harness.sessions.get(harness.session.id);
        const block = toolResultOf(detail, "call-invalid");
        return {
          isError: block?.type === "tool_result" ? block.isError : false,
          content: block?.type === "tool_result" ? block.content : "",
          interactions: await harness.agent.listInteractions(harness.session.id),
        };
      } finally {
        await harness.app.close();
      }
    };
    const duplicate = await runInvalid({
      questions: [
        { id: "dup", question: "一", type: "text" },
        { id: "dup", question: "二", type: "text" },
      ],
    });
    expect(duplicate.isError).toBe(true);
    expect(duplicate.content).toContain("duplicate question id");
    expect(duplicate.interactions).toEqual([]);

    const tooLong = await runInvalid({
      questions: [{ id: "q", question: "x".repeat(2001), type: "text" }],
    });
    expect(tooLong.isError).toBe(true);
    expect(tooLong.content).toContain("exceeds 2000 characters");
    expect(tooLong.interactions).toEqual([]);
  });
});
