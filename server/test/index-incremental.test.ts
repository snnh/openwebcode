import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CoreClientLike, IndexExtractSymbol } from "../src/core-client.js";
import { EventBus } from "../src/events/event-bus.js";
import { IndexManager } from "../src/index/index-manager.js";
import { tempRoot } from "./helpers/temp-roots.js";

/** 索引编排的假 core：文件表/符号表内存模拟，job 输出一次性回吐 JSONL。 */
class FakeCore {
  scanCalls = 0;
  statCalls = 0;
  files = new Map<string, { size: number; modifiedMs: number }>();
  symbols = new Map<string, IndexExtractSymbol[]>();
  watchEvents: Array<{ path: string; kind: string }> = [];
  overflow = false;
  private readonly jobs = new Map<string, string>();
  async startIndexScan({ jobId }: { jobId: string }): Promise<void> {
    this.scanCalls += 1;
    const lines = [...this.files].map(([p, f]) => JSON.stringify({ path: p, size: f.size, modifiedMs: f.modifiedMs }));
    this.jobs.set(jobId, [...lines, JSON.stringify({ summary: { entries: this.files.size, truncated: false, reason: null } })].join("\n") + "\n");
  }

  async startIndexExtract({ jobId, files }: { jobId: string; files: string[] }): Promise<void> {
    const lines = files.map((p) => JSON.stringify({ path: p, symbols: this.symbols.get(p) ?? [] }));
    this.jobs.set(jobId, [...lines, JSON.stringify({ summary: { files: files.length, symbols: 0, truncated: false, reason: null } })].join("\n") + "\n");
  }

  async jobStatus(): Promise<unknown> { return { state: "completed" }; }
  async cancelJob(): Promise<unknown> { return { cancelled: true }; }
  async watchFiles(): Promise<unknown> { return { watchId: 1 }; }

  async jobOutput({ jobId, afterSeq }: { jobId: string; afterSeq: number }): Promise<unknown> {
    const data = this.jobs.get(jobId);
    if (!data || afterSeq > 0) return { chunks: [], nextSeq: afterSeq, truncated: false };
    return { chunks: [{ seq: 1, stream: "stdout", data: Buffer.from(data, "utf8").toString("base64") }], nextSeq: 2, truncated: false };
  }

  /** overflow 是一次性信号（core 上报后自清）：持续上报会让去抖永久滑动；events 按 core limit 分批取出。 */
  async pollWatch({ limit = 128 }: { limit?: number } = {}): Promise<unknown> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 128) throw new Error("fs.watch.poll limit must be an integer from 1 to 128");
    const overflow = this.overflow;
    this.overflow = false;
    const events = this.watchEvents.slice(0, limit);
    this.watchEvents = this.watchEvents.slice(events.length);
    return { events, overflow };
  }

  async cancelWatch(): Promise<unknown> { return { ok: true }; }

  async statFiles({ paths }: { paths: string[] }): Promise<unknown> {
    this.statCalls += 1;
    const bytes = paths.reduce((sum, p) => sum + Buffer.byteLength(p, "utf8"), 0);
    if (paths.length < 1 || paths.length > 128 || bytes > 256 * 1024) throw new Error("fs.statMany paths exceed core budget");
    return { entries: paths.filter((p) => this.files.has(p)).map((p) => ({ path: p, type: "file", ...this.files.get(p)! })) };
  }
}

const symbol = (name: string): IndexExtractSymbol => ({ name, kind: "function", startLine: 1, endLine: 1, signature: `function ${name}()` });

/** 工作区夹具：seed 的每个文件都已落盘并带符号；watch 相关计时压到毫秒级。 */
async function fixture(seed: Array<[string, IndexExtractSymbol[]]>) {
  const root = await tempRoot("owc-index-inc-");
  const core = new FakeCore();
  for (const [file, symbols] of seed) { core.files.set(file, { size: 10, modifiedMs: 1000 }); core.symbols.set(file, symbols); }
  return { cwd: path.join(root, "ws"), core, manager: new IndexManager(core as unknown as CoreClientLike, path.join(root, "index"), new EventBus(), { pollMs: 1, watchPollMs: 10, refreshDebounceMs: 20 }) };
}

describe("IndexManager watch 定向增量刷新（P7）", () => {
  it("watch 事件只定向刷新涉及路径，不再全盘重扫；删除同步移除", async () => {
    const { cwd, core, manager } = await fixture([["a.ts", [symbol("alpha")]], ["b.ts", [symbol("beta")]]]);
    try {
      await manager.rebuild("s1", cwd);
      // rebuild 后 watch 激活：全量扫描只发生一次
      await vi.waitFor(async () => expect((await manager.status("s1", cwd)).status).toBe("fresh"), { timeout: 3_000 });
      expect(core.scanCalls).toBe(1);

      // b.ts 修改：定向刷新（只 stat/extract 该路径），不触发第二次全量 scan
      core.files.set("b.ts", { size: 99, modifiedMs: 2000 });
      core.symbols.set("b.ts", [symbol("betaV2")]);
      core.watchEvents.push({ path: "b.ts", kind: "changed" });
      await vi.waitFor(async () => expect((await manager.searchSymbols(cwd, "betaV2")).some((hit) => hit.path === "b.ts")).toBe(true), { timeout: 3_000 });
      expect(core.scanCalls).toBe(1);

      // a.ts 删除：索引同步移除（以终态为准：fresh 且 files=1，refreshPaths 落盘有 await 窗口）
      core.files.delete("a.ts");
      core.watchEvents.push({ path: "a.ts", kind: "deleted" });
      await vi.waitFor(async () => expect(await manager.status("s1", cwd)).toMatchObject({ status: "fresh", files: 1 }), { timeout: 3_000 });
      expect(core.scanCalls).toBe(1);
      expect(await manager.searchSymbols(cwd, "alpha")).toHaveLength(0);
    } finally { manager.stop(); }
  }, 20_000);

  it("watch 批量事件超过 128 条时分批 stat（遵守 core 上限）并全部更新", async () => {
    const seed: Array<[string, IndexExtractSymbol[]]> = Array.from({ length: 140 }, (_, index) => [`f${index}.ts`, [symbol(`old${index}`)]]);
    const { cwd, core, manager } = await fixture(seed);
    try {
      await manager.rebuild("s1", cwd);
      // 等重建真正落定再改文件/推 watch 事件，避免把重建期修改误当实时 watch 刷新。
      await vi.waitFor(async () => expect((await manager.status("s1", cwd)).status).toBe("fresh"), { timeout: 3_000 });
      expect(core.scanCalls).toBe(1);
      for (let index = 0; index < 140; index += 1) {
        core.files.set(`f${index}.ts`, { size: 20, modifiedMs: 2000 });
        core.symbols.set(`f${index}.ts`, [symbol(`new${index}`)]);
        core.watchEvents.push({ path: `f${index}.ts`, kind: "changed" });
      }
      await vi.waitFor(async () => {
        expect((await manager.searchSymbols(cwd, "new139")).some((hit) => hit.name === "new139" && hit.path === "f139.ts")).toBe(true);
        expect((await manager.searchSymbols(cwd, "new0")).some((hit) => hit.name === "new0" && hit.path === "f0.ts")).toBe(true);
      }, { timeout: 5_000 });
      expect(core.scanCalls).toBe(1);
      expect(core.statCalls).toBeGreaterThanOrEqual(2);
    } finally { manager.stop(); }
  }, 20_000);

  it("watch 溢出降级为全量重建", async () => {
    const { cwd, core, manager } = await fixture([["a.ts", []]]);
    try {
      await manager.rebuild("s1", cwd);
      await vi.waitFor(() => expect(core.scanCalls).toBe(1), { timeout: 3_000 });
      core.overflow = true;
      await vi.waitFor(() => expect(core.scanCalls).toBe(2), { timeout: 3_000 });
    } finally { manager.stop(); }
  }, 20_000);
});
