import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentRunner } from "../src/agent/agent-runner.js";
import { buildServer } from "../src/app.js";
import type { CoreClient } from "../src/core-client.js";
import { PricingCatalog } from "../src/cost/pricing-catalog.js";
import { EventBus } from "../src/events/event-bus.js";
import type { ProviderEvent, StreamChatRequest } from "../src/providers/provider.js";
import { ProviderRegistry } from "../src/providers/provider.js";
import { SessionStore } from "../src/sessions/session-store.js";
import { ChatAssistantStore } from "../src/chat/chat-assistant-store.js";
import { ChatConfigService } from "../src/chat/chat-config.js";
import { ChatPythonEnv } from "../src/chat/chat-python-env.js";
import { ChatRunner } from "../src/chat/chat-runner.js";
import { ChatSessionStore } from "../src/chat/chat-session-store.js";
import { tempRoot } from "./helpers/temp-roots.js";

const IMAGE = { mediaType: "image/png", data: "aGVsbG8=" };

async function storeAt(): Promise<ChatSessionStore> {
  const store = new ChatSessionStore(await tempRoot("owc-chat-store-"));
  await store.initialize();
  return store;
}

/** 捕获 provider 实际收到的消息，回复一段固定文本。 */
function captureProvider(captured: StreamChatRequest[], onStream?: () => void): ProviderRegistry {
  const providers = new ProviderRegistry();
  providers.register({
    name: "stub",
    async *streamChat(request: StreamChatRequest): AsyncIterable<ProviderEvent> {
      captured.push(request);
      onStream?.();
      yield { type: "text_delta", text: "ok" };
      yield { type: "usage", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0 };
      yield { type: "done", stopReason: "end_turn" };
    },
  });
  return providers;
}

async function runnerFor(root: string, providers: ProviderRegistry): Promise<ChatRunner> {
  return new ChatRunner(
    new ChatSessionStore(root),
    providers,
    new ChatPythonEnv(path.join(root, "python"), []),
    undefined,
    undefined,
    new ChatConfigService(path.join(root, "chat.json")),
    undefined,
    new ChatAssistantStore(path.join(root, "chat-assistants.json")),
    () => 4,
  );
}

describe("chat 会话存储：活动分支投影与分页", () => {
  it("只投影当前分支；分页按 before 向前取且 hasMore 正确，跨分支/未知游标返回空页", async () => {
    const store = await storeAt();
    const session = await store.create({ provider: "stub", model: "stub" });
    const question = await store.appendMessage(session.id, "user", [{ type: "text", text: "问题" }]);
    const firstAnswer = await store.appendMessage(session.id, "assistant", [{ type: "text", text: "旧回答" }]);
    // 重新生成：回到 user 之后长出新分支，旧 assistant 保留在 JSONL
    await store.checkout(session.id, question.id);
    const newAnswer = await store.appendMessage(session.id, "assistant", [{ type: "text", text: "新回答" }]);
    for (let index = 0; index < 6; index += 1) {
      await store.appendMessage(session.id, "user", [{ type: "text", text: `追问 ${index}` }]);
      await store.appendMessage(session.id, "assistant", [{ type: "text", text: `回复 ${index}` }]);
    }

    const active = await store.getActiveMessages(session.id);
    expect(active.map((message) => message.id)).not.toContain(firstAnswer.id);
    expect(active.map((message) => message.id)).toContain(newAnswer.id);
    expect(active.at(-2)?.content).toEqual([{ type: "text", text: "追问 5" }]);

    const activeMessagesSpy = vi.spyOn(store, "getActiveMessages");
    const tail = await store.getActiveMessagesPage(session.id, 4);
    expect(tail.messages).toEqual(active.slice(-4));
    expect(tail.hasMore).toBe(true);
    const older = await store.getActiveMessagesPage(session.id, 4, tail.messages[0]!.id);
    expect(older.messages).toEqual(active.slice(-8, -4));
    // 分支会话分页沿 parentId 读活动链，不再整表投影旧分支。
    expect(activeMessagesSpy).not.toHaveBeenCalled();
    const firstPage = await store.getActiveMessagesPage(session.id, 50);
    expect([firstPage.messages, firstPage.hasMore]).toEqual([active, false]);
    expect(await store.getActiveMessagesPage(session.id, 4, firstAnswer.id)).toEqual({ messages: [], hasMore: false });
  });

  it("未分支的新会话分页直接走线性尾部；checkout 后标记 branched 并回退活动路径", async () => {
    const store = await storeAt();
    const session = await store.create({ provider: "stub", model: "stub" });
    for (let index = 0; index < 5; index += 1) {
      await store.appendMessage(session.id, "user", [{ type: "text", text: `消息 ${index}` }]);
    }
    const tail = await store.getActiveMessagesPage(session.id, 2);
    expect(tail.messages.map((message) => message.content[0]?.type === "text" ? message.content[0].text : "")).toEqual(["消息 3", "消息 4"]);
    expect(tail.hasMore).toBe(true);
    const before = await store.getActiveMessagesPage(session.id, 2, tail.messages[0]!.id);
    expect(before.messages).toHaveLength(2);
    expect((await store.get(session.id))?.branched).toBe(false);

    await store.checkout(session.id, tail.messages[0]!.id);
    expect((await store.get(session.id))?.branched).toBe(true);
  });
});

describe("chat 会话整表缓存记账", () => {
  it("重复 touch 同一缓存不会把累计字节减成负数", async () => {
    const store = await storeAt();
    const session = await store.create({ provider: "stub", model: "stub" });
    await store.appendMessage(session.id, "user", [{ type: "text", text: "问题" }]);
    await store.getMessages(session.id);
    const internals = store as unknown as {
      messagesCache: Map<string, { weight: number; lastAccess: number }>;
      touchMessagesCache(id: string, entry: { weight: number; lastAccess: number }): void;
    };
    const entry = internals.messagesCache.get(session.id)!;
    const weight = entry.weight;
    expect(store.messagesCacheStats()).toEqual({ entries: 1, bytes: weight });

    internals.touchMessagesCache(session.id, entry);
    expect(store.messagesCacheStats()).toEqual({ entries: 1, bytes: weight });
  });
});

describe("Chat 详情接口消息读取边界", () => {
  it("缺省详情只返回 meta，显式 includeMessages=1 才读取全量消息", async () => {
    const root = await tempRoot("owc-chat-detail-");
    const sessions = new SessionStore(path.join(root, "sessions"));
    await sessions.initialize();
    const chatSessions = new ChatSessionStore(root);
    await chatSessions.initialize();
    const pricing = new PricingCatalog(path.join(root, "pricing.json"));
    await pricing.initialize();
    const app = await buildServer({
      core: {} as CoreClient,
      sessions,
      agent: { isRunning: () => false } as AgentRunner,
      events: new EventBus(),
      providers: new ProviderRegistry(),
      pricing,
      chatSessions,
    });
    try {
      const session = await chatSessions.create({ provider: "stub", model: "stub" });
      await chatSessions.appendMessage(session.id, "user", [{ type: "text", text: "hello" }]);
      const metaOnly = await app.inject({ method: "GET", url: `/api/chat/sessions/${session.id}` });
      expect(metaOnly.statusCode).toBe(200);
      expect(metaOnly.json()).toMatchObject({ id: session.id });
      expect(metaOnly.json()).not.toHaveProperty("messages");
      const withMessages = await app.inject({ method: "GET", url: `/api/chat/sessions/${session.id}?includeMessages=1` });
      expect(withMessages.statusCode).toBe(200);
      expect(withMessages.json()).toMatchObject({ id: session.id, messages: [{ role: "user" }] });
    } finally {
      await app.close();
    }
  });
});

describe("Chat 运行总时长兜底", () => {
  it("超过配置的运行超时后中止 runner signal，并保留 202 语义", async () => {
    const root = await tempRoot("owc-chat-timeout-");
    const sessions = new SessionStore(path.join(root, "sessions"));
    await sessions.initialize();
    const chatSessions = new ChatSessionStore(root);
    await chatSessions.initialize();
    const pricing = new PricingCatalog(path.join(root, "pricing.json"));
    await pricing.initialize();
    let aborted = false;
    const runChatMessage = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      aborted = true;
      return { assistantContent: [], stopReason: "stopped" };
    });
    const chatRunner = {
      isRunning: () => false,
      runChatMessage,
      stopChatMessage: () => undefined,
    } as unknown as ChatRunner;
    const app = await buildServer({
      core: {} as CoreClient,
      sessions,
      agent: { isRunning: () => false } as AgentRunner,
      events: new EventBus(),
      providers: new ProviderRegistry(),
      pricing,
      chatSessions,
      chatRunner,
      chatRunTimeoutMs: () => 20,
    });
    try {
      const session = await chatSessions.create({ provider: "stub", model: "stub" });
      const response = await app.inject({
        method: "POST",
        url: `/api/chat/sessions/${session.id}/messages`,
        payload: { text: "hello" },
      });
      expect(response.statusCode).toBe(202);
      await vi.waitFor(() => expect(aborted).toBe(true), { timeout: 1_000 });
      expect(runChatMessage).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});

describe("chat runner 上下文与运行起点", () => {
  it("纯图片消息只把已落盘 user 消息送一次；started 在首个 await 之前同步触发", async () => {
    const root = await tempRoot("owc-chat-runner-");
    const sessions = new ChatSessionStore(root);
    await sessions.initialize();
    const captured: StreamChatRequest[] = [];
    const runner = await runnerFor(root, captureProvider(captured));
    const session = await sessions.create({ provider: "stub", model: "stub" });
    // 纯图片消息：HTTP 层已落盘 text+image（text 为空），runner 不得再补一份
    await sessions.appendMessage(session.id, "user", [
      { type: "text", text: "" },
      { type: "image", ...IMAGE },
    ]);

    let streamed = false;
    let startedSynchronously = false;
    const meta = (await sessions.get(session.id))!;
    const startedAt = Date.now();
    const pending = runner.runChatMessage({
      sessionId: session.id,
      userMessage: "",
      images: [IMAGE],
      meta,
      signal: new AbortController().signal,
      onStarted: () => {
        // 同步回调：调用返回前就已触发，且流式尚未开始
        expect(Date.now() - startedAt).toBeLessThan(50);
        expect(streamed).toBe(false);
        startedSynchronously = true;
      },
      onDelta: () => { streamed = true; },
    });
    expect(startedSynchronously).toBe(true);
    await pending;

    const userMessages = captured.at(-1)!.messages.filter((message) => message.role === "user");
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]!.content.filter((block) => block.type === "image")).toHaveLength(1);
    expect(streamed).toBe(true);
  });

  it("预检组装阶段抛错也会清理 activeRuns，下一次发送可重新登记", async () => {
    const root = await tempRoot("owc-chat-runner-prelude-");
    const sessions = new ChatSessionStore(root);
    await sessions.initialize();
    const runner = new ChatRunner(
      sessions,
      captureProvider([]),
      new ChatPythonEnv(path.join(root, "python"), []),
      undefined,
      undefined,
      new ChatConfigService(path.join(root, "chat.json")),
      undefined,
      new ChatAssistantStore(path.join(root, "chat-assistants.json")),
      () => 4,
    );
    const session = await sessions.create({ provider: "stub", model: "stub" });
    const meta = (await sessions.get(session.id))!;
    const request = {
      sessionId: session.id,
      meta,
      signal: new AbortController().signal,
      onDelta: () => undefined,
    };
    vi.spyOn(sessions, "getMessages").mockRejectedValueOnce(new Error("prelude boom"));
    await expect(runner.runChatMessage(request)).rejects.toThrow("prelude boom");
    // 修复前 activeRuns 会残留，第二次发送直接以 already running 失败
    const result = await runner.runChatMessage(request);
    expect(result.stopReason).toBe("end_turn");
  });
});
