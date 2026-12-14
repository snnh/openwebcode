import { randomUUID } from "node:crypto";
import type { EventBus } from "../events/event-bus.js";
import type { SessionStore } from "../sessions/session-store.js";
import { serializeByKey } from "../sessions/store-utils.js";
import { measureTree, treeMeasure } from "./progress.js";
import { applyTaskPatches, parseTaskPatches } from "./tasks.js";
import {
  readTimelineConfig,
  TIMELINE_STATUSES,
  type TimelineConfig,
  type TimelinePriority,
  type TimelineReceipt,
  type TimelineTask,
  type TimelineTaskStatus,
  type TimelineToolOutcome,
  type TimelineTree,
  type TimelineView,
} from "./types.js";

const EMPTY_VIEW_AT = new Date(0).toISOString();
const TREE_ID = /^tree-[0-9a-f-]{8,64}$/;
const MAX_TITLE = 120;
const MAX_DESCRIPTION = 320;
const MAX_CONTEXT_CHARS = 2_400;

function emptyView(): TimelineView {
  return { version: 1, trees: [], updatedAt: EMPTY_VIEW_AT };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asStatus(value: unknown): TimelineTaskStatus {
  return typeof value === "string" && (TIMELINE_STATUSES as readonly string[]).includes(value)
    ? value as TimelineTaskStatus
    : "pending";
}

function asDone(value: unknown): [number, number] {
  if (!Array.isArray(value) || value.length !== 2) return [0, 1];
  const [done, total] = value;
  if (typeof done !== "number" || !Number.isFinite(done) || done < 0) return [0, 1];
  if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) return [0, 1];
  return [Math.min(done, total), total];
}

function asPriority(value: unknown): TimelinePriority | null {
  return value === "P0" || value === "P1" || value === "P2" || value === "P3" ? value : null;
}

function normalizeTask(value: unknown): TimelineTask | undefined {
  const raw = asRecord(value);
  if (!raw || typeof raw.id !== "string" || !raw.id) return undefined;
  const now = asString(raw.createdAt) || EMPTY_VIEW_AT;
  const history = Array.isArray(raw.history) ? raw.history.filter((entry) => asRecord(entry) !== undefined).slice(-100) as TimelineTask["history"] : [];
  return {
    id: raw.id,
    parent: typeof raw.parent === "string" ? raw.parent : null,
    title: asString(raw.title).slice(0, MAX_TITLE),
    description: asString(raw.description).slice(0, MAX_DESCRIPTION),
    status: asStatus(raw.status),
    done: asDone(raw.done),
    weight: typeof raw.weight === "number" && Number.isFinite(raw.weight) && raw.weight > 0 ? raw.weight : 1,
    note: asString(raw.note).slice(0, 400),
    details: asString(raw.details).slice(0, 4000),
    priority: asPriority(raw.priority),
    history,
    createdAt: now,
    updatedAt: asString(raw.updatedAt) || now,
  };
}

function normalizeTree(value: unknown): TimelineTree | undefined {
  const raw = asRecord(value);
  if (!raw || typeof raw.id !== "string" || !raw.id) return undefined;
  const tasks = Array.isArray(raw.tasks) ? raw.tasks.map(normalizeTask).filter((task): task is TimelineTask => task !== undefined) : [];
  const createdAt = asString(raw.createdAt) || EMPTY_VIEW_AT;
  return {
    id: raw.id,
    title: asString(raw.title).slice(0, MAX_TITLE),
    description: asString(raw.description).slice(0, MAX_DESCRIPTION),
    tasks,
    createdAt,
    ...(typeof raw.lastTaskUpdate === "string" ? { lastTaskUpdate: raw.lastTaskUpdate } : {}),
  };
}

function normalizeView(value: unknown): TimelineView {
  const raw = asRecord(value);
  if (!raw || raw.version !== 1 || !Array.isArray(raw.trees)) return emptyView();
  const trees = raw.trees.map(normalizeTree).filter((tree): tree is TimelineTree => tree !== undefined).slice(0, 100);
  const activeTreeId = typeof raw.activeTreeId === "string" && trees.some((tree) => tree.id === raw.activeTreeId)
    ? raw.activeTreeId
    : trees.at(-1)?.id;
  return {
    version: 1,
    trees,
    ...(activeTreeId ? { activeTreeId } : {}),
    updatedAt: asString(raw.updatedAt) || EMPTY_VIEW_AT,
  };
}

function normalizeTitle(value: unknown): string {
  const title = typeof value === "string" ? value.trim().replace(/[\r\n]+/g, " ") : "";
  if (!title) throw new Error("Timeline tree title must not be empty");
  if (title.length > MAX_TITLE) throw new Error(`Timeline tree title exceeds ${MAX_TITLE} characters`);
  return title;
}

function normalizeDescription(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value !== "string") throw new Error("Timeline tree description must be a string");
  const description = value.trim();
  if (description.length > MAX_DESCRIPTION) throw new Error(`Timeline tree description exceeds ${MAX_DESCRIPTION} characters`);
  return description;
}

function leafTasks(tree: TimelineTree): TimelineTask[] {
  return tree.tasks.filter((task) => task.status !== "retired" && !tree.tasks.some((child) => child.parent === task.id && child.status !== "retired"));
}

function taskSummary(task: TimelineTask): string {
  const status = task.status === "done" ? "done" : task.status;
  return `- [${status}] ${task.title}${task.done[1] > 1 ? ` (${task.done[0]}/${task.done[1]})` : ""}${task.note ? ` — ${task.note}` : ""}`;
}

/**
 * Timeline 的服务端唯一写入口：校验、持久化、事件与上下文投影都在这里。
 * 写入按会话串行化，避免 Agent 工具与用户动作并发覆盖。
 */
export class TimelineService {
  private readonly cache = new Map<string, TimelineView>();
  private readonly chains = new Map<string, Promise<void>>();

  constructor(
    private readonly sessions: SessionStore,
    private readonly events?: EventBus,
    private readonly getRawConfig: () => Record<string, unknown> | undefined = () => undefined,
    private readonly getEnabled: () => boolean = () => true,
  ) {}

  enabled(): boolean {
    return this.getEnabled();
  }

  config(): TimelineConfig {
    return readTimelineConfig(this.getRawConfig());
  }

  private async load(sessionId: string): Promise<TimelineView> {
    const cached = this.cache.get(sessionId);
    if (cached) return structuredClone(cached);
    const raw = await this.sessions.readTimeline(sessionId).catch(() => undefined);
    const view = normalizeView(raw);
    const maxTrees = this.config().maxTrees;
    if (view.trees.length > maxTrees) view.trees = view.trees.slice(-maxTrees);
    this.cache.set(sessionId, view);
    return structuredClone(view);
  }

  private async persist(sessionId: string, view: TimelineView): Promise<void> {
    view.updatedAt = new Date().toISOString();
    await this.sessions.writeTimeline(sessionId, view);
    this.cache.set(sessionId, structuredClone(view));
    this.publish(sessionId, view);
  }

  private publish(sessionId: string, view: TimelineView): void {
    if (!this.events) return;
    const active = view.activeTreeId
      ? view.trees.find((tree) => tree.id === view.activeTreeId)
      : undefined;
    this.events.publish({
      source: "agent",
      type: "timeline.updated",
      sessionId,
      payload: {
        ...(active ? { treeId: active.id, progress: treeMeasure(active.tasks).progress } : {}),
        ...(view.activeTreeId ? { activeTreeId: view.activeTreeId } : {}),
        updatedAt: view.updatedAt,
      },
    });
  }

  private mutate<T>(sessionId: string, fn: () => Promise<{ view: TimelineView; result: T }>): Promise<T> {
    return serializeByKey(this.chains, sessionId, async () => {
      const { view, result } = await fn();
      await this.persist(sessionId, view);
      return result;
    });
  }

  async getView(sessionId: string): Promise<TimelineView> {
    return this.load(sessionId);
  }

  async createTree(sessionId: string, titleValue: unknown, descriptionValue: unknown): Promise<string> {
    const title = normalizeTitle(titleValue);
    const description = normalizeDescription(descriptionValue);
    const config = this.config();
    return this.mutate(sessionId, async () => {
      const view = await this.load(sessionId);
      if (view.trees.length >= config.maxTrees) throw new Error(`At most ${config.maxTrees} task trees per session`);
      const id = `tree-${randomUUID()}`;
      const now = new Date().toISOString();
      view.trees.push({ id, title, description, tasks: [], createdAt: now });
      view.activeTreeId = id;
      return { view, result: id };
    });
  }

  async selectTree(sessionId: string, treeId: string): Promise<void> {
    if (!TREE_ID.test(treeId)) throw new Error("Invalid task tree id");
    await this.mutate(sessionId, async () => {
      const view = await this.load(sessionId);
      if (!view.trees.some((tree) => tree.id === treeId)) throw new Error("Unknown task tree");
      view.activeTreeId = treeId;
      return { view, result: undefined };
    });
  }

  async removeTree(sessionId: string, treeId: string): Promise<void> {
    if (!TREE_ID.test(treeId)) throw new Error("Invalid task tree id");
    await this.mutate(sessionId, async () => {
      const view = await this.load(sessionId);
      const index = view.trees.findIndex((tree) => tree.id === treeId);
      if (index < 0) throw new Error("Unknown task tree");
      view.trees.splice(index, 1);
      if (view.activeTreeId === treeId) {
        const next = view.trees.at(-1);
        if (next) view.activeTreeId = next.id;
        else delete view.activeTreeId;
      }
      return { view, result: undefined };
    });
  }

  async patchTasks(sessionId: string, treeId: string | undefined, input: unknown): Promise<TimelineReceipt> {
    if (treeId !== undefined && !TREE_ID.test(treeId)) throw new Error("Invalid task tree id");
    const config = this.config();
    const patches = parseTaskPatches(input, config.maxTasks);
    return this.mutate(sessionId, async () => {
      const view = await this.load(sessionId);
      const id = treeId ?? view.activeTreeId;
      const tree = id ? view.trees.find((item) => item.id === id) : undefined;
      if (!tree) throw new Error(id ? "Unknown task tree" : "Start a task tree with timeline_tree first");
      const at = new Date().toISOString();
      const applied = applyTaskPatches(tree.tasks, patches, at, config.maxTasks);
      tree.tasks = applied.tasks;
      tree.lastTaskUpdate = at;
      view.activeTreeId = tree.id;
      return {
        view,
        result: { ...applied.receipt, tree: tree.id, title: tree.title },
      };
    });
  }

  private overview(view: TimelineView, tree: TimelineTree): Record<string, unknown> {
    const measure = treeMeasure(tree.tasks);
    const leaves = tree.tasks.filter((task) => task.status !== "retired" && !tree.tasks.some((child) => child.parent === task.id && child.status !== "retired"));
    return {
      tree: tree.id,
      title: tree.title,
      description: tree.description,
      progress: measure.progress,
      status: measure.status,
      leaves: leaves.map((task) => ({
        id: task.id,
        parent: task.parent,
        title: task.title,
        status: task.status,
        done: task.done,
        weight: task.weight,
        note: task.note,
        priority: task.priority,
      })),
      trees: view.trees.map(({ id, title }) => ({ id, title })),
    };
  }

  async executeTool(name: string, sessionId: string, input: Record<string, unknown>): Promise<TimelineToolOutcome> {
    if (!this.enabled()) throw new Error("Timeline extension is disabled");
    switch (name) {
      case "timeline_tree": {
        const action = input.action;
        if (action === "start") {
          const id = await this.createTree(sessionId, input.title, input.description);
          const view = await this.getView(sessionId);
          const tree = view.trees.find((item) => item.id === id)!;
          return { content: JSON.stringify(this.overview(view, tree)) };
        }
        if (action === "select") {
          if (typeof input.id !== "string") throw new Error("timeline_tree select requires an id");
          await this.selectTree(sessionId, input.id);
          const view = await this.getView(sessionId);
          const tree = view.trees.find((item) => item.id === input.id)!;
          return { content: JSON.stringify(this.overview(view, tree)) };
        }
        throw new Error("timeline_tree action must be start or select");
      }
      case "timeline_tasks": {
        const treeId = typeof input.tree === "string" ? input.tree : undefined;
        const receipt = await this.patchTasks(sessionId, treeId, input.tasks);
        const view = await this.getView(sessionId);
        const tree = view.trees.find((item) => item.id === receipt.tree)!;
        return {
          content: JSON.stringify({
            tree: receipt.tree,
            title: receipt.title,
            progress: receipt.after,
            status: treeMeasure(tree.tasks).status,
            receipt,
          }),
          receipt,
        };
      }
      case "timeline_pull": {
        const view = await this.getView(sessionId);
        const tree = input.tree !== undefined && typeof input.tree === "string"
          ? view.trees.find((item) => item.id === input.tree)
          : view.trees.find((item) => item.id === view.activeTreeId);
        if (!tree) throw new Error(input.tree !== undefined ? "Unknown task tree" : "No active task tree");
        const leaves = leafTasks(tree);
        const limit = input.limit === undefined ? 12 : typeof input.limit === "number" && Number.isInteger(input.limit) ? Math.max(1, Math.min(50, input.limit)) : (() => { throw new Error("timeline_pull limit must be an integer 1–50"); })();
        const work = leaves.filter((task) => task.status === "active" || task.status === "pending");
        const blocked = leaves.filter((task) => task.status === "blocked");
        const candidates = (work.length > 0 ? work : blocked)
          .sort((a, b) => (a.priority ?? "P4").localeCompare(b.priority ?? "P4") || Number(b.status === "active") - Number(a.status === "active"));
        return {
          content: JSON.stringify({
            tree: tree.id,
            title: tree.title,
            progress: treeMeasure(tree.tasks).progress,
            next: work.length > 0 ? "work" : blocked.length > 0 ? "recheck-blocked" : "done",
            counts: {
              active: leaves.filter((task) => task.status === "active").length,
              pending: leaves.filter((task) => task.status === "pending").length,
              blocked: blocked.length,
              paused: leaves.filter((task) => task.status === "paused").length,
              done: leaves.filter((task) => task.status === "done").length,
            },
            tasks: candidates.slice(0, limit).map((task) => ({
              id: task.id,
              parent: task.parent,
              title: task.title,
              status: task.status,
              done: task.done,
              note: task.note,
              priority: task.priority,
            })),
            hasMore: candidates.length > limit,
          }),
        };
      }
      case "timeline_read": {
        const view = await this.getView(sessionId);
        if (input.tree !== undefined && typeof input.tree !== "string") throw new Error("timeline_read tree must be a string");
        const tree = input.tree !== undefined
          ? view.trees.find((item) => item.id === input.tree)
          : view.trees.find((item) => item.id === view.activeTreeId);
        if (input.tree !== undefined && !tree) throw new Error("Unknown task tree");
        if (!tree) return { content: JSON.stringify({ tree: null, trees: view.trees.map(({ id, title }) => ({ id, title })) }) };
        const measure = measureTree(tree.tasks);
        const limit = input.limit === undefined ? 100 : typeof input.limit === "number" && Number.isInteger(input.limit) ? Math.max(1, Math.min(100, input.limit)) : (() => { throw new Error("timeline_read limit must be an integer 1–100"); })();
        const filter = input.status;
        if (filter !== undefined && (typeof filter !== "string" || (filter !== "unfinished" && !(TIMELINE_STATUSES as readonly string[]).includes(filter)))) {
          throw new Error("timeline_read status is invalid");
        }
        let tasks = leafTasks(tree);
        if (filter !== undefined) tasks = tasks.filter((task) => filter === "unfinished" ? task.status !== "done" && task.status !== "retired" : task.status === filter);
        if (input.task !== undefined) {
          if (typeof input.task !== "string") throw new Error("timeline_read task must be a string");
          const focused = tree.tasks.find((task) => task.id === input.task);
          if (!focused) throw new Error("Unknown task");
          tasks = [focused];
        }
        return {
          content: JSON.stringify({
            tree: this.overview(view, tree),
            measures: tasks.slice(0, limit).map((task) => ({
              id: task.id,
              progress: measure.get(task.id)?.progress ?? 0,
              status: measure.get(task.id)?.status ?? task.status,
            })),
            tasks: tasks.slice(0, limit),
            total: tasks.length,
            hasMore: tasks.length > limit,
          }),
        };
      }
      default:
        throw new Error(`Unknown Timeline tool: ${name}`);
    }
  }

  /** 每轮注入到 systemSuffix 的有界当前计划摘要。 */
  async renderContext(sessionId: string, remind: boolean): Promise<string> {
    if (!this.enabled()) return "";
    const view = await this.load(sessionId);
    const tree = view.trees.find((item) => item.id === view.activeTreeId);
    if (!tree) {
      return [
        "## Timeline",
        "No active task tree. For multi-step work, use timeline_tree to start one, then timeline_tasks to record progress.",
      ].join("\n");
    }
    const measure = treeMeasure(tree.tasks);
    const leaves = leafTasks(tree).filter((task) => task.status !== "done").slice(0, 8);
    const lines = [
      "## Timeline",
      `Tree: ${tree.title} — ${(measure.progress * 100).toFixed(1)}% (${measure.status})`,
      ...leaves.map((task) => taskSummary(task)),
      "Use timeline_tasks to update this plan. Groups derive status and progress from their leaves.",
    ];
    if (remind) lines.push("Task progress checkpoint: record a task update now, or start a tree if this is multi-step work.");
    const text = lines.join("\n");
    return text.length > MAX_CONTEXT_CHARS ? `${text.slice(0, MAX_CONTEXT_CHARS)}…` : text;
  }

  /** 清空缓存（会话删除/重连/测试用）。 */
  forget(sessionId: string): void {
    this.cache.delete(sessionId);
  }
}

