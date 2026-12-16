import { randomUUID } from "node:crypto";
import type { EventBus } from "../events/event-bus.js";
import type { SessionStore } from "../sessions/session-store.js";
import { serializeByKey } from "../sessions/store-utils.js";
import { measureTree, treeMeasure } from "./progress.js";
import { applyTaskPatches, effectivePriorityMap, parseTaskPatches, priorityRank } from "./tasks.js";
import {
  readTimelineConfig,
  TIMELINE_PRIORITIES,
  TIMELINE_STATUSES,
  type TimelineConfig,
  type TimelineAnnotation,
  type TimelinePriority,
  type TimelineReceipt,
  type TimelineReport,
  type TimelineReportModel,
  type TimelineReportStats,
  type TimelineTask,
  type TimelineTaskRevision,
  type TimelineTaskStatus,
  type TimelineToolOutcome,
  type TimelineTree,
  type TimelineView,
} from "./types.js";

const EMPTY_VIEW_AT = new Date(0).toISOString();
const TREE_ID = /^tree-[0-9a-f-]{8,64}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const MAX_TITLE = 120;
const MAX_DESCRIPTION = 320;
const MAX_CONTEXT_CHARS = 2_400;
/** 进程内视图缓存上限（LRU）；超出只逐出缓存，磁盘 timeline.json 仍是事实源。 */
const MAX_CACHED_VIEWS = 64;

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

function asProgress(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

function normalizeHistory(value: unknown): TimelineTaskRevision[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): TimelineTaskRevision[] => {
    const raw = asRecord(entry);
    if (!raw) return [];
    const at = asString(raw.at) || EMPTY_VIEW_AT;
    return [{
      at,
      title: asString(raw.title).slice(0, MAX_TITLE),
      status: asStatus(raw.status),
      done: asDone(raw.done),
      weight: typeof raw.weight === "number" && Number.isFinite(raw.weight) && raw.weight > 0 ? raw.weight : 1,
      priority: asPriority(raw.priority),
      note: asString(raw.note).slice(0, 400),
      progress: asProgress(raw.progress),
      previousProgress: raw.previousProgress === null ? null : typeof raw.previousProgress === "number" && Number.isFinite(raw.previousProgress) ? Math.min(1, Math.max(0, raw.previousProgress)) : null,
    }];
  }).slice(-100);
}

function normalizeTask(value: unknown): TimelineTask | undefined {
  const raw = asRecord(value);
  if (!raw || typeof raw.id !== "string" || !TASK_ID.test(raw.id)) return undefined;
  const now = asString(raw.createdAt) || EMPTY_VIEW_AT;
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
    history: normalizeHistory(raw.history),
    createdAt: now,
    updatedAt: asString(raw.updatedAt) || now,
  };
}

/** 修复损坏/手改的连接：未知父节点与环一律落回根，避免进度递归栈溢出。 */
function sanitizeTaskParents(tasks: TimelineTask[]): void {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  for (const task of tasks) {
    if (task.parent !== null && (!byId.has(task.parent) || task.parent === task.id)) task.parent = null;
  }
  for (const task of tasks) {
    const seen = new Set<string>([task.id]);
    let parent = task.parent;
    while (parent !== null) {
      if (seen.has(parent)) {
        task.parent = null;
        break;
      }
      seen.add(parent);
      parent = byId.get(parent)?.parent ?? null;
    }
  }
}

function normalizeAnnotation(value: unknown): TimelineAnnotation | undefined {
  const raw = asRecord(value);
  if (!raw || typeof raw.id !== "string" || typeof raw.treeId !== "string" || typeof raw.body !== "string") return undefined;
  return {
    id: raw.id,
    treeId: raw.treeId,
    taskId: typeof raw.taskId === "string" ? raw.taskId : null,
    body: raw.body.slice(0, 2000),
    author: raw.author === "agent" ? "agent" : "user",
    createdAt: asString(raw.createdAt) || EMPTY_VIEW_AT,
    resolved: raw.resolved === true,
  };
}

function normalizeReport(value: unknown): TimelineReport | undefined {
  const raw = asRecord(value);
  if (!raw || typeof raw.id !== "string" || typeof raw.treeId !== "string" || typeof raw.summary !== "string") return undefined;
  const stats = asRecord(raw.stats);
  return {
    id: raw.id,
    treeId: raw.treeId,
    treeTitle: asString(raw.treeTitle).slice(0, MAX_TITLE),
    createdAt: asString(raw.createdAt) || EMPTY_VIEW_AT,
    trigger: raw.trigger === "timer" ? "timer" : "manual",
    summary: raw.summary.slice(0, 20_000),
    stats: {
      total: typeof stats?.total === "number" ? Math.max(0, Math.floor(stats.total)) : 0,
      done: typeof stats?.done === "number" ? Math.max(0, Math.floor(stats.done)) : 0,
      active: typeof stats?.active === "number" ? Math.max(0, Math.floor(stats.active)) : 0,
      pending: typeof stats?.pending === "number" ? Math.max(0, Math.floor(stats.pending)) : 0,
      paused: typeof stats?.paused === "number" ? Math.max(0, Math.floor(stats.paused)) : 0,
      blocked: typeof stats?.blocked === "number" ? Math.max(0, Math.floor(stats.blocked)) : 0,
      progress: asProgress(stats?.progress),
    },
  };
}

function normalizeTree(value: unknown): TimelineTree | undefined {
  const raw = asRecord(value);
  if (!raw || typeof raw.id !== "string" || !raw.id) return undefined;
  const unique = new Map<string, TimelineTask>();
  if (Array.isArray(raw.tasks)) {
    for (const entry of raw.tasks) {
      const task = normalizeTask(entry);
      if (task && !unique.has(task.id)) unique.set(task.id, task);
    }
  }
  const tasks = [...unique.values()].slice(0, 1000);
  sanitizeTaskParents(tasks);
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
  const unique = new Map<string, TimelineTree>();
  for (const entry of raw.trees) {
    const tree = normalizeTree(entry);
    if (tree && !unique.has(tree.id)) unique.set(tree.id, tree);
  }
  const trees = [...unique.values()].slice(0, 100);
  const activeTreeId = typeof raw.activeTreeId === "string" && trees.some((tree) => tree.id === raw.activeTreeId)
    ? raw.activeTreeId
    : trees.at(-1)?.id;
  const reports = Array.isArray(raw.reports)
    ? raw.reports.map(normalizeReport).filter((report): report is TimelineReport => report !== undefined).slice(-20)
    : [];
  const annotations = Array.isArray(raw.annotations)
    ? raw.annotations.map(normalizeAnnotation).filter((annotation): annotation is TimelineAnnotation => annotation !== undefined).slice(-200)
    : [];
  return {
    version: 1,
    trees,
    ...(activeTreeId ? { activeTreeId } : {}),
    ...(reports.length > 0 ? { reports } : {}),
    ...(annotations.length > 0 ? { annotations } : {}),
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

function annotationBody(value: unknown): string {
  if (typeof value !== "string") throw new Error("Annotation body must be a string");
  const body = value.trim();
  if (!body) throw new Error("Annotation body must not be empty");
  if (body.length > 2000) throw new Error("Annotation body exceeds 2000 characters");
  return body;
}

function leafTasks(tree: TimelineTree): TimelineTask[] {
  return tree.tasks.filter((task) => task.status !== "retired" && !tree.tasks.some((child) => child.parent === task.id && child.status !== "retired"));
}

function taskSummary(task: TimelineTask, effectivePriority: TimelinePriority | null = task.priority): string {
  const status = task.status === "done" ? "done" : task.status;
  return `- [${status}]${effectivePriority ? ` [${effectivePriority}]` : ""} ${task.title}${task.done[1] > 1 ? ` (${task.done[0]}/${task.done[1]})` : ""}${task.note ? ` — ${task.note}` : ""}`;
}

function openAnnotationCounts(view: TimelineView, treeId: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const annotation of view.annotations ?? []) {
    if (annotation.treeId !== treeId || annotation.author !== "user" || annotation.resolved || !annotation.taskId) continue;
    counts.set(annotation.taskId, (counts.get(annotation.taskId) ?? 0) + 1);
  }
  return counts;
}

function compareTaskPriority(
  a: TimelineTask,
  b: TimelineTask,
  priorities: ReadonlyMap<string, TimelinePriority | null>,
): number {
  return priorityRank(priorities.get(a.id)) - priorityRank(priorities.get(b.id))
    || Number(b.status === "active") - Number(a.status === "active")
    || a.createdAt.localeCompare(b.createdAt)
    || a.id.localeCompare(b.id);
}

function decorateTask(
  task: TimelineTask,
  priorities: ReadonlyMap<string, TimelinePriority | null>,
  openAnnotations: ReadonlyMap<string, number>,
): Record<string, unknown> {
  return {
    ...task,
    effectivePriority: priorities.get(task.id) ?? null,
    openAnnotations: openAnnotations.get(task.id) ?? 0,
  };
}

function reportStats(tree: TimelineTree): TimelineReportStats {
  const tasks = tree.tasks.filter((task) => task.status !== "retired");
  const count = (status: TimelineTaskStatus): number => tasks.filter((task) => task.status === status).length;
  return {
    total: tasks.length,
    done: count("done"),
    active: count("active"),
    pending: count("pending"),
    paused: count("paused"),
    blocked: count("blocked"),
    progress: treeMeasure(tree.tasks).progress,
  };
}

function reportPrompt(tree: TimelineTree, stats: TimelineReportStats): string {
  const priorities = effectivePriorityMap(tree.tasks);
  const tasks = [...tree.tasks]
    .filter((task) => task.status !== "retired")
    .sort((a, b) => compareTaskPriority(a, b, priorities))
    .slice(0, 40)
    .map((task) => {
      const effectivePriority = priorities.get(task.id) ?? null;
      const parts = [
        `- [${task.status}]${effectivePriority ? ` [${effectivePriority}]` : ""} ${task.title}${task.done[1] > 1 ? ` (${task.done[0]}/${task.done[1]})` : ""}`,
      ];
      if (task.note) parts.push(`  note: ${task.note}`);
      if (task.details) parts.push(`  details: ${task.details.slice(0, 700)}`);
      if (task.history.length > 0) {
        const recent = task.history.slice(-2).map((revision) => `${revision.status}${revision.note ? `: ${revision.note}` : ""}`);
        parts.push(`  recent: ${recent.join(" | ")}`);
      }
      return parts.join("\n");
    });
  const text = [
    `Tree: ${tree.title}`,
    tree.description ? `Purpose: ${tree.description}` : "",
    `Progress: ${(stats.progress * 100).toFixed(1)}% (${stats.done}/${stats.total} tasks done; ${stats.active} active, ${stats.blocked} blocked, ${stats.paused} paused, ${stats.pending} pending)`,
    "",
    "Task snapshot:",
    ...tasks,
  ].filter(Boolean).join("\n");
  return text.length > 12_000 ? `${text.slice(0, 12_000)}…` : text;
}

/**
 * Timeline 的服务端唯一写入口：校验、持久化、事件与上下文投影都在这里。
 * 写入按会话串行化，避免 Agent 工具与用户动作并发覆盖。
 */
export class TimelineService {
  private readonly cache = new Map<string, TimelineView>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly reportInFlight = new Set<string>();

  constructor(
    private readonly sessions: SessionStore,
    private readonly events?: EventBus,
    private readonly getRawConfig: () => Record<string, unknown> | undefined = () => undefined,
    private readonly getEnabled: () => boolean = () => true,
    private readonly reportModel?: TimelineReportModel,
  ) {}

  enabled(): boolean {
    return this.getEnabled();
  }

  config(): TimelineConfig {
    return readTimelineConfig(this.getRawConfig());
  }

  /** 写入/触碰 LRU 缓存；超上限逐出最久未访问条目。 */
  private remember(sessionId: string, view: TimelineView): void {
    this.cache.delete(sessionId);
    this.cache.set(sessionId, view);
    while (this.cache.size > MAX_CACHED_VIEWS) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private async load(sessionId: string): Promise<TimelineView> {
    const cached = this.cache.get(sessionId);
    if (cached) {
      this.remember(sessionId, cached);
      return structuredClone(cached);
    }
    const raw = await this.sessions.readTimeline(sessionId).catch(() => undefined);
    const view = normalizeView(raw);
    const maxTrees = this.config().maxTrees;
    if (view.trees.length > maxTrees) view.trees = view.trees.slice(-maxTrees);
    this.remember(sessionId, view);
    return structuredClone(view);
  }

  private async persist(sessionId: string, view: TimelineView): Promise<void> {
    view.updatedAt = new Date().toISOString();
    await this.sessions.writeTimeline(sessionId, view);
    this.remember(sessionId, structuredClone(view));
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

  /** 用导出的完整视图覆盖当前会话；只接受合法、去重后的树，并清理悬空评论/报告引用。 */
  async importView(sessionId: string, value: unknown): Promise<TimelineView> {
    const raw = asRecord(value);
    if (!raw || raw.version !== 1 || !Array.isArray(raw.trees)) throw new Error("Invalid Timeline export");
    const config = this.config();
    if (raw.trees.length > config.maxTrees) throw new Error(`Timeline import contains more than ${config.maxTrees} trees`);
    if (raw.reports !== undefined && !Array.isArray(raw.reports)) throw new Error("Timeline import reports must be an array");
    if (raw.annotations !== undefined && !Array.isArray(raw.annotations)) throw new Error("Timeline import annotations must be an array");
    for (const [index, entry] of raw.trees.entries()) {
      const tree = asRecord(entry);
      if (!tree || typeof tree.id !== "string" || !TREE_ID.test(tree.id)) throw new Error(`Timeline import tree[${index}] has an invalid id`);
      if (typeof tree.title !== "string" || !tree.title.trim()) throw new Error(`Timeline import tree[${index}] has an invalid title`);
      if (tree.description !== undefined && typeof tree.description !== "string") throw new Error(`Timeline import tree[${index}] description must be a string`);
      if (tree.tasks !== undefined && !Array.isArray(tree.tasks)) throw new Error(`Timeline import tree[${index}] tasks must be an array`);
      if (Array.isArray(tree.tasks) && tree.tasks.length > config.maxTasks) throw new Error(`Timeline import tree[${index}] contains more than ${config.maxTasks} tasks`);
    }
    const view = normalizeView(raw);
    if (view.trees.length !== raw.trees.length) throw new Error("Timeline import contains invalid or duplicate trees");
    const taskIds = new Map(view.trees.map((tree) => [tree.id, new Set(tree.tasks.map((task) => task.id))]));
    for (const [index, entry] of raw.trees.entries()) {
      const normalized = view.trees.find((tree) => tree.id === (entry as { id?: string }).id);
      const rawTasks = (entry as { tasks?: unknown[] }).tasks;
      if (!normalized || (Array.isArray(rawTasks) && normalized.tasks.length !== rawTasks.length)) {
        throw new Error(`Timeline import tree[${index}] contains invalid or duplicate tasks`);
      }
    }
    view.reports = (view.reports ?? []).filter((report) => taskIds.has(report.treeId));
    view.annotations = (view.annotations ?? []).filter((annotation) => {
      const treeTasks = taskIds.get(annotation.treeId);
      return treeTasks !== undefined && (annotation.taskId === null || treeTasks.has(annotation.taskId));
    });
    if (view.reports.length === 0) delete view.reports;
    if (view.annotations.length === 0) delete view.annotations;
    return this.mutate(sessionId, async () => ({ view, result: view }));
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

  /** 任务树元数据编辑（标题/描述）；任务内容仍由 timeline_tasks 维护。 */
  async updateTree(sessionId: string, treeId: string | undefined, titleValue?: unknown, descriptionValue?: unknown): Promise<string> {
    const title = titleValue === undefined ? undefined : normalizeTitle(titleValue);
    const description = descriptionValue === undefined ? undefined : normalizeDescription(descriptionValue);
    if (title === undefined && description === undefined) throw new Error("Timeline tree update requires a title or description");
    return this.mutate(sessionId, async () => {
      const view = await this.load(sessionId);
      const tree = this.findTree(view, treeId);
      if (title !== undefined) tree.title = title;
      if (description !== undefined) tree.description = description;
      view.activeTreeId = tree.id;
      return { view, result: tree.id };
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
      if (view.reports) {
        view.reports = view.reports.filter((report) => report.treeId !== treeId);
        if (view.reports.length === 0) delete view.reports;
      }
      if (view.annotations) {
        view.annotations = view.annotations.filter((annotation) => annotation.treeId !== treeId);
        if (view.annotations.length === 0) delete view.annotations;
      }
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

  /** 面板手动新增叶子/组任务；ID 由服务端生成，复用 Agent 的 patch 校验。 */
  async addTask(
    sessionId: string,
    treeId: string | undefined,
    title: string,
    parent?: string | null,
    priority?: TimelinePriority | null,
    weight?: number,
  ): Promise<{ taskId: string; treeId: string }> {
    const view = await this.load(sessionId);
    const tree = this.findTree(view, treeId);
    const taskId = `task-${randomUUID()}`;
    const receipt = await this.patchTasks(sessionId, tree.id, [{
      id: taskId,
      title,
      ...(parent !== undefined ? { parent } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(weight !== undefined ? { weight } : {}),
    }]);
    return { taskId, treeId: receipt.tree };
  }

  /** 面板手动更新任务；状态/权重变化需要备注，未提供时写入可审计的默认说明。 */
  async updateTask(
    sessionId: string,
    treeId: string | undefined,
    taskId: string,
    patch: { title?: string; status?: TimelineTaskStatus; priority?: TimelinePriority | null; weight?: number; note?: string },
  ): Promise<string> {
    const view = await this.load(sessionId);
    const tree = this.findTree(view, treeId);
    const task = tree.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error("Unknown task");
    if (task.status === "retired") throw new Error("Retired tasks cannot be edited from the panel");
    if (patch.title !== undefined && !patch.title.trim()) throw new Error("Task title must not be empty");
    const changes: Record<string, unknown> = { id: taskId };
    if (patch.title !== undefined) changes.title = patch.title;
    if (patch.status !== undefined) changes.status = patch.status;
    if (patch.priority !== undefined) changes.priority = patch.priority;
    if (patch.weight !== undefined) changes.weight = patch.weight;
    if (patch.note !== undefined) changes.note = patch.note;
    else if (patch.status !== undefined || patch.weight !== undefined) changes.note = "Updated from the Timeline panel";
    const receipt = await this.patchTasks(sessionId, tree.id, [changes]);
    return receipt.tree;
  }

  /** 面板移除任务：退休整棵子树以保留修订历史；默认从面板视图隐藏。 */
  async retireTask(sessionId: string, treeId: string | undefined, taskId: string, note?: string): Promise<string> {
    const view = await this.load(sessionId);
    const tree = this.findTree(view, treeId);
    const task = tree.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error("Unknown task");
    if (task.status === "retired") return tree.id;
    const receipt = await this.patchTasks(sessionId, tree.id, [{
      id: taskId,
      status: "retired",
      subtree: true,
      note: note ?? "Removed from the Timeline panel",
    }]);
    return receipt.tree;
  }

  private overview(view: TimelineView, tree: TimelineTree): Record<string, unknown> {
    const measure = treeMeasure(tree.tasks);
    const priorities = effectivePriorityMap(tree.tasks);
    const openAnnotations = openAnnotationCounts(view, tree.id);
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
        effectivePriority: priorities.get(task.id) ?? null,
        openAnnotations: openAnnotations.get(task.id) ?? 0,
      })),
      trees: view.trees.map(({ id, title }) => ({ id, title })),
    };
  }

  /** Cross-tree runnable workload by effective priority (P0–P3). */
  private priorityBuckets(view: TimelineView): Array<Record<string, unknown>> {
    const buckets = new Map<TimelinePriority, { active: number; pending: number; blocked: number; paused: number }>();
    for (const tree of view.trees) {
      const priorities = effectivePriorityMap(tree.tasks);
      for (const task of leafTasks(tree)) {
        if (task.status !== "active" && task.status !== "pending" && task.status !== "blocked" && task.status !== "paused") continue;
        const priority = priorities.get(task.id);
        if (!priority) continue;
        const bucket = buckets.get(priority) ?? { active: 0, pending: 0, blocked: 0, paused: 0 };
        bucket[task.status] += 1;
        buckets.set(priority, bucket);
      }
    }
    return TIMELINE_PRIORITIES.flatMap((priority) => {
      const bucket = buckets.get(priority);
      if (!bucket) return [];
      return [{
        priority,
        active: bucket.active,
        pending: bucket.pending,
        blocked: bucket.blocked,
        paused: bucket.paused,
        total: bucket.active + bucket.pending + bucket.blocked + bucket.paused,
      }];
    });
  }

  async annotate(sessionId: string, treeId: string | undefined, taskId: string | undefined, bodyValue: unknown): Promise<TimelineAnnotation> {
    const body = annotationBody(bodyValue);
    return this.mutate(sessionId, async () => {
      const view = await this.load(sessionId);
      const tree = this.findTree(view, treeId);
      if (taskId !== undefined && !tree.tasks.some((task) => task.id === taskId)) throw new Error("Unknown task");
      const annotation: TimelineAnnotation = {
        id: `note-${randomUUID()}`,
        treeId: tree.id,
        taskId: taskId ?? null,
        body,
        author: "user",
        createdAt: new Date().toISOString(),
        resolved: false,
      };
      view.annotations = [...(view.annotations ?? []), annotation].slice(-200);
      view.activeTreeId = tree.id;
      return { view, result: annotation };
    });
  }

  async resolveAnnotation(sessionId: string, annotationId: string, resolved: boolean): Promise<TimelineAnnotation> {
    return this.mutate(sessionId, async () => {
      const view = await this.load(sessionId);
      const annotation = (view.annotations ?? []).find((item) => item.id === annotationId);
      if (!annotation) throw new Error("Unknown Timeline annotation");
      annotation.resolved = resolved;
      return { view, result: annotation };
    });
  }

  /** Agent 回复：一次事务内添加回复并（可选）解决用户评论。 */
  async reply(sessionId: string, treeId: string | undefined, taskId: string | undefined, bodyValue: unknown, resolves: readonly string[]): Promise<{ annotation: TimelineAnnotation; resolved: string[] }> {
    const body = annotationBody(bodyValue);
    return this.mutate(sessionId, async () => {
      const view = await this.load(sessionId);
      const tree = this.findTree(view, treeId);
      if (taskId !== undefined && !tree.tasks.some((task) => task.id === taskId)) throw new Error("Unknown task");
      const annotation: TimelineAnnotation = {
        id: `note-${randomUUID()}`,
        treeId: tree.id,
        taskId: taskId ?? null,
        body,
        author: "agent",
        createdAt: new Date().toISOString(),
        resolved: false,
      };
      view.annotations = [...(view.annotations ?? []), annotation].slice(-200);
      const resolved: string[] = [];
      for (const id of resolves.slice(0, 50)) {
        const target = (view.annotations ?? []).find((item) => item.id === id && item.treeId === tree.id);
        if (target) {
          target.resolved = true;
          resolved.push(target.id);
        }
      }
      view.activeTreeId = tree.id;
      return { view, result: { annotation, resolved } };
    });
  }

  private findTree(view: TimelineView, treeId?: string): TimelineTree {
    const id = treeId ?? view.activeTreeId;
    const tree = id ? view.trees.find((item) => item.id === id) : undefined;
    if (!tree) throw new Error(id ? "Unknown task tree" : "No active task tree");
    return tree;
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
        if (action === "update") {
          if (typeof input.id !== "string") throw new Error("timeline_tree update requires an id");
          await this.updateTree(sessionId, input.id, input.title, input.description);
          const view = await this.getView(sessionId);
          const tree = view.trees.find((item) => item.id === input.id)!;
          return { content: JSON.stringify(this.overview(view, tree)) };
        }
        throw new Error("timeline_tree action must be start, select, or update");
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
        if (input.tree !== undefined && typeof input.tree !== "string") throw new Error("timeline_pull tree must be a string");
        const tree = input.tree !== undefined
          ? view.trees.find((item) => item.id === input.tree)
          : view.trees.find((item) => item.id === view.activeTreeId);
        if (input.tree !== undefined && !tree) throw new Error("Unknown task tree");
        const limit = input.limit === undefined ? 12 : typeof input.limit === "number" && Number.isInteger(input.limit) ? Math.max(1, Math.min(50, input.limit)) : (() => { throw new Error("timeline_pull limit must be an integer 1–50"); })();
        const emptyCounts = { active: 0, pending: 0, blocked: 0, paused: 0, done: 0 };
        if (!tree) {
          return {
            content: JSON.stringify({
              tree: null,
              title: null,
              progress: 0,
              next: "plan",
              counts: emptyCounts,
              total: 0,
              tasks: [],
              hasMore: false,
              priorities: this.priorityBuckets(view),
              trees: view.trees.map(({ id, title }) => ({ id, title })),
            }),
          };
        }
        const leaves = leafTasks(tree);
        const priorities = effectivePriorityMap(tree.tasks);
        const work = leaves.filter((task) => task.status === "active" || task.status === "pending");
        const blocked = leaves.filter((task) => task.status === "blocked");
        const paused = leaves.filter((task) => task.status === "paused");
        const candidates = [...(work.length > 0 ? work : blocked)].sort((a, b) => compareTaskPriority(a, b, priorities));
        const next = work.length > 0
          ? "work"
          : blocked.length > 0
            ? "recheck-blocked"
            : paused.length > 0
              ? "paused"
              : leaves.length === 0
                ? "plan"
                : "done";
        return {
          content: JSON.stringify({
            tree: tree.id,
            title: tree.title,
            progress: treeMeasure(tree.tasks).progress,
            next,
            counts: {
              active: leaves.filter((task) => task.status === "active").length,
              pending: leaves.filter((task) => task.status === "pending").length,
              blocked: blocked.length,
              paused: paused.length,
              done: leaves.filter((task) => task.status === "done").length,
            },
            total: candidates.length,
            tasks: candidates.slice(0, limit).map((task) => ({
              id: task.id,
              parent: task.parent,
              title: task.title,
              status: task.status,
              done: task.done,
              note: task.note,
              priority: task.priority,
              effectivePriority: priorities.get(task.id) ?? null,
            })),
            hasMore: candidates.length > limit,
            priorities: this.priorityBuckets(view),
          }),
        };
      }
      case "timeline_reply": {
        const treeId = input.tree === undefined ? undefined : typeof input.tree === "string" ? input.tree : (() => { throw new Error("timeline_reply tree must be a string"); })();
        const taskId = input.task === undefined ? undefined : typeof input.task === "string" ? input.task : (() => { throw new Error("timeline_reply task must be a string"); })();
        const resolves = Array.isArray(input.resolves) ? input.resolves.filter((id): id is string => typeof id === "string") : [];
        const replied = await this.reply(sessionId, treeId, taskId, input.body, resolves);
        return { content: JSON.stringify({ annotation: replied.annotation, resolved: replied.resolved }) };
      }
      case "timeline_read": {
        const view = await this.getView(sessionId);
        if (input.tree !== undefined && typeof input.tree !== "string") throw new Error("timeline_read tree must be a string");
        const hasReport = input.report !== undefined;
        const hasAnnotation = input.annotation !== undefined;
        if (hasReport || hasAnnotation) {
          if (hasReport && typeof input.report !== "string") throw new Error("timeline_read report must be a string");
          if (hasAnnotation && typeof input.annotation !== "string") throw new Error("timeline_read annotation must be a string");
          if (hasReport && hasAnnotation) throw new Error("timeline_read accepts either report or annotation, not both");
          if (input.task !== undefined || input.status !== undefined || input.limit !== undefined) {
            throw new Error("timeline_read report/annotation cannot be combined with task, status, or limit");
          }
          if (hasReport) {
            const report = (view.reports ?? []).find((item) =>
              item.id === input.report && (input.tree === undefined || item.treeId === input.tree));
            if (!report) throw new Error("Unknown Timeline report");
            const reportTree = view.trees.find((item) => item.id === report.treeId);
            return {
              content: JSON.stringify({
                report,
                ...(reportTree ? { tree: this.overview(view, reportTree) } : {}),
              }),
            };
          }
          const annotation = (view.annotations ?? []).find((item) =>
            item.id === input.annotation && (input.tree === undefined || item.treeId === input.tree));
          if (!annotation) throw new Error("Unknown Timeline annotation");
          const annotationTree = view.trees.find((item) => item.id === annotation.treeId);
          if (!annotationTree) return { content: JSON.stringify({ annotation, tree: null }) };
          const focusedTask = annotation.taskId
            ? annotationTree.tasks.find((task) => task.id === annotation.taskId)
            : undefined;
          return {
            content: JSON.stringify({
              annotation,
              tree: this.overview(view, annotationTree),
              ...(focusedTask
                ? {
                  task: decorateTask(
                    focusedTask,
                    effectivePriorityMap(annotationTree.tasks),
                    openAnnotationCounts(view, annotationTree.id),
                  ),
                }
                : {}),
            }),
          };
        }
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
        const priorities = effectivePriorityMap(tree.tasks);
        const openAnnotations = openAnnotationCounts(view, tree.id);
        let tasks = leafTasks(tree);
        if (filter !== undefined) tasks = tasks.filter((task) => filter === "unfinished" ? task.status !== "done" && task.status !== "retired" : task.status === filter);
        if (input.task !== undefined) {
          if (typeof input.task !== "string") throw new Error("timeline_read task must be a string");
          const focused = tree.tasks.find((task) => task.id === input.task);
          if (!focused) throw new Error("Unknown task");
          tasks = [focused];
        } else {
          tasks = [...tasks].sort((a, b) => compareTaskPriority(a, b, priorities));
        }
        const visible = tasks.slice(0, limit);
        return {
          content: JSON.stringify({
            tree: this.overview(view, tree),
            annotations: (view.annotations ?? []).filter((annotation) => annotation.treeId === tree.id).slice(-30),
            measures: visible.map((task) => ({
              id: task.id,
              progress: measure.get(task.id)?.progress ?? 0,
              status: measure.get(task.id)?.status ?? task.status,
              effectivePriority: priorities.get(task.id) ?? null,
            })),
            tasks: visible.map((task) => decorateTask(task, priorities, openAnnotations)),
            total: tasks.length,
            hasMore: tasks.length > limit,
          }),
        };
      }
      default:
        throw new Error(`Unknown Timeline tool: ${name}`);
    }
  }

  /** 手动生成一份基于当前任务树的 Markdown 进度报告（使用快速模型；不阻塞任务写入）。 */
  async generateReport(sessionId: string, treeId?: string, trigger: "manual" | "timer" = "manual"): Promise<TimelineReport> {
    const model = this.reportModel;
    if (!model?.configured) throw new Error("Timeline reports require a configured fast model");
    const view = await this.load(sessionId);
    const id = treeId ?? view.activeTreeId;
    const tree = id ? view.trees.find((item) => item.id === id) : undefined;
    if (!tree) throw new Error(id ? "Unknown task tree" : "No active task tree");
    const stats = reportStats(tree);
    const completion = await model.complete({
      system: "You are the Timeline reporter for a coding agent. Summarize the supplied task tree accurately. Use only the provided data; do not invent work or claim completion. Return Markdown with short sections: Summary, Completed, In progress, Blockers, Next steps, Risks. Keep it under 500 words and use the language of the task titles.",
      prompt: reportPrompt(tree, stats),
      maxTokens: this.config().reportMaxTokens,
    });
    const summary = completion.text.trim();
    if (!summary) throw new Error("Timeline report model returned an empty summary");
    const report: TimelineReport = {
      id: `report-${randomUUID()}`,
      treeId: tree.id,
      treeTitle: tree.title,
      createdAt: new Date().toISOString(),
      trigger,
      summary,
      stats,
    };
    await this.mutate(sessionId, async () => {
      const latest = await this.load(sessionId);
      if (!latest.trees.some((item) => item.id === tree.id)) throw new Error("Task tree was removed while generating the report");
      latest.reports = [...(latest.reports ?? []), report].slice(-20);
      return { view: latest, result: undefined };
    });
    return report;
  }

  /**
   * 在 run 结束后按 reportIntervalMinutes 节流生成自动报告；未配置快速模型/间隔为 0 时跳过。
   * 活动任务树全部完成（或仅剩已移除任务）后不再自动调用模型；重新打开任务或新增未完成任务后恢复。
   * 手动「报告」按钮走 generateReport，不受该限制。
   */
  async maybeGenerateReport(sessionId: string): Promise<void> {
    if (!this.enabled()) return;
    const interval = this.config().reportIntervalMinutes;
    if (interval <= 0 || !this.reportModel?.configured || this.reportInFlight.has(sessionId)) return;
    const view = await this.load(sessionId);
    const tree = view.trees.find((item) => item.id === view.activeTreeId);
    if (!tree || !tree.tasks.some((task) => task.status !== "retired")) return;
    if (treeMeasure(tree.tasks).status === "done") return;
    const latest = (view.reports ?? []).filter((report) => report.treeId === tree.id).at(-1);
    if (latest && Date.now() - Date.parse(latest.createdAt) < interval * 60_000) return;
    this.reportInFlight.add(sessionId);
    try {
      await this.generateReport(sessionId, tree.id, "timer");
    } finally {
      this.reportInFlight.delete(sessionId);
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
        "No active task tree. For multi-step work, use timeline_tree to start one, timeline_tasks to record progress, and timeline_pull to choose the next leaf.",
      ].join("\n");
    }
    const measure = treeMeasure(tree.tasks);
    const priorities = effectivePriorityMap(tree.tasks);
    const openLeaves = leafTasks(tree)
      .filter((task) => task.status !== "done")
      .sort((a, b) => compareTaskPriority(a, b, priorities));
    const leaves = openLeaves.slice(0, 8);
    const taskTitles = new Map(tree.tasks.map((task) => [task.id, task.title]));
    const notes = (view.annotations ?? [])
      .filter((annotation) => annotation.treeId === tree.id && annotation.author === "user" && !annotation.resolved)
      .slice(-5)
      .map((annotation) => `- [user${annotation.taskId ? ` on ${taskTitles.get(annotation.taskId) ?? annotation.taskId}` : ""}] ${annotation.body.replace(/\s+/g, " ").slice(0, 400)} (${annotation.id})`);
    const lines = [
      "## Timeline",
      `Tree: ${tree.title} — ${(measure.progress * 100).toFixed(1)}% (${measure.status})`,
      ...(openLeaves.length > 0 ? ["Open leaves (priority order):"] : []),
      ...leaves.map((task) => taskSummary(task, priorities.get(task.id) ?? null)),
      ...(openLeaves.length > leaves.length ? [`… ${openLeaves.length - leaves.length} more open leaves; use timeline_pull or timeline_read.`] : []),
      ...(notes.length > 0
        ? [
          "Open user comments:",
          ...notes,
          "Reply with timeline_reply (pass resolves=[id]) and resolve each comment once addressed; use timeline_read annotation=<id> for full text.",
        ]
        : []),
      "Use timeline_tasks to update this plan. Groups derive status and progress from their leaves.",
    ];
    if (remind) lines.push("Task progress checkpoint: record the current task update with timeline_tasks, then use timeline_pull to choose the next leaf.");
    const text = lines.join("\n");
    return text.length > MAX_CONTEXT_CHARS ? `${text.slice(0, MAX_CONTEXT_CHARS)}…` : text;
  }

  /** 清空缓存（会话删除/重连/测试用）。 */
  forget(sessionId: string): void {
    this.cache.delete(sessionId);
  }
}

