import { describe, expect, it } from "vitest";
import type { CoreClientLike } from "../src/core-client.js";
import { CoreProcessRegistry } from "../src/core-process-registry.js";

function fakeCore(rssBytes: number): CoreClientLike {
  return { stats: async () => ({ rssBytes }) } as unknown as CoreClientLike;
}

describe("core 进程内存登记", () => {
  it("汇总共享/WSB/后台 core，并在注销后移除", async () => {
    const registry = new CoreProcessRegistry();
    const shared = fakeCore(100);
    const background = fakeCore(40);
    const wsb = fakeCore(60);
    registry.register(shared, "shared");
    const unregister = registry.register(background, "background", "s1");
    registry.setDynamicProvider(() => [{ kind: "wsb", sessionId: "s2", client: wsb }]);

    await registry.sample();
    const snapshot = registry.snapshot();
    expect(snapshot.totalRssBytes).toBe(200);
    expect(snapshot.entries.map((entry) => entry.kind).sort()).toEqual(["background", "shared", "wsb"]);

    unregister();
    registry.setDynamicProvider(() => []);
    await registry.sample();
    expect(registry.snapshot().totalRssBytes).toBe(100);
  });

  it("缺 stats 的旧 core 按不可用处理；移除动态来源时清掉 WSB 条目", async () => {
    const registry = new CoreProcessRegistry();
    const legacy = {} as CoreClientLike;
    const wsb = fakeCore(7);
    registry.register(legacy, "shared");
    registry.setDynamicProvider(() => [{ kind: "wsb", sessionId: "s2", client: wsb }]);
    await registry.sample();
    expect(registry.snapshot().totalRssBytes).toBe(7);
    registry.setDynamicProvider(undefined);
    expect(registry.snapshot().entries.map((entry) => entry.kind)).toEqual(["shared"]);
  });

  it("采样失败的 core 保留条目但 RSS 计 0，不阻断其它进程", async () => {
    const registry = new CoreProcessRegistry();
    const broken = { stats: async () => { throw new Error("not ready"); } } as unknown as CoreClientLike;
    const ok = fakeCore(12);
    registry.register(broken, "background");
    registry.register(ok, "shared");
    await registry.sample();
    const snapshot = registry.snapshot();
    expect(snapshot.entries.find((entry) => entry.kind === "background")?.rssBytes).toBeNull();
    expect(snapshot.totalRssBytes).toBe(12);
  });
});
