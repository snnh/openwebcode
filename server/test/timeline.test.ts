import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SessionStore } from "../src/sessions/session-store.js";
import { ExtensionManager } from "../src/extensions/extension-manager.js";
import { TimelineService } from "../src/timeline/service.js";
import { measureTree, treeMeasure } from "../src/timeline/progress.js";
import { makeAgentHarness } from "./helpers/agent-harness.js";
import { makeStubProvider } from "./helpers/stub-provider.js";
import { applyTaskPatches, parseTaskPatches } from "../src/timeline/tasks.js";
import type { TimelineTask } from "../src/timeline/types.js";
import { tempRoot } from "./helpers/temp-roots.js";

const now = "2026-01-01T00:00:00.000Z";

function task(id: string, overrides: Partial<TimelineTask> = {}): TimelineTask {
  return {
    id,
    parent: null,
    title: id,
    description: "",
    status: "pending",
    done: [0, 1],
    weight: 1,
    note: "",
    details: "",
    priority: null,
    history: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function sessionStore(): Promise<{ store: SessionStore; sessionId: string; root: string }> {
  const root = await tempRoot("owc-timeline-");
  const store = new SessionStore(`${root}/sessions`);
  await store.initialize();
  const session = await store.create({ cwd: root, provider: "p", model: "m" });
  return { store, sessionId: session.id, root };
}

describe("Timeline 进度", () => {
  it("按同级最大权重归一化；组状态由子任务推导；未完成封顶 0.9999", () => {
    const tasks = [
      task("done-3", { status: "done", done: [1, 1], weight: 3 }),
      task("pending-1", { weight: 1 }),
    ];
    expect(treeMeasure(tasks).progress).toBeCloseTo(0.75);
    expect(treeMeasure(tasks).status).toBe("pending");

    const group = [
      task("group", { done: [0, 1], weight: 1 }),
      task("leaf-a", { parent: "group", status: "done", done: [1, 1], weight: 1 }),
      task("leaf-b", { parent: "group", status: "active", done: [1, 2], weight: 1 }),
    ];
    const measure = measureTree(group);
    expect(measure.get("group")?.progress).toBeCloseTo(0.75);
    expect(measure.get("group")?.status).toBe("active");

    const capped = [task("almost", { status: "active", done: [9, 10] })];
    expect(treeMeasure(capped).progress).toBeCloseTo(0.9);
    expect(treeMeasure([task("all", { status: "done", done: [1, 1] })]).progress).toBe(1);
  });
});

describe("Timeline 任务 patch", () => {
  it("新任务/组进度/更新历史与原子校验", () => {
    const created = applyTaskPatches([], parseTaskPatches([
      { id: "group", title: "Group" },
      { id: "leaf", parent: "group", title: "Leaf", weight: 3 },
    ], 50), now, 50);
    expect(created.tasks).toHaveLength(2);
    expect(created.tasks.find((item) => item.id === "group")?.status).toBe("pending");

    const updated = applyTaskPatches(created.tasks, parseTaskPatches([
      { id: "leaf", done: [1, 2], status: "active", note: "half done" },
    ], 50), "2026-01-01T00:01:00.000Z", 50);
    const leaf = updated.tasks.find((item) => item.id === "leaf")!;
    const group = updated.tasks.find((item) => item.id === "group")!;
    expect(leaf.done).toEqual([1, 2]);
    expect(leaf.history.at(-1)?.note).toBe("half done");
    expect(group.status).toBe("active");
    expect(group.done).toEqual([0, 1]);

    expect(() => applyTaskPatches(created.tasks, parseTaskPatches([
      { id: "leaf", done: [2, 2] },
    ], 50), now, 50)).toThrow(/needs a note/);
    expect(() => applyTaskPatches(created.tasks, parseTaskPatches([
      { id: "group", status: "done", note: "finish group" },
    ], 50), now, 50)).toThrow(/Group .* derives/);
    expect(() => applyTaskPatches(created.tasks, parseTaskPatches([
      { id: "leaf", parent: "leaf", note: "self" },
    ], 50), now, 50)).toThrow(/own parent|cycle/);
  });
});

describe("TimelineService 持久化", () => {
  it("建树/写任务/重启后恢复/删除树", async () => {
    const { store, sessionId } = await sessionStore();
    const service = new TimelineService(store, undefined, () => ({ maxTasks: 50, maxTrees: 5 }), () => true);
    const treeId = await service.createTree(sessionId, "Fix cache", "desc");
    await service.updateTree(sessionId, treeId, "Fix cache v2", "updated desc");
    const receipt = await service.patchTasks(sessionId, treeId, [
      { id: "step", title: "Implement", status: "active", done: [0, 1], note: "start" },
    ]);
    expect(receipt.tree).toBe(treeId);
    expect(receipt.after).toBe(0);

    const reloaded = new TimelineService(store, undefined, () => ({}), () => true);
    const view = await reloaded.getView(sessionId);
    expect(view.trees).toHaveLength(1);
    expect(view.trees[0]).toMatchObject({ title: "Fix cache v2", description: "updated desc" });
    expect(view.trees[0]?.tasks[0]).toMatchObject({ id: "step", status: "active", title: "Implement" });

    const added = await service.addTask(sessionId, treeId, "Manual task", null, "P1", 2);
    expect(added).toMatchObject({ treeId });
    expect(added.taskId).toMatch(/^task-/);
    await service.updateTask(sessionId, treeId, added.taskId, { status: "done", priority: "P0", note: "manual done" });
    const edited = await service.getView(sessionId);
    expect(edited.trees[0]?.tasks.find((item) => item.id === added.taskId)).toMatchObject({
      title: "Manual task",
      status: "done",
      priority: "P0",
      weight: 2,
      note: "manual done",
    });
    expect(edited.trees[0]?.tasks.find((item) => item.id === added.taskId)?.history.at(-1)).toMatchObject({ priority: "P0", note: "manual done" });

    const child = await service.addTask(sessionId, treeId, "Child task", added.taskId);
    await service.retireTask(sessionId, treeId, added.taskId, "manual retire");
    const retiredTasks = (await service.getView(sessionId)).trees[0]?.tasks ?? [];
    const retired = retiredTasks.find((item) => item.id === added.taskId);
    expect(retired).toMatchObject({ status: "retired", note: "manual retire" });
    expect(retired?.history.at(-1)).toMatchObject({ status: "retired", note: "manual retire" });
    expect(retiredTasks.find((item) => item.id === child.taskId)?.status).toBe("retired");

    const exported = await service.getView(sessionId);
    const imported = await service.importView(sessionId, {
      ...exported,
      trees: exported.trees.map((tree) => ({ ...tree, title: "Imported title" })),
    });
    expect(imported.trees[0]?.title).toBe("Imported title");
    expect((await service.getView(sessionId)).trees[0]?.title).toBe("Imported title");

    await expect(service.importView(sessionId, { version: 1, trees: [{ id: "bad", tasks: [] }] })).rejects.toThrow(/invalid id/);
    await expect(service.importView(sessionId, { version: 1, trees: [{ id: "tree-12345678", title: "Duplicate", tasks: [{ id: "x" }, { id: "x" }] }] })).rejects.toThrow(/duplicate tasks/);

    await reloaded.removeTree(sessionId, treeId);
    expect((await reloaded.getView(sessionId)).trees).toHaveLength(0);
  });
});


describe("Timeline Agent 工具", () => {
  it("启用后注入 timeline_* 并默认保留 todo_write；工具写入落盘", async () => {
    const seenTools: string[][] = [];
    const seenSystems: string[] = [];
    let call = 0;
    const provider = makeStubProvider("timeline-stub", async function* (request) {
      seenTools.push(request.tools.map((tool) => tool.name));
      seenSystems.push(request.system);
      call += 1;
      if (call === 1) {
        yield { type: "tool_call", id: "call-tree", name: "timeline_tree", input: { action: "start", title: "Plan" } };
      } else if (call === 2) {
        yield { type: "tool_call", id: "call-tasks", name: "timeline_tasks", input: { tasks: [{ id: "step", title: "Do it", status: "active", done: [1, 2], priority: "P2", note: "started" }] } };
      } else if (call === 3) {
        yield { type: "tool_call", id: "call-reply", name: "timeline_reply", input: { body: "Noted." } };
      } else {
        yield { type: "text_delta", text: "done" };
      }
      yield { type: "usage", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0 };
      yield { type: "done", stopReason: call < 4 ? "tool_use" : "end_turn" };
    });
    const harness = await makeAgentHarness({ provider });
    const service = new TimelineService(harness.sessions, undefined, () => ({ maxTasks: 50 }), () => true);
    harness.agent.setTimelineService(service);
    try {
      await harness.agent.run(harness.session.id, "plan the work");
      expect(seenTools[0]).toEqual(expect.arrayContaining(["timeline_tree", "timeline_tasks", "timeline_pull", "timeline_read", "timeline_reply"]));
      expect(seenTools[0]).toContain("todo_write");
      expect(seenSystems[0]).toContain("## Timeline");
      const view = await service.getView(harness.session.id);
      expect(view.trees[0]?.tasks[0]).toMatchObject({ id: "step", status: "active", done: [1, 2], priority: "P2" });
      const detail = await harness.sessions.get(harness.session.id);
      const receipt = detail?.messages.flatMap((message) => message.content).find((block) => block.type === "tool_result" && block.toolCallId === "call-tasks");
      expect(receipt?.type === "tool_result" ? receipt.timeline : undefined).toMatchObject({ tree: view.trees[0]?.id, title: "Plan" });
      expect(view.annotations?.some((annotation) => annotation.author === "agent" && annotation.body === "Noted.")).toBe(true);
    } finally {
      await harness.app.close();
    }
  });
});


describe("Timeline 官方扩展", () => {
  it("hostless、默认启用且默认保留 Todo，配置可读且不拉起 Extension Host", async () => {
    const dataDir = await tempRoot("owc-timeline-extension-");
    await mkdir(path.join(dataDir, "extensions"), { recursive: true });
    await writeFile(path.join(dataDir, "extensions", "extensions.json"), JSON.stringify({
      version: 1,
      extensions: {
        "context-saver": { enabled: false },
        "attention-optimizer": { enabled: false },
        "pdf-to-image": { enabled: false },
        "timeline": { config: { reminderIterations: 7 } },
      },
    }));
    const manager = new ExtensionManager(dataDir);
    await manager.initialize();
    try {
      expect(manager.list().find((item) => item.id === "timeline")).toMatchObject({
        enabled: true,
        status: "running",
        config: { allowTodo: true, reminderIterations: 7 },
      });
      expect(manager.configOf("timeline")?.allowTodo).toBe(true);
      expect(await manager.hostMemory()).toBeNull();
    } finally {
      await manager.close();
    }
  });
});


describe("Timeline 损坏文件恢复", () => {
  it("丢弃重复任务、未知父节点与环落回根，不让进度递归栈溢出", async () => {
    const { store, sessionId, root } = await sessionStore();
    const dir = path.join(root, "sessions", sessionId);
    await writeFile(path.join(dir, "timeline.json"), JSON.stringify({
      version: 1,
      activeTreeId: "tree-1",
      trees: [{
        id: "tree-1",
        title: "Broken",
        createdAt: now,
        tasks: [
          { id: "a", parent: "b", title: "A" },
          { id: "b", parent: "a", title: "B" },
          { id: "a", parent: null, title: "A duplicate" },
          { id: "c", parent: "missing", title: "C" },
          { id: "bad id", parent: null, title: "drop me" },
        ],
      }],
    }), "utf8");
    const service = new TimelineService(store, undefined, () => ({}), () => true);
    const view = await service.getView(sessionId);
    const tasks = view.trees[0]?.tasks ?? [];
    expect(tasks).toHaveLength(3);
    // 环只需被打断一处：a 落回根后 b 成为 a 的子任务，仍然是合法树。
    expect(tasks.find((task) => task.id === "a")?.parent).toBeNull();
    expect(tasks.find((task) => task.id === "c")?.parent).toBeNull();
    expect(() => treeMeasure(tasks)).not.toThrow();
  });
});


describe("Timeline 报告", () => {
  it("使用注入的快速模型生成 Markdown，并按会话持久化", async () => {
    const { store, sessionId } = await sessionStore();
    const complete = vi.fn(async () => ({ text: "# Report\n\nAll good." }));
    const service = new TimelineService(store, undefined, () => ({ maxTasks: 20 }), () => true, { configured: true, complete });
    const treeId = await service.createTree(sessionId, "Report plan");
    await service.patchTasks(sessionId, treeId, [{ id: "step", title: "Do it", status: "active", done: [1, 2], note: "started" }]);
    const report = await service.generateReport(sessionId, treeId);
    expect(complete).toHaveBeenCalledOnce();
    expect(report).toMatchObject({ treeId, treeTitle: "Report plan", trigger: "manual", summary: "# Report\n\nAll good." });
    expect(report.stats).toMatchObject({ total: 1, active: 1, progress: 0.5 });
    expect((await service.getView(sessionId)).reports?.[0]?.id).toBe(report.id);

    const noModel = new TimelineService(store, undefined, () => ({}), () => true, { configured: false, complete });
    await expect(noModel.generateReport(sessionId, treeId)).rejects.toThrow(/configured fast model/);

    const automatic = new TimelineService(store, undefined, () => ({ reportIntervalMinutes: 15 }), () => true, { configured: true, complete });
    await automatic.removeTree(sessionId, treeId);
    const autoTree = await automatic.createTree(sessionId, "Auto plan");
    await automatic.patchTasks(sessionId, autoTree, [{ id: "auto-step", title: "Auto step", status: "active", note: "started" }]);
    await automatic.maybeGenerateReport(sessionId);
    await automatic.maybeGenerateReport(sessionId);
    expect(complete).toHaveBeenCalledTimes(2);
    expect((await automatic.getView(sessionId)).reports?.at(-1)?.trigger).toBe("timer");
  });

  it("任务树全部完成后不再自动生成报告，重新打开任务后恢复", async () => {
    const { store, sessionId } = await sessionStore();
    const complete = vi.fn(async () => ({ text: "# Report\n\nDone." }));
    const automatic = new TimelineService(store, undefined, () => ({ reportIntervalMinutes: 15 }), () => true, { configured: true, complete });
    const treeId = await automatic.createTree(sessionId, "Completed plan");
    await automatic.patchTasks(sessionId, treeId, [{ id: "step", title: "Finish", status: "done" }]);
    await automatic.maybeGenerateReport(sessionId);
    expect(complete).not.toHaveBeenCalled();

    await automatic.patchTasks(sessionId, treeId, [{ id: "step", status: "active", note: "reopened" }]);
    await automatic.maybeGenerateReport(sessionId);
    expect(complete).toHaveBeenCalledOnce();
    expect((await automatic.getView(sessionId)).reports?.at(-1)?.trigger).toBe("timer");
  });
});


describe("Timeline 讨论", () => {
  it("用户评论注入上下文；Agent 回复并在同一事务内解决", async () => {
    const { store, sessionId } = await sessionStore();
    const service = new TimelineService(store, undefined, () => ({ maxTasks: 20 }), () => true);
    const treeId = await service.createTree(sessionId, "Discuss plan");
    await service.patchTasks(sessionId, treeId, [{ id: "step", title: "Do it" }]);
    const note = await service.annotate(sessionId, treeId, "step", "Please verify the cache key");
    expect(note).toMatchObject({ treeId, taskId: "step", author: "user", resolved: false });
    const context = await service.renderContext(sessionId, false);
    expect(context).toContain("Please verify the cache key");
    expect(context).toContain(note.id);

    const replied = await service.reply(sessionId, treeId, "step", "Verified; using the versioned key.", [note.id]);
    expect(replied.annotation).toMatchObject({ author: "agent", taskId: "step" });
    expect(replied.resolved).toEqual([note.id]);
    const view = await service.getView(sessionId);
    expect(view.annotations?.find((item) => item.id === note.id)?.resolved).toBe(true);
    expect(view.annotations?.some((item) => item.id === replied.annotation.id && item.author === "agent")).toBe(true);
  });
});


describe("Timeline 调度与工具增强", () => {
  it("有效优先级沿父链继承并驱动 pull 排序、总数与 next 状态", async () => {
    const { store, sessionId } = await sessionStore();
    const service = new TimelineService(store, undefined, () => ({ maxTasks: 50 }), () => true);
    const treeId = await service.createTree(sessionId, "Priority plan");
    await service.patchTasks(sessionId, treeId, [
      { id: "group", title: "Group", priority: "P1" },
      { id: "child-inherit", parent: "group", title: "Inherited" },
      { id: "child-p0", parent: "group", title: "Urgent", priority: "P0" },
      { id: "other-p2", title: "Later", priority: "P2" },
      { id: "waiting", title: "Waiting", status: "paused", note: "hold for now" },
    ]);
    const pull = async (input: Record<string, unknown> = {}) => JSON.parse((await service.executeTool("timeline_pull", sessionId, input)).content) as {
      tree: string | null; next: string; total: number; hasMore: boolean;
      tasks: Array<{ id: string; priority: string | null; effectivePriority: string | null }>;
      priorities: Array<{ priority: string; total: number }>; trees?: unknown; counts: Record<string, number>;
    };
    const first = await pull();
    expect(first.next).toBe("work");
    expect(first.total).toBe(3);
    expect(first.tasks.map((item) => item.id)).toEqual(["child-p0", "child-inherit", "other-p2"]);
    expect(first.tasks.find((item) => item.id === "child-inherit")).toMatchObject({ priority: null, effectivePriority: "P1" });
    expect(first.tasks.find((item) => item.id === "child-p0")).toMatchObject({ priority: "P0", effectivePriority: "P0" });
    expect(first.priorities.map((bucket) => bucket.priority)).toEqual(["P0", "P1", "P2"]);
    const limited = await pull({ limit: 1 });
    expect(limited.tasks).toHaveLength(1);
    expect(limited.hasMore).toBe(true);

    await service.patchTasks(sessionId, treeId, [
      { id: "child-p0", status: "done", note: "done urgent" },
      { id: "child-inherit", status: "done", note: "done inherited" },
      { id: "other-p2", status: "done", note: "done later" },
    ]);
    const paused = await pull();
    expect(paused.next).toBe("paused");
    expect(paused.tasks).toEqual([]);

    await service.patchTasks(sessionId, treeId, [{ id: "waiting", status: "blocked", note: "dependency missing" }]);
    const blocked = await pull();
    expect(blocked.next).toBe("recheck-blocked");
    expect(blocked.tasks.map((item) => item.id)).toEqual(["waiting"]);

    await service.patchTasks(sessionId, treeId, [{ id: "waiting", status: "done", note: "unblocked and done" }]);
    const done = await pull();
    expect(done.next).toBe("done");
    expect(done.total).toBe(0);

    await service.removeTree(sessionId, treeId);
    const plan = await pull();
    expect(plan).toMatchObject({ tree: null, next: "plan", total: 0, tasks: [] });
    expect(plan.trees).toEqual([]);
  });

  it("timeline_read 支持 report/annotation 单读并返回有效优先级与开放评论数", async () => {
    const { store, sessionId } = await sessionStore();
    const complete = vi.fn(async () => ({ text: "# Report\n\nOk." }));
    const service = new TimelineService(store, undefined, () => ({ maxTasks: 50 }), () => true, { configured: true, complete });
    const treeId = await service.createTree(sessionId, "Read plan");
    await service.patchTasks(sessionId, treeId, [
      { id: "group", title: "Group", priority: "P1" },
      { id: "leaf", parent: "group", title: "Leaf", status: "active", note: "working" },
    ]);
    const annotation = await service.annotate(sessionId, treeId, "leaf", "Please check edge cases");
    const report = await service.generateReport(sessionId, treeId);

    const parse = async (input: Record<string, unknown>) => JSON.parse((await service.executeTool("timeline_read", sessionId, input)).content) as {
      report?: { id: string }; annotation?: { id: string; taskId: string | null }; task?: { id: string; effectivePriority: string | null; openAnnotations: number };
      tree?: { leaves: Array<{ id: string; effectivePriority: string | null }> } | null;
      tasks?: Array<{ id: string; effectivePriority: string | null; openAnnotations: number }>;
      measures?: Array<{ effectivePriority: string | null }>;
      total?: number;
    };

    const reportRead = await parse({ report: report.id });
    expect(reportRead.report?.id).toBe(report.id);
    expect(reportRead.tree?.leaves.find((item) => item.id === "leaf")?.effectivePriority).toBe("P1");

    const annotationRead = await parse({ annotation: annotation.id });
    expect(annotationRead.annotation?.id).toBe(annotation.id);
    expect(annotationRead.task).toMatchObject({ id: "leaf", effectivePriority: "P1", openAnnotations: 1 });

    const taskRead = await parse({ task: "leaf" });
    expect(taskRead.tasks?.[0]).toMatchObject({ id: "leaf", effectivePriority: "P1", openAnnotations: 1 });
    expect(taskRead.measures?.[0]?.effectivePriority).toBe("P1");

    await expect(parse({ report: report.id, task: "leaf" })).rejects.toThrow(/cannot be combined/);
    await expect(parse({ annotation: "missing" })).rejects.toThrow(/Unknown Timeline annotation/);
  });

  it("renderContext 按有效优先级输出开放叶子、评论读取指引与检查点提醒", async () => {
    const { store, sessionId } = await sessionStore();
    const service = new TimelineService(store, undefined, () => ({ maxTasks: 50 }), () => true);
    const empty = await service.renderContext(sessionId, false);
    expect(empty).toContain("timeline_pull");

    const treeId = await service.createTree(sessionId, "Context plan");
    await service.patchTasks(sessionId, treeId, [
      { id: "group", title: "Group", priority: "P1" },
      { id: "inherited", parent: "group", title: "Inherited work", status: "active", note: "running" },
      { id: "urgent", title: "Urgent work", priority: "P0", status: "pending", note: "queued" },
    ]);
    const annotation = await service.annotate(sessionId, treeId, "inherited", "Check integration");
    const context = await service.renderContext(sessionId, true);
    expect(context.indexOf("Urgent work")).toBeLessThan(context.indexOf("Inherited work"));
    expect(context).toContain("[P0]");
    expect(context).toContain("[P1]");
    expect(context).toContain(annotation.id);
    expect(context).toContain("timeline_read annotation=");
    expect(context).toContain("timeline_pull");
  });

  it("工具描述与 Timeline 提示词覆盖优先级、关闭前检查与委派回流", async () => {
    const { TIMELINE_PROMPT_SECTION, TIMELINE_TOOLS } = await import("../src/agent/timeline-tools.js");
    const byName = new Map(TIMELINE_TOOLS.map((tool) => [tool.name, tool.description]));
    expect(byName.get("timeline_pull")).toContain("effective priority");
    expect(byName.get("timeline_pull")).toContain("final answer");
    expect(byName.get("timeline_read")).toContain("report/annotation");
    expect(byName.get("timeline_tasks")).toContain("Atomically");
    expect(TIMELINE_PROMPT_SECTION).toContain("timeline_pull");
    expect(TIMELINE_PROMPT_SECTION).toContain("nearest ancestor");
    expect(TIMELINE_PROMPT_SECTION).toContain("subagents");
    expect(TIMELINE_PROMPT_SECTION).toContain("timeline_read annotation=<id>");
    expect(TIMELINE_PROMPT_SECTION).toContain("difficulty, uncertainty, or remaining work is not blocked");
  });
});
