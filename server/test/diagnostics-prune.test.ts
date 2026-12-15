import path from "node:path";
import { readdir } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { DiagnosticsService } from "../src/diagnostics/service.js";
import type { CoreClientLike, JobStatus } from "../src/core-client.js";
import { EventBus } from "../src/events/event-bus.js";
import { SessionStore } from "../src/sessions/session-store.js";
import { makeFakeCore } from "./helpers/fake-core.js";
import { tempRoot } from "./helpers/temp-roots.js";

describe("DiagnosticsService 记录清理", () => {
  it("每会话只保留最近 20 份诊断记录（latest.json 单独保留），连续运行有界", async () => {
    const root = await tempRoot("owc-diagnostics-prune-");
    const sessions = new SessionStore(path.join(root, "sessions"));
    await sessions.initialize();
    const session = await sessions.create({ cwd: root, provider: "test", model: "test-model" });
    const doneStatus = (jobId: string): JobStatus => ({ jobId, state: "completed", exitCode: 0, durationMs: 1, truncated: false });
    const core = makeFakeCore({
      async startJob(request) { return doneStatus(request.jobId); },
      async jobStatus(request) { return doneStatus(request.jobId); },
      async jobOutput(request) {
        if (request.limit !== undefined && (request.limit < 1 || request.limit > 128)) throw new Error("job.output limit must be an integer from 1 to 128");
        return { chunks: [], nextSeq: request.afterSeq, truncated: false };
      },
      async cancelJob(request) { return { jobId: request.jobId, accepted: true as const }; },
    }) as CoreClientLike;
    const service = new DiagnosticsService(core, sessions, new EventBus(), () => 5_000);
    for (let index = 0; index < 23; index += 1) {
      await service.run(session.id, root, { command: "echo ok" });
    }
    const files = await readdir(path.join(sessions.contextRoot(session.id), "diagnostics"));
    expect(files.filter((name) => name === "latest.json")).toHaveLength(1);
    expect(files.filter((name) => name !== "latest.json")).toHaveLength(20);
  }, 20_000);

  it("超长输出按桥接上限保留尾部并标记 outputTruncated（不随页数线性累积）", async () => {
    const root = await tempRoot("owc-diagnostics-cap-");
    const sessions = new SessionStore(path.join(root, "sessions"));
    await sessions.initialize();
    const session = await sessions.create({ cwd: root, provider: "test", model: "test-model" });
    const doneStatus = (jobId: string): JobStatus => ({ jobId, state: "completed", exitCode: 1, durationMs: 1, truncated: false });
    let firstOutput = true;
    const core = makeFakeCore({
      async startJob(request) { return doneStatus(request.jobId); },
      async jobStatus(request) { return doneStatus(request.jobId); },
      async jobOutput(request) {
        if (request.limit !== undefined && (request.limit < 1 || request.limit > 128)) throw new Error("job.output limit must be an integer from 1 to 128");
        if (!firstOutput) return { chunks: [], nextSeq: request.afterSeq, truncated: false };
        firstOutput = false;
        const data = Buffer.from("x".repeat(16_000), "utf8").toString("base64");
        return {
          chunks: Array.from({ length: 128 }, (_, index) => ({ seq: index + 1, stream: "stdout" as const, data })),
          nextSeq: 128,
          truncated: false,
        };
      },
      async cancelJob(request) { return { jobId: request.jobId, accepted: true as const }; },
    }) as CoreClientLike;
    const service = new DiagnosticsService(core, sessions, new EventBus(), () => 5_000);
    const result = await service.run(session.id, root, { command: "echo ok" });
    expect(result.record.outputTruncated).toBe(true);
    expect(result.feedback).toContain("bridge buffer limit");
  }, 20_000);
});
