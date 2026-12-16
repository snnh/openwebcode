import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AgentRunner } from "../src/agent/agent-runner.js";
import {
  ASK_TENDENCY_SHARED_CONSTRAINTS,
  ASK_TENDENCY_STYLE_PROMPTS,
  buildAskTendencySection,
} from "../src/agent/prompts/ask-tendency.js";
import { PricingCatalog } from "../src/cost/pricing-catalog.js";
import { EventBus } from "../src/events/event-bus.js";
import { ExtensionManager } from "../src/extensions/extension-manager.js";
import { BUILTIN_PRESETS, saveUserPreset } from "../src/extensions/agent-presets/index.js";
import { makeFakeCore } from "./helpers/fake-core.js";
import { makeAgentHarness } from "./helpers/agent-harness.js";
import { makeStubProvider } from "./helpers/stub-provider.js";
import { ProviderRegistry } from "../src/providers/provider.js";
import { SessionStore } from "../src/sessions/session-store.js";
import { TimelineService } from "../src/timeline/service.js";
import { tempRoot } from "./helpers/temp-roots.js";

describe("四档询问倾向提示词", () => {
  it("四种倾向各有风格段；默认 autonomous；无标题追加通用约束", () => {
    expect(Object.keys(ASK_TENDENCY_STYLE_PROMPTS).sort()).toEqual(["autonomous", "frequent", "user-first", "wishful"]);
    expect(ASK_TENDENCY_STYLE_PROMPTS.frequent).toContain("whenever a question can be asked");
    expect(ASK_TENDENCY_STYLE_PROMPTS["user-first"]).toContain("overly defensive");
    expect(ASK_TENDENCY_STYLE_PROMPTS.autonomous).toContain("materially changes the work");
    expect(ASK_TENDENCY_STYLE_PROMPTS.wishful).toContain("hard blocker");
    const section = buildAskTendencySection("autonomous");
    expect(section).toContain(ASK_TENDENCY_STYLE_PROMPTS.autonomous);
    expect(section).toContain(ASK_TENDENCY_SHARED_CONSTRAINTS);
    expect(section).not.toContain("## Asking the user");
    expect(section).not.toContain("Ask the user whenever a question can be asked");
  });

  it("自定义倾向提示词只替换风格段，通用约束仍由核心追加", () => {
    const section = buildAskTendencySection("frequent", "CUSTOM STYLE PARAGRAPH");
    expect(section.startsWith("CUSTOM STYLE PARAGRAPH\n\n")).toBe(true);
    expect(section).toContain(ASK_TENDENCY_SHARED_CONSTRAINTS);
    expect(section).not.toContain(ASK_TENDENCY_STYLE_PROMPTS.frequent);
    expect(section).not.toContain("## Asking the user");
  });
});

describe("标准预设提示词组装", () => {
  it("标准风格注入倾向段、Timeline 等能力段且不被空 productSections 清空；不添加 Asking 标题", async () => {
    const root = await tempRoot("owc-standard-prompt-");
    await mkdir(path.join(root, "extensions"), { recursive: true });
    const standard = BUILTIN_PRESETS.find((preset) => preset.id === "standard")!;
    await saveUserPreset(root, {
      ...standard,
      id: "standard-custom",
      name: "Standard custom",
      askTendency: "wishful",
      askTendencyPrompt: "CUSTOM WISHFUL STYLE",
    });
    await writeFile(path.join(root, "extensions", "extensions.json"), JSON.stringify({
      version: 1,
      extensions: { "agent-presets": { enabled: true, config: { preset: "standard-custom" } } },
    }));
    const extensions = new ExtensionManager(root);
    await extensions.initialize();
    const sessions = new SessionStore(path.join(root, "sessions"));
    await sessions.initialize();
    const pricing = new PricingCatalog(path.join(root, "pricing.json"));
    await pricing.initialize();
    const systems: string[] = [];
    const provider = makeStubProvider("standard-prompt-stub", async function* (request) {
      systems.push(request.system);
      yield { type: "text_delta", text: "ok" };
      yield { type: "usage", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0 };
      yield { type: "done", stopReason: "end_turn" };
    });
    const providers = new ProviderRegistry();
    providers.register(provider);
    const session = await sessions.create({ cwd: root, provider: provider.name, model: "m" });
    const agent = new AgentRunner(
      sessions, providers, makeFakeCore(), new EventBus(), pricing,
      undefined, "zh-CN", 50, undefined, undefined, undefined, undefined, undefined,
      root, undefined, undefined, undefined, undefined, undefined, undefined, extensions,
    );
    const timeline = new TimelineService(sessions, undefined, () => ({}), () => true);
    agent.setTimelineService(timeline);
    try {
      await agent.run(session.id, "hello");
      const system = systems[0] ?? "";
      expect(system).toContain("You are an AI agent powered by OpenWebCode.");
      expect(system).toContain("The repository and the conversation are the source of truth.");
      expect(system).toContain("Prefer direct, simple solutions; prefer existing functions and patterns over new machinery.");
      expect(system).toContain("do not duplicate a running background job's work");
      expect(system).toContain("CUSTOM WISHFUL STYLE");
      expect(system).toContain(ASK_TENDENCY_SHARED_CONSTRAINTS);
      expect(system).not.toContain("## Asking the user");
      expect(system).not.toContain("Treat the user's request as a desired outcome.");
      expect(system).toContain("## Timeline");
      expect(system).toContain("difficulty, uncertainty, or remaining work is not blocked");
      expect(system).toContain("## Safety boundary");
    } finally {
      await agent.shutdown?.();
      await extensions.close();
    }
  });
});


describe("Plan 模式提示词", () => {
  it("注入计划模式提醒：对话同意不算批准、决策完整计划、exit_plan_mode 作为唯一且最后工具调用", async () => {
    const seen: string[] = [];
    const provider = makeStubProvider("plan-reminder-stub", async function* (request) {
      seen.push(request.messages.flatMap((message) => message.content).filter((block): block is { type: "text"; text: string } => block.type === "text").map((block) => block.text).join("\n"));
      yield { type: "text_delta", text: "plan" };
      yield { type: "usage", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0 };
      yield { type: "done", stopReason: "end_turn" };
    });
    const harness = await makeAgentHarness({ provider, agentMode: "plan" });
    try {
      await harness.agent.run(harness.session.id, "make a plan");
      const text = seen[0] ?? "";
      expect(text).toContain("conversational agreement");
      expect(text).toContain("decision-complete");
      expect(text).toContain("only and final tool call");
      expect(text).toContain("ask_user only for user-owned choices");
    } finally {
      await harness.app.close();
    }
  });
});
