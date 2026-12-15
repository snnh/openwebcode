import path from "node:path";
import { describe, expect, it } from "vitest";
import { AgentRunner } from "../src/agent/agent-runner.js";
import { Compactor } from "../src/context/compactor.js";
import type { FastModelClient } from "../src/fast-model.js";
import { PricingCatalog } from "../src/cost/pricing-catalog.js";
import { EventBus } from "../src/events/event-bus.js";
import type { ModelProfile } from "../src/context/model-profile.js";
import { ProviderRegistry, type Provider } from "../src/providers/provider.js";
import { SessionStore } from "../src/sessions/session-store.js";
import { makeFakeCore } from "./helpers/fake-core.js";
import { tempRoot } from "./helpers/temp-roots.js";

const smallProfile: ModelProfile = {
  id: "tiny",
  provider: "test",
  contextWindow: 5_000,
  capabilities: { modalities: ["text"], imageOutput: false, thinking: [], effort: [], tools: false },
};

const noFastModel = { configured: false } as unknown as FastModelClient;
const tinyProfile: ModelProfile = { ...smallProfile, contextWindow: 1_000 };

describe("AgentRunner 自动压缩", () => {
  it("达到水位后压缩、退回维护 turn 并继续请求 Provider", async () => {
    const root = await tempRoot("owc-auto-compact-");
    const sessions = new SessionStore(path.join(root, "sessions"));
    await sessions.initialize();
    const session = await sessions.create({ cwd: root, provider: "test", model: "tiny" });
    await sessions.updateConfig(session.id, { provider: "test", model: "tiny", snapshotMode: "manual" });
    for (let index = 0; index < 20; index += 1) {
      await sessions.appendMessage(session.id, index % 2 === 0 ? "user" : "assistant", [
        { type: "text", text: `history ${index} ${"x".repeat(2_000)}` },
      ]);
    }
    const pricing = new PricingCatalog(path.join(root, "pricing.json"));
    await pricing.initialize();
    const events = new EventBus();
    const seen: string[] = [];
    events.on("event", (event) => seen.push(event.type));
    const calls: string[] = [];
    const provider: Provider = {
      name: "test",
      async *streamChat() {
        calls.push("chat");
        yield { type: "text_delta", text: "ok" };
        yield { type: "done", stopReason: "end_turn" };
      },
    };
    const providers = new ProviderRegistry();
    providers.register(provider);
    const compactor = new Compactor(sessions, noFastModel);
    const runner = new AgentRunner(
      sessions, providers, makeFakeCore(), events, pricing,
      undefined, "zh-CN", 50, () => smallProfile, undefined, undefined, undefined, compactor,
    );
    runner.setCompactionThreshold(() => 50);
    await runner.run(session.id, "当前任务");

    expect(calls).toEqual(["chat"]);
    expect(seen).toEqual(expect.arrayContaining(["context.watermark", "context.compacting", "context.compacted"]));
    const detail = await sessions.get(session.id);
    expect(detail?.messages.at(-1)?.role).toBe("assistant");
  }, 30_000);

  it("无可压区段时发出 skipped 并继续，不永久锁死 run", async () => {
    const root = await tempRoot("owc-auto-compact-skip-");
    const sessions = new SessionStore(path.join(root, "sessions"));
    await sessions.initialize();
    const session = await sessions.create({ cwd: root, provider: "test", model: "tiny" });
    await sessions.updateConfig(session.id, { provider: "test", model: "tiny", snapshotMode: "manual" });
    for (let index = 0; index < 3; index += 1) {
      await sessions.appendMessage(session.id, index % 2 === 0 ? "user" : "assistant", [
        { type: "text", text: `short ${index} ${"x".repeat(1_000)}` },
      ]);
    }
    const pricing = new PricingCatalog(path.join(root, "pricing.json"));
    await pricing.initialize();
    const events = new EventBus();
    const seen: string[] = [];
    events.on("event", (event) => seen.push(event.type));
    let calls = 0;
    const providers = new ProviderRegistry();
    providers.register({
      name: "test",
      async *streamChat() {
        calls += 1;
        yield { type: "text_delta", text: "ok" };
        yield { type: "done", stopReason: "end_turn" };
      },
    });
    const runner = new AgentRunner(
      sessions, providers, makeFakeCore(), events, pricing,
      undefined, "zh-CN", 50, () => tinyProfile, undefined, undefined, undefined,
      new Compactor(sessions, noFastModel),
    );
    runner.setCompactionThreshold(() => 50);
    await runner.run(session.id, "当前任务");

    expect(calls).toBe(1);
    expect(seen).toContain("context.compact_skipped");
  }, 30_000);
});
