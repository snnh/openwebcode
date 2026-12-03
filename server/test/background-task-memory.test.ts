import { describe, expect, it, vi } from "vitest";
import type { CoreClientLike, ExecResult } from "../src/core-client.js";
import { BackgroundTaskRegistry } from "../src/agent/background-tasks.js";

class FakeCore {
  private listeners: Array<(event: { type: string; payload?: Record<string, unknown> }) => void> = [];
  private resolveRun: ((value: ExecResult) => void) | undefined;
  stopped = false;

  on(_event: string, listener: (event: { type: string; payload?: Record<string, unknown> }) => void): void {
    this.listeners.push(listener);
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> { this.stopped = true; }
  run(): Promise<ExecResult> {
    return new Promise((resolve) => { this.resolveRun = resolve; });
  }
  output(bytes: number): void {
    const data = Buffer.alloc(bytes, 97).toString("base64");
    for (const listener of this.listeners) listener({ type: "exec.output", payload: { data, seq: 1 } });
  }
  finish(exitCode = 0): void {
    this.resolveRun?.({ exitCode } as ExecResult);
  }
}

function fixture(policy: { maxOutputBytes: number; finishedTtlMs: number; totalOutputBytes: number }) {
  const cores: FakeCore[] = [];
  const registry = new BackgroundTaskRegistry(
    () => {
      const core = new FakeCore();
      cores.push(core);
      return core as unknown as CoreClientLike;
    },
    async () => undefined,
    undefined,
    60 * 60_000,
  );
  registry.setMemoryPolicy(() => policy);
  return { registry, cores };
}

describe("后台任务内存策略", () => {
  it("输出环形缓冲按策略上限裁剪，并统计总字节", async () => {
    const { registry, cores } = fixture({ maxOutputBytes: 1024, finishedTtlMs: 60_000, totalOutputBytes: 10_000 });
    await registry.start({ sessionId: "s1", taskId: "t1", cmd: "yes", cwd: "/tmp" });
    cores[0]!.output(2048);
    const stats = registry.stats();
    expect(stats.tasks).toBe(1);
    expect(stats.outputBytes).toBeLessThanOrEqual(1024);
    expect(registry.get("t1")?.truncated).toBe(true);
    cores[0]!.finish();
    await vi.waitFor(() => expect(registry.stats().settled).toBe(1));
  });

  it("总输出预算超限时先驱逐最旧的已结束任务，不动运行中任务", async () => {
    const { registry, cores } = fixture({ maxOutputBytes: 1024, finishedTtlMs: 60_000, totalOutputBytes: 1500 });
    await registry.start({ sessionId: "s1", taskId: "t1", cmd: "one", cwd: "/tmp" });
    cores[0]!.output(1024);
    cores[0]!.finish();
    await vi.waitFor(() => expect(registry.stats().settled).toBe(1));

    await registry.start({ sessionId: "s1", taskId: "t2", cmd: "two", cwd: "/tmp" });
    cores[1]!.output(1024);
    expect(registry.get("t1")).toBeUndefined();
    expect(registry.get("t2")).toBeDefined();
    expect(registry.stats().outputBytes).toBeLessThanOrEqual(1024);
  });

  it("完成任务后从 core 观察者注销，输出 entry 保留到 TTL", async () => {
    const { registry, cores } = fixture({ maxOutputBytes: 1024, finishedTtlMs: 50, totalOutputBytes: 10_000 });
    const released: string[] = [];
    registry.setClientObserver({
      created: () => undefined,
      released: (client) => { released.push((client as unknown as FakeCore) === cores[0] ? "t1" : "other"); },
    });
    await registry.start({ sessionId: "s1", taskId: "t1", cmd: "one", cwd: "/tmp" });
    cores[0]!.finish();
    await vi.waitFor(() => expect(registry.stats().settled).toBe(1));
    expect(released).toEqual(["t1"]);
    await vi.waitFor(() => expect(registry.stats().tasks).toBe(0), { timeout: 500 });
  });
});
