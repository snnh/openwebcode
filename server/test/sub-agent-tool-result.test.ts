import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runSubAgent } from "../src/agent/sub-agent.js";
import { mergeSubagentTranscript, subagentTranscriptPaths } from "../src/agent/subagent-transcript.js";
import type { Provider } from "../src/providers/provider.js";
import { makeFakeCore } from "./helpers/fake-core.js";
import { tempRoot } from "./helpers/temp-roots.js";

describe("子代理工具循环", () => {
  it("stopReason 非 tool_use 但已产生 tool_call 时仍执行并落盘 tool_result", async () => {
    const root = await tempRoot("owc-subagent-compat-");
    let turn = 0;
    const provider: Provider = {
      name: "compat",
      async *streamChat() {
        turn += 1;
        if (turn === 1) {
          // 兼容 provider 的已知形态：给出 tool_call 却报 end_turn
          yield { type: "tool_call", id: "sub-1", name: "read_file", input: { path: "a.ts" } };
          yield { type: "done", stopReason: "end_turn" };
          return;
        }
        yield { type: "text_delta", text: "结论：a.ts 已读过" };
        yield { type: "done", stopReason: "end_turn" };
      },
    };

    const result = await runSubAgent({
      provider,
      model: "test-model",
      prompt: "读一下 a.ts 并给结论",
      toolNames: ["read_file"],
      agentKind: "explore",
      core: makeFakeCore({
        async readFile() { return { content: "file body", totalLines: 1, encoding: "utf-8" as const, truncated: false }; },
      }),
      sessionId: "session-1",
      cwd: root,
      contextRoot: root,
      signal: new AbortController().signal,
      taskId: "task-compat",
    });

    expect(result).toMatchObject({ turns: 2, toolsUsed: ["read_file"] });
    expect(result.conclusion).toContain("a.ts 已读过");

    const transcript = JSON.parse(await readFile(path.join(root, "subagents", "task-compat.json"), "utf8")) as {
      messages: Array<{ role: string; content: Array<{ type: string; toolCallId?: string; isError?: boolean; content?: string }> }>;
    };
    const toolResults = transcript.messages
      .filter((message) => message.role === "tool")
      .flatMap((message) => message.content)
      .filter((block) => block.type === "tool_result");
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]).toMatchObject({ toolCallId: "sub-1", isError: false });
    expect(toolResults[0]!.content).toContain("file body");
  });

  it("同一响应内重复 tool_call id：只执行一次、只落盘一份结果", async () => {
    const root = await tempRoot("owc-subagent-dup-call-");
    let turn = 0;
    let reads = 0;
    const provider: Provider = {
      name: "dup",
      async *streamChat() {
        turn += 1;
        if (turn === 1) {
          yield { type: "tool_call", id: "sub-dup", name: "read_file", input: { path: "a.ts" } };
          yield { type: "tool_call", id: "sub-dup", name: "read_file", input: { path: "b.ts" } };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "结论：已读过" };
        yield { type: "done", stopReason: "end_turn" };
      },
    };

    const result = await runSubAgent({
      provider,
      model: "test-model",
      prompt: "读一下 a.ts 并给结论",
      toolNames: ["read_file"],
      agentKind: "explore",
      core: makeFakeCore({
        async readFile() { reads += 1; return { content: "file body", totalLines: 1, encoding: "utf-8" as const, truncated: false }; },
      }),
      sessionId: "session-dup",
      cwd: root,
      contextRoot: root,
      signal: new AbortController().signal,
      taskId: "task-dup",
    });

    expect(reads).toBe(1);
    expect(result.conclusion).toContain("已读过");
    const transcript = JSON.parse(await readFile(path.join(root, "subagents", "task-dup.json"), "utf8")) as {
      messages: Array<{ role: string; content: Array<{ type: string; id?: string; toolCallId?: string }> }>;
    };
    const blocks = transcript.messages.flatMap((message) => message.content);
    expect(blocks.filter((block) => block.type === "tool_call")).toEqual([{ type: "tool_call", id: "sub-dup", name: "read_file", input: { path: "a.ts" } }]);
    expect(blocks.filter((block) => block.type === "tool_result")).toEqual([expect.objectContaining({ toolCallId: "sub-dup" })]);
  });

  it("运行中按轮次刷新转录（status=running），结束后落终态", async () => {
    const root = await tempRoot("owc-subagent-live-transcript-");
    let turn = 0;
    const snapshots: Array<{ status?: string; messages: Array<{ role: string; content: Array<{ type: string; name?: string }> }> }> = [];
    const provider: Provider = {
      name: "live",
      async *streamChat() {
        turn += 1;
        if (turn === 1) {
          yield { type: "tool_call", id: "sub-live", name: "read_file", input: { path: "a.ts" } };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "结论：已读取" };
        yield { type: "done", stopReason: "end_turn" };
      },
    };
    await runSubAgent({
      provider,
      model: "test-model",
      prompt: "读一下 a.ts",
      toolNames: ["read_file"],
      agentKind: "explore",
      core: makeFakeCore({
        async readFile() { return { content: "file body", totalLines: 1, encoding: "utf-8" as const, truncated: false }; },
      }),
      sessionId: "session-live",
      cwd: root,
      contextRoot: root,
      signal: new AbortController().signal,
      taskId: "task-live",
      onProgress: () => {
        // 运行期转录 = 基快照 + 增量 journal；测试同步读取并合并验证实时可见性
        const { snapshotPath, journalPath } = subagentTranscriptPaths(root, "task-live");
        const snapshotRaw = readFileSync(snapshotPath, "utf8");
        const journalRaw = existsSync(journalPath) ? readFileSync(journalPath, "utf8") : undefined;
        snapshots.push(mergeSubagentTranscript(snapshotRaw, journalRaw) as typeof snapshots[number]);
      },
    });
    const running = snapshots.find((snapshot) => snapshot.status === "running");
    expect(running).toBeDefined();
    expect(running!.messages.some((message) => message.role === "assistant" && message.content.some((block) => block.type === "tool_call" && block.name === "read_file"))).toBe(true);
    const final = JSON.parse(await readFile(path.join(root, "subagents", "task-live.json"), "utf8")) as { status: string; turns: number; toolsUsed: string[]; messages: Array<{ role: string; content: Array<{ type: string; name?: string }> }> };
    expect(final).toMatchObject({ status: "done", turns: 2, toolsUsed: ["read_file"] });
    expect(final.messages.some((message) => message.role === "tool" && message.content.some((block) => block.type === "tool_result"))).toBe(true);
  });

  it("终态后清理旧转录，每个会话只保留最近 50 份", async () => {
    const root = await tempRoot("owc-subagent-prune-");
    const directory = path.join(root, "subagents");
    await mkdir(directory, { recursive: true });
    for (let index = 0; index < 51; index += 1) {
      const file = path.join(directory, `old-${index}.json`);
      await writeFile(file, "{}\n", "utf8");
      await utimes(file, new Date(0), new Date(0));
    }
    const provider: Provider = {
      name: "prune",
      async *streamChat() {
        yield { type: "text_delta", text: "完成" };
        yield { type: "done", stopReason: "end_turn" };
      },
    };
    await runSubAgent({
      provider,
      model: "test-model",
      prompt: "清理旧转录",
      toolNames: [],
      agentKind: "explore",
      core: makeFakeCore(),
      sessionId: "session-prune",
      cwd: root,
      contextRoot: root,
      signal: new AbortController().signal,
      taskId: "task-prune",
    });
    const files = await readdir(directory);
    expect(files).toHaveLength(50);
    expect(files).toContain("task-prune.json");
  });
});

describe("子代理转录清理保护运行中任务", () => {
  it("运行中的旧快照不会被同批完成的子代理 prune 删除", async () => {
    const root = await tempRoot("owc-subagent-prune-active-");
    const directory = path.join(root, "subagents");
    await mkdir(directory, { recursive: true });
    for (let index = 0; index < 50; index += 1) {
      const file = path.join(directory, `old-${index}.json`);
      await writeFile(file, "{}\n", "utf8");
      await utimes(file, new Date(0), new Date(0));
    }
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const blockingProvider: Provider = {
      name: "blocking",
      async *streamChat() {
        entered.resolve();
        await release.promise;
        yield { type: "text_delta", text: "完成" };
        yield { type: "done", stopReason: "end_turn" };
      },
    };
    const running = runSubAgent({
      provider: blockingProvider,
      model: "test-model",
      prompt: "长跑任务",
      toolNames: [],
      agentKind: "explore",
      core: makeFakeCore(),
      sessionId: "session-prune-active",
      cwd: root,
      contextRoot: root,
      signal: new AbortController().signal,
      taskId: "task-running-active",
    });
    await entered.promise;
    // 模拟长跑：snapshot mtime 被压到最旧（running 阶段只追加 journal，不刷新 snapshot）
    const runningSnapshot = path.join(directory, "task-running-active.json");
    await utimes(runningSnapshot, new Date(0), new Date(0));
    const finisher: Provider = {
      name: "finisher",
      async *streamChat() {
        yield { type: "text_delta", text: "完成" };
        yield { type: "done", stopReason: "end_turn" };
      },
    };
    await runSubAgent({
      provider: finisher,
      model: "test-model",
      prompt: "短任务",
      toolNames: [],
      agentKind: "explore",
      core: makeFakeCore(),
      sessionId: "session-prune-active",
      cwd: root,
      contextRoot: root,
      signal: new AbortController().signal,
      taskId: "task-finisher",
    });
    await expect(stat(runningSnapshot)).resolves.toBeDefined();
    release.resolve();
    await running;
  });
});
