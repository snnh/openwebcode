import { readdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RunStore, type AgentRunSnapshot } from "../src/agent/run-store.js";
import { tempRoot } from "./helpers/temp-roots.js";

function snapshot(id: string, overrides: Partial<AgentRunSnapshot> = {}): AgentRunSnapshot {
  return {
    id,
    sessionId: "s1",
    triggerMessageId: "m1",
    state: "completed",
    turnIndex: 0,
    startedAt: "2026-08-01T00:00:00.000Z",
    since: "2026-08-01T00:00:01.000Z",
    settledAt: "2026-08-01T00:00:01.000Z",
    ...overrides,
  };
}

describe("RunStore 保留策略", () => {
  it("瞬时状态只写 latest.json，终态才落 run 文件；prune 保留最近 N 份且不删 latest", async () => {
    const root = await tempRoot("owc-run-store-");
    const store = new RunStore(root);
    await store.write(snapshot("live", { state: "streaming", settledAt: undefined }));
    expect(await readdir(path.join(root, "runs"))).toEqual(["latest.json"]);

    for (let index = 0; index < 25; index += 1) await store.write(snapshot(`run-${index}`));
    await store.prune(5);
    const names = await readdir(path.join(root, "runs"));
    expect(names).toContain("latest.json");
    expect(names.filter((name) => name !== "latest.json")).toHaveLength(5);
    // 最新写入的 run 必须保留，旧文件被清理
    expect(names).toContain("run-24.json");
    expect(names).not.toContain("run-0.json");
  });
});
