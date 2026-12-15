import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { TimelinePanel } from "../panels/TimelinePanel";
import { TimelineChip } from "../chat/TimelineChip";
import type { TimelineTask, TimelineTree, TimelineView } from "../lib/contracts";
import { measureTimelineTree } from "../lib/timeline";
import { renderWithClient } from "./helpers/with-client";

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

function tree(tasks: TimelineTask[]): TimelineTree {
  return { id: "tree-1", title: "Fix cache", description: "Cache work", tasks, createdAt: now };
}

afterEach(() => vi.unstubAllGlobals());

describe("Timeline 标签条入口 chip", () => {
  it("3:1 权重得到 75%，chip 显示「时间线 · 75.00%」，展开含树标题、待办与打开面板按钮", () => {
    const tasks = [task("done", { status: "done", done: [1, 1], weight: 3 }), task("next", { title: "Next" })];
    const onOpen = vi.fn();
    expect(measureTimelineTree(tasks).progress).toBeCloseTo(0.75);
    const { container } = renderWithClient(<TimelineChip tree={tree(tasks)} onOpen={onOpen} />);
    const summary = screen.getByText("时间线 · 75.00%");
    expect(summary).toBeInTheDocument();
    const details = container.querySelector("details.timeline-chip") as HTMLDetailsElement;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(screen.getByText("Fix cache")).toBeInTheDocument();
    expect(screen.getByText("Next")).toBeInTheDocument();
    const openButton = screen.getByRole("button", { name: "打开时间线面板" });
    openButton.focus();
    expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(false);
    expect(details.open).toBe(false);
    expect(document.activeElement).toBe(summary.closest("summary"));
    fireEvent.click(openButton);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

describe("TimelinePanel", () => {
  it("渲染任务树、点击查看详情，并通过 action 创建新树", async () => {
    const tasks = [
      task("group", { title: "Group", status: "active" }),
      task("leaf", { parent: "group", title: "Leaf", status: "active", done: [1, 2], note: "half done", details: "detail text" }),
    ];
    const view: TimelineView = { version: 1, activeTreeId: "tree-1", trees: [tree(tasks)], annotations: [{ id: "note-1", treeId: "tree-1", taskId: "leaf", body: "Please check this", author: "user", createdAt: now, resolved: false }], reports: [{ id: "report-1", treeId: "tree-1", treeTitle: "Fix cache", createdAt: now, trigger: "manual", summary: "All good.", stats: { total: 2, done: 0, active: 1, pending: 1, paused: 0, blocked: 0, progress: 0.25 } }], updatedAt: now };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      if (url.endsWith("/timeline-state") && (!init || init.method === undefined)) return json(view);
      if (url.endsWith("/timeline-state/actions") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { action: string; title?: string };
        if (body.action === "create") return json({ view: { ...view, trees: [...view.trees, { ...tree([]), id: "tree-2", title: body.title ?? "New" }] }, treeId: "tree-2" });
      }
      return json({ error: "not mocked" });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderWithClient(<TimelinePanel sessionId="s1" running={false} />);

    expect(await screen.findByText("Group")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Leaf/ }));
    expect(screen.getByText("detail text")).toBeInTheDocument();
    expect(screen.getAllByText("half done").length).toBeGreaterThan(0);
    expect(screen.getByText("All good.")).toBeInTheDocument();
    expect(screen.getByText("Please check this")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /新建/ }));
    fireEvent.change(screen.getByLabelText("任务树标题"), { target: { value: "New plan" } });
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/sessions/s1/timeline-state/actions", expect.objectContaining({ method: "POST" })));
  });

  it("在面板中手动添加任务并调整状态", async () => {
    let view: TimelineView = {
      version: 1,
      activeTreeId: "tree-1",
      trees: [tree([task("leaf", { title: "Leaf", status: "active", priority: "P2" })])],
      updatedAt: now,
    };
    const actions: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      if (url.endsWith("/timeline-state") && (!init || init.method === undefined)) return json(view);
      if (url.endsWith("/timeline-state/actions") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        actions.push(body);
        if (body.action === "updateTask") {
          const tasks = view.trees[0]!.tasks.map((item) => item.id === body.taskId
            ? { ...item, status: body.status as TimelineTask["status"], note: String(body.note), updatedAt: "2026-01-01T00:01:00.000Z" }
            : item);
          view = { ...view, trees: [{ ...view.trees[0]!, tasks }] };
          return json({ view, taskId: body.taskId });
        }
        if (body.action === "addTask") {
          const added = task("task-new", { title: String(body.title), priority: "P1", weight: 2 });
          view = { ...view, trees: [{ ...view.trees[0]!, tasks: [...view.trees[0]!.tasks, added] }] };
          return json({ view, treeId: "tree-1", taskId: added.id });
        }
        if (body.action === "retireTask") {
          const tasks = view.trees[0]!.tasks.map((item) => item.id === body.taskId
            ? { ...item, status: "retired" as const, note: String(body.note), updatedAt: "2026-01-01T00:02:00.000Z" }
            : item);
          view = { ...view, trees: [{ ...view.trees[0]!, tasks }] };
          return json({ view, taskId: body.taskId });
        }
      }
      return json({ error: "not mocked" });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderWithClient(<TimelinePanel sessionId="s1" running={false} />);

    fireEvent.click(await screen.findByRole("button", { name: /Leaf/ }));
    fireEvent.change(screen.getByLabelText("状态"), { target: { value: "done" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(actions.some((body) => body.action === "updateTask")).toBe(true));
    await waitFor(() => expect(screen.getByLabelText("状态")).toHaveValue("done"));

    fireEvent.click(screen.getByRole("button", { name: "任务" }));
    fireEvent.change(screen.getByLabelText("新任务标题"), { target: { value: "Added" } });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    await waitFor(() => expect(actions.some((body) => body.action === "addTask" && body.title === "Added")).toBe(true));
    expect((await screen.findAllByText("Added")).length).toBeGreaterThan(0);

    const removeButtons = screen.getAllByRole("button", { name: "移除" });
    fireEvent.click(removeButtons[removeButtons.length - 1]!);
    const dialog = await screen.findByRole("dialog", { name: "移除任务" });
    fireEvent.click(within(dialog).getByRole("button", { name: "移除" }));
    await waitFor(() => expect(actions.some((body) => body.action === "retireTask")).toBe(true));
    await waitFor(() => expect(screen.queryByText("Added")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /显示已移除/ }));
    expect(await screen.findByText("Added")).toBeInTheDocument();
  });

  it("编辑任务树元数据并导入完整时间线", async () => {
    let view: TimelineView = {
      version: 1,
      activeTreeId: "tree-1",
      trees: [tree([task("leaf", { title: "Leaf", status: "active" })])],
      updatedAt: now,
    };
    const actions: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      if (url.endsWith("/timeline-state") && (!init || init.method === undefined)) return json(view);
      if (url.endsWith("/timeline-state/actions") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        actions.push(body);
        if (body.action === "updateTree") {
          view = { ...view, trees: [{ ...view.trees[0]!, title: String(body.title), description: String(body.description) }] };
          return json({ view, treeId: "tree-1" });
        }
      }
      if (url.endsWith("/timeline-state/import") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { data: TimelineView };
        view = { ...body.data, trees: body.data.trees.map((item) => ({ ...item, title: "Imported" })) };
        return json({ view });
      }
      return json({ error: "not mocked" });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderWithClient(<TimelinePanel sessionId="s1" running={false} />);

    fireEvent.click(await screen.findByRole("button", { name: "编辑任务树" }));
    fireEvent.change(screen.getByLabelText("任务树标题"), { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(actions.some((body) => body.action === "updateTree" && body.title === "Renamed")).toBe(true));
    expect((await screen.findAllByText("Renamed")).length).toBeGreaterThan(0);

    const file = { size: 100, text: async () => JSON.stringify(view) } as File;
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });
    const dialog = await screen.findByRole("dialog", { name: "覆盖导入时间线" });
    fireEvent.click(within(dialog).getByRole("button", { name: "覆盖导入" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/sessions/s1/timeline-state/import", expect.objectContaining({ method: "POST" })));
    expect((await screen.findAllByText("Imported")).length).toBeGreaterThan(0);
  });
});


describe("TimelinePanel 讨论徽标与已解决评论", () => {
  it("徽标只统计整体讨论未解决数；已解决评论可重新打开", async () => {
    const view: TimelineView = {
      version: 1,
      activeTreeId: "tree-1",
      trees: [tree([task("leaf", { title: "Leaf", status: "active" })])],
      annotations: [
        { id: "overall-open", treeId: "tree-1", taskId: null, body: "整体未解决", author: "user", createdAt: now, resolved: false },
        { id: "overall-done", treeId: "tree-1", taskId: null, body: "整体已解决", author: "user", createdAt: now, resolved: true },
        { id: "task-open", treeId: "tree-1", taskId: "leaf", body: "任务级未解决", author: "user", createdAt: now, resolved: false },
      ],
      updatedAt: now,
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      if (url.endsWith("/timeline-state")) return json(view);
      return json({ error: "not mocked" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = renderWithClient(<TimelinePanel sessionId="s1" running={false} />);
    await screen.findByText("Leaf");
    const heading = container.querySelector(".plan-timeline-discussion h3");
    expect(heading?.textContent).toBe("讨论1");
    expect(screen.getByRole("button", { name: "重新打开" })).toBeInTheDocument();
    expect(screen.getByText("整体已解决")).toBeInTheDocument();
  });
});
