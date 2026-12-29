import path from "node:path";
import { describe, expect, it } from "vitest";
import { AgentRunner } from "../src/agent/agent-runner.js";
import { SubagentChannel, AgentMessageError, type AgentMessage } from "../src/agent/subagent-channel.js";
import { PricingCatalog } from "../src/cost/pricing-catalog.js";
import { EventBus, type AppEvent } from "../src/events/event-bus.js";
import { ProviderRegistry, type ProviderEvent, type StreamChatRequest } from "../src/providers/provider.js";
import { SessionStore } from "../src/sessions/session-store.js";
import { makeAgentHarness } from "./helpers/agent-harness.js";
import { makeFakeCore } from "./helpers/fake-core.js";
import { makeStubProvider } from "./helpers/stub-provider.js";
import { tempRoot } from "./helpers/temp-roots.js";

type ToolResultBlock = { type: "tool_result"; toolCallId?: string; content?: string };
const toolResult = (request: StreamChatRequest, callId: string): ToolResultBlock | undefined =>
  request.messages.flatMap((message) => message.content).find(
    (block): block is ToolResultBlock => block.type === "tool_result" && block.toolCallId === callId,
  );
const textOf = (request: StreamChatRequest): string =>
  request.messages.flatMap((message) => message.content).map((block) => block.text ?? block.content ?? "").join("\n");
const toolNamesOf = (request: StreamChatRequest): string[] => request.tools.map((tool) => tool.name);

const waitFor = async (check: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met before timeout");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
};

describe("子代理并行与通信边界", () => {
  it("普通后台 subagent 与主循环并行运行，结束后通知唤醒主代理；普通子代理保持隔离", async () => {
    const root = await tempRoot("owc-subagent-collab-");
    const sessions = new SessionStore(path.join(root, "sessions"));
    await sessions.initialize();
    const session = await sessions.create({ cwd: root, provider: "main", model: "main-model" });
    const pricing = new PricingCatalog(path.join(root, "pricing.json"));
    await pricing.initialize();
    const events = new EventBus();
    const captured: AppEvent[] = [];
    events.on("event", (event: AppEvent) => captured.push(event));
    const mainCalls: StreamChatRequest[] = [];
    const subCalls: StreamChatRequest[] = [];
    let releaseSub!: () => void;
    const subGate = new Promise<void>((resolve) => { releaseSub = resolve; });
    const provider = makeStubProvider("main", async function* (request): AsyncIterable<ProviderEvent> {
      if (request.system.includes("exploration sub-agent")) {
        subCalls.push(request);
        await subGate;
        yield { type: "text_delta", text: "子代理结论-42" };
        yield { type: "done", stopReason: "end_turn" };
        return;
      }
      mainCalls.push(request);
      if (mainCalls.length === 1) {
        yield { type: "tool_call", id: "bg-1", name: "subagent", input: { prompt: "探索任务", background: true } };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      yield { type: "text_delta", text: "主代理继续工作" };
      yield { type: "done", stopReason: "end_turn" };
    });
    const providers = new ProviderRegistry();
    providers.register(provider);
    const runner = new AgentRunner(sessions, providers, makeFakeCore(), events, pricing);
    await runner.run(session.id, "开始");
    // 主代理已结束本轮，后台子代理仍在运行：并行成立
    expect(mainCalls).toHaveLength(2);
    expect(subCalls).toHaveLength(1);
    expect(runner.listSubagentRuns(session.id)[0]).toMatchObject({ status: "running", background: true });
    expect(toolNamesOf(subCalls[0]!)).not.toContain("send_agent_message");
    expect(toolNamesOf(mainCalls[0]!)).not.toContain("send_agent_message");
    const backgroundTool = (await sessions.get(session.id))?.messages.flatMap((message) => message.content)
      .find((block) => block.type === "tool_result" && block.toolCallId === "bg-1");
    expect(backgroundTool).toMatchObject({ subagentTasks: [{ index: 0, status: "running" }] });

    releaseSub();
    await waitFor(() => mainCalls.length >= 3);
    expect(mainCalls[2] ? textOf(mainCalls[2]) : "").toContain("子代理结论-42");
    expect(runner.listSubagentRuns(session.id)[0]).toMatchObject({ status: "done", background: true });
    expect(captured.filter((event) => event.type === "subagent.finished")).toHaveLength(1);
  }, 20_000);

  it("同消息多个普通 subagent 混在非子代理工具中也会并发执行", async () => {
    const root = await tempRoot("owc-subagent-mixed-");
    const sessions = new SessionStore(path.join(root, "sessions"));
    await sessions.initialize();
    const session = await sessions.create({ cwd: root, provider: "main", model: "main-model" });
    const pricing = new PricingCatalog(path.join(root, "pricing.json"));
    await pricing.initialize();
    const events = new EventBus();
    const providers = new ProviderRegistry();
    let subCount = 0;
    let mainTurns = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let bothEntered!: () => void;
    const entered = new Promise<void>((resolve) => { bothEntered = resolve; });
    providers.register(makeStubProvider("main", async function* (request): AsyncIterable<ProviderEvent> {
      if (request.system.includes("exploration sub-agent")) {
        subCount += 1;
        if (subCount === 2) bothEntered();
        await gate;
        yield { type: "text_delta", text: "done" };
        yield { type: "done", stopReason: "end_turn" };
        return;
      }
      mainTurns += 1;
      if (mainTurns === 1) {
        yield { type: "tool_call", id: "s1", name: "subagent", input: { prompt: "A" } };
        yield { type: "tool_call", id: "todo-1", name: "todo_write", input: { items: [{ content: "x", status: "in_progress" }] } };
        yield { type: "tool_call", id: "s2", name: "subagent", input: { prompt: "B" } };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      yield { type: "text_delta", text: "ok" };
      yield { type: "done", stopReason: "end_turn" };
    }));
    const runner = new AgentRunner(sessions, providers, makeFakeCore(), events, pricing);
    const run = runner.run(session.id, "go");
    await Promise.race([entered, new Promise((_, reject) => setTimeout(() => reject(new Error("subagents did not overlap")), 2_000))]);
    expect(subCount).toBe(2);
    release();
    await run;
  }, 20_000);

  it("用户向运行中子代理发送要求：202 入队、下一轮注入并落转录；结束后返回 409", async () => {
    let releaseSub!: () => void;
    const subGate = new Promise<void>((resolve) => { releaseSub = resolve; });
    let subCalls = 0;
    let mainCalls = 0;
    const provider = makeStubProvider("main", async function* (request): AsyncIterable<ProviderEvent> {
      if (request.system.includes("exploration sub-agent")) {
        subCalls += 1;
        if (subCalls === 1) {
          await subGate;
          yield { type: "tool_call", id: "sub-glob", name: "glob", input: { pattern: "*" } };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "子代理完成" };
        yield { type: "done", stopReason: "end_turn" };
        return;
      }
      mainCalls += 1;
      if (mainCalls === 1) {
        yield { type: "tool_call", id: "bg-1", name: "subagent", input: { prompt: "探索任务", background: true } };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      yield { type: "text_delta", text: "已启动" };
      yield { type: "done", stopReason: "end_turn" };
    });
    const harness = await makeAgentHarness({ provider, tempPrefix: "owc-subagent-user-msg-" });
    try {
      await harness.agent.run(harness.session.id, "开始");
      const tool = (await harness.sessions.get(harness.session.id))?.messages
        .flatMap((message) => message.content)
        .find((block) => block.type === "tool_result" && block.toolCallId === "bg-1");
      const taskId = tool?.type === "tool_result" ? (JSON.parse(tool.content) as { taskId: string }).taskId : "";
      expect(taskId).toBeTruthy();
      const empty = await harness.app.inject({
        method: "POST", url: `/api/sessions/${harness.session.id}/subagents/${taskId}/messages`, payload: { message: "  " },
      });
      expect(empty.statusCode).toBe(400);
      const sent = await harness.app.inject({
        method: "POST", url: `/api/sessions/${harness.session.id}/subagents/${taskId}/messages`, payload: { message: "请只检查 README" },
      });
      expect(sent.statusCode).toBe(202);
      expect(sent.json()).toMatchObject({ ok: true, taskId });

      releaseSub();
      await waitFor(() => subCalls >= 2);
      let transcript: { messages?: Array<{ role: string; content: Array<{ text?: string }> }> } | undefined;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const response = await harness.app.inject({ method: "GET", url: `/api/sessions/${harness.session.id}/subagents/${taskId}` });
        if (response.statusCode === 200) {
          transcript = response.json() as typeof transcript;
          const text = (transcript?.messages ?? []).flatMap((message) => message.content.map((block) => block.text ?? "")).join("\n");
          if (text.includes("请只检查 README")) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(transcript?.messages?.some((message) => message.role === "user" && message.content.some((block) => block.text?.includes("[message from user] 请只检查 README")))).toBe(true);
      await waitFor(() => harness.agent.listSubagentRuns(harness.session.id)[0]?.status === "done");
      const after = await harness.app.inject({
        method: "POST", url: `/api/sessions/${harness.session.id}/subagents/${taskId}/messages`, payload: { message: "结束后再发" },
      });
      expect(after.statusCode).toBe(409);
    } finally {
      await harness.app.close();
    }
  }, 20_000);

  it("后台 Swarm 与主代理并行运行，主代理可在运行中给 Swarm 成员发消息，完成后唤醒主代理", async () => {
    const root = await tempRoot("owc-swarm-bg-");
    const sessions = new SessionStore(path.join(root, "sessions"));
    await sessions.initialize();
    const session = await sessions.create({ cwd: root, provider: "main", model: "main-model" });
    await sessions.updateConfig(session.id, { provider: "main", model: "main-model", swarmEnabled: true });
    const pricing = new PricingCatalog(path.join(root, "pricing.json"));
    await pricing.initialize();
    const events = new EventBus();
    const mainCalls: StreamChatRequest[] = [];
    const subCalls: StreamChatRequest[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let mainSent = false;
    const provider = makeStubProvider("main", async function* (request): AsyncIterable<ProviderEvent> {
      if (request.system.includes("exploration sub-agent")) {
        subCalls.push(request);
        if (subCalls.filter((entry) => entry.system.includes("exploration sub-agent")).length <= 2) {
          await gate;
          yield { type: "tool_call", id: `glob-${subCalls.length}`, name: "glob", input: { pattern: "*" } };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "Swarm 成员结论" };
        yield { type: "done", stopReason: "end_turn" };
        return;
      }
      mainCalls.push(request);
      if (mainCalls.length === 1) {
        yield { type: "tool_call", id: "swarm-bg-1", name: "spawn_swarm", input: { prompt_template: "审查 {{item}}", items: ["a.ts", "b.ts"], background: true } };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      const result = toolResult(request, "swarm-bg-1");
      const started = result?.content ? JSON.parse(result.content) as { swarmId: string; taskIds: string[] } : { swarmId: "", taskIds: [] };
      if (!mainSent) {
        mainSent = true;
        yield { type: "tool_call", id: "msg-swarm", name: "send_agent_message", input: { to: started.taskIds[0], message: "指导成员1" } };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      // call 3 = main after send; call 4 = completion wake-up
      yield { type: "text_delta", text: mainCalls.length === 3 ? "主代理继续" : "收到 Swarm 完成通知" };
      yield { type: "done", stopReason: "end_turn" };
    });
    const providers = new ProviderRegistry();
    providers.register(provider);
    const runner = new AgentRunner(sessions, providers, makeFakeCore(), events, pricing);
    await runner.run(session.id, "启动后台 Swarm");
    expect(mainCalls).toHaveLength(3);
    expect(toolNamesOf(mainCalls[0]!)).toContain("send_agent_message");
    // 后台 Swarm 仍在运行（成员被 gate 挡住），主代理已返回
    expect(subCalls.length).toBeGreaterThanOrEqual(2);
    const started = toolResult(mainCalls[1]!, "swarm-bg-1");
    const taskIds = started?.content ? (JSON.parse(started.content) as { taskIds: string[] }).taskIds : [];
    expect(taskIds).toHaveLength(2);
    release();
    await waitFor(() => mainCalls.length >= 4);
    expect(mainCalls[3] ? textOf(mainCalls[3]) : "").toContain("Swarm 成员结论");
    expect(subCalls.slice(2).some((request) => textOf(request).includes("[message from main] 指导成员1"))).toBe(true);
  }, 20_000);

  it("消息通道仅允许 Swarm 成员与主代理互通；普通子代理被拒", async () => {
    const deliveries: AgentMessage[] = [];
    const events = new EventBus();
    const channel = new SubagentChannel({ events, deliverToMain: async (_sessionId, message) => { deliveries.push(message); } });
    channel.register("s1", "ordinary");
    channel.register("s1", "member-a", { swarmId: "sw1" });
    channel.register("s1", "member-b", { swarmId: "sw1" });
    channel.register("s1", "other-a", { swarmId: "sw2" });
    await expect(channel.send("s1", { from: "main", to: "ordinary", text: "hi" })).rejects.toBeInstanceOf(AgentMessageError);
    await expect(channel.send("s1", { from: "ordinary", to: "main", text: "hi" })).rejects.toBeInstanceOf(AgentMessageError);
    await expect(channel.send("s1", { from: "member-a", to: "other-a", text: "hi" })).rejects.toBeInstanceOf(AgentMessageError);
    await channel.send("s1", { from: "main", to: "member-a", text: "from main" });
    expect(channel.drain("s1", "member-a")[0]).toMatchObject({ from: "main", text: "from main" });
    await channel.send("s1", { from: "member-a", to: "main", text: "to main" });
    expect(deliveries[0]).toMatchObject({ from: "member-a", to: "main", text: "to main" });
    await channel.send("s1", { from: "user", to: "ordinary", text: "user requirement", source: "user" });
    expect(channel.drain("s1", "ordinary")[0]).toMatchObject({ from: "user", text: "user requirement" });
  });
});
