import { measureTree, treeMeasure, type TimelineMeasure } from "./progress.js";
import {
  TIMELINE_PRIORITIES,
  TIMELINE_STATUSES,
  type TimelinePriority,
  type TimelineReceipt,
  type TimelineTask,
  type TimelineTaskRevision,
  type TimelineTaskStatus,
} from "./types.js";

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const MAX_HISTORY = 100;
const TASK_FIELDS = new Set([
  "id", "parent", "title", "description", "status", "done", "weight", "note", "details", "priority", "subtree",
]);

const PRIORITY_RANK: Record<TimelinePriority, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

/** Effective priority: explicit priority, otherwise inherited from the nearest ancestor with one. */
function resolveEffectivePriority(
  tasks: readonly TimelineTask[],
  task: TimelineTask,
  byId: ReadonlyMap<string, TimelineTask> = new Map(tasks.map((item) => [item.id, item])),
): TimelinePriority | null {
  const seen = new Set<string>();
  let current: TimelineTask | undefined = task;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    if (current.priority !== null) return current.priority;
    current = current.parent === null ? undefined : byId.get(current.parent);
  }
  return null;
}

/** Effective priorities for all tasks in one tree (groups included). */
export function effectivePriorityMap(tasks: readonly TimelineTask[]): Map<string, TimelinePriority | null> {
  const byId = new Map(tasks.map((item) => [item.id, item]));
  const result = new Map<string, TimelinePriority | null>();
  for (const task of tasks) result.set(task.id, resolveEffectivePriority(tasks, task, byId));
  return result;
}

export function priorityRank(priority: TimelinePriority | null | undefined): number {
  return priority ? PRIORITY_RANK[priority] : 4;
}

export interface TimelineTaskPatch {
  id: string;
  parent?: string | null;
  title?: string;
  description?: string;
  status?: TimelineTaskStatus;
  done?: [number, number];
  weight?: number;
  note?: string;
  details?: string;
  priority?: TimelinePriority | null;
  subtree?: boolean;
}

type MutableTask = TimelineTask;

export interface AppliedTaskTree {
  tasks: TimelineTask[];
  receipt: TimelineReceipt;
}

function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function textOf(record: Record<string, unknown>, key: string, max: number, required = false): string | undefined {
  const value = record[key];
  if (value === undefined) {
    if (required) throw new Error(`Task requires ${key}`);
    return undefined;
  }
  if (typeof value !== "string") throw new Error(`Task ${key} must be a string`);
  const text = key === "title" || key === "note" ? value.trim().replace(/[\r\n]+/g, " ") : value.trim();
  if (required && !text) throw new Error(`Task ${key} must not be empty`);
  if (text.length > max) throw new Error(`Task ${key} exceeds ${max} characters`);
  return text;
}

function statusOf(value: unknown): TimelineTaskStatus | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(TIMELINE_STATUSES as readonly string[]).includes(value)) {
    throw new Error(`Invalid task status: ${String(value)}`);
  }
  return value as TimelineTaskStatus;
}

function priorityOf(value: unknown): TimelinePriority | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" || !(TIMELINE_PRIORITIES as readonly string[]).includes(value)) {
    throw new Error(`Invalid task priority: ${String(value)}`);
  }
  return value as TimelinePriority;
}

function doneOf(value: unknown): [number, number] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length !== 2) throw new Error("Task done must be [completed, total]");
  const [completed, total] = value;
  if (typeof completed !== "number" || !Number.isFinite(completed) || completed < 0) throw new Error("Task done[0] must be a non-negative number");
  if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) throw new Error("Task done[1] must be a positive number");
  if (completed > total) throw new Error("Completed units cannot exceed total units");
  return [completed, total];
}

function weightOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error("Task weight must be a positive number");
  return value;
}

/** 解析模型传入的批量 patch；形状错误直接拒绝整批。 */
export function parseTaskPatches(value: unknown, maxTasks: number): TimelineTaskPatch[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("timeline_tasks requires a non-empty tasks array");
  if (value.length > maxTasks) throw new Error(`At most ${maxTasks} task updates per batch`);
  const seen = new Set<string>();
  return value.map((entry, index): TimelineTaskPatch => {
    const raw = recordOf(entry, `tasks[${index}]`);
    for (const key of Object.keys(raw)) {
      if (!TASK_FIELDS.has(key)) throw new Error(`Unknown task field: ${key}`);
    }
    if (typeof raw.id !== "string" || !TASK_ID.test(raw.id)) throw new Error(`tasks[${index}].id is invalid`);
    if (seen.has(raw.id)) throw new Error(`Duplicate task ${raw.id}`);
    seen.add(raw.id);
    const id = raw.id;
    const parent = raw.parent === undefined
      ? undefined
      : raw.parent === null
        ? null
        : typeof raw.parent === "string" && TASK_ID.test(raw.parent)
          ? raw.parent
          : (() => { throw new Error(`${id}.parent is invalid`); })();
    const title = textOf(raw, "title", 120);
    const description = textOf(raw, "description", 320);
    const note = textOf(raw, "note", 400);
    const details = textOf(raw, "details", 4000);
    const status = statusOf(raw.status);
    const done = doneOf(raw.done);
    const weight = weightOf(raw.weight);
    const priority = priorityOf(raw.priority);
    if (raw.subtree !== undefined && typeof raw.subtree !== "boolean") throw new Error("Task subtree must be a boolean");
    return {
      id,
      ...(parent !== undefined ? { parent } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(done !== undefined ? { done } : {}),
      ...(weight !== undefined ? { weight } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(details !== undefined ? { details } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(raw.subtree !== undefined ? { subtree: raw.subtree } : {}),
    };
  });
}

function deriveStatus(patch: TimelineTaskPatch, before: TimelineTask | undefined, done: [number, number]): TimelineTaskStatus {
  if (patch.status !== undefined) {
    if (patch.status === "pending" && done[0] !== 0) throw new Error(`Task ${patch.id}: pending tasks cannot have completed units`);
    return patch.status;
  }
  if (patch.done !== undefined) return done[0] === done[1] ? "done" : done[0] > 0 ? "active" : "pending";
  return before?.status ?? "pending";
}

function requireNote(patch: TimelineTaskPatch, before: TimelineTask | undefined, status: TimelineTaskStatus): void {
  if (!before) {
    if ((status === "blocked" || status === "paused" || status === "retired") && !patch.note?.trim()) {
      throw new Error(`Task ${patch.id} needs a note explaining ${status}`);
    }
    return;
  }
  const changed = patch.status !== undefined
    || patch.done !== undefined
    || (patch.parent !== undefined && patch.parent !== before.parent)
    || (patch.weight !== undefined && patch.weight !== before.weight);
  if (changed && !patch.note?.trim()) throw new Error(`Task ${patch.id} needs a note explaining its change`);
}

function snapshot(task: TimelineTask): Omit<TimelineTaskRevision, "at" | "previousProgress" | "progress"> {
  return { title: task.title, status: task.status, done: [...task.done], weight: task.weight, priority: task.priority, note: task.note };
}

function sameSnapshot(a: TimelineTask, b: TimelineTask): boolean {
  return JSON.stringify(snapshot(a)) === JSON.stringify(snapshot(b));
}

function withHistory(
  tasks: MutableTask[],
  previous: readonly TimelineTask[],
  beforeMeasures: ReadonlyMap<string | null, TimelineMeasure>,
  afterMeasures: ReadonlyMap<string | null, TimelineMeasure>,
  at: string,
): TimelineTask[] {
  const oldById = new Map(previous.map((task) => [task.id, task]));
  return tasks.map((task) => {
    const old = oldById.get(task.id);
    const after = afterMeasures.get(task.id);
    if (old && sameSnapshot(old, task)) return { ...task, history: old.history };
    const revision: TimelineTaskRevision = {
      ...snapshot(task),
      at,
      progress: after?.progress ?? 0,
      previousProgress: beforeMeasures.get(task.id)?.progress ?? null,
    };
    const history = old?.history ?? [];
    return { ...task, history: [...history, revision].slice(-MAX_HISTORY) };
  });
}

/**
 * 原子应用一批任务 patch：先校验形状与父子关系，再写状态，最后推导组进度与历史。
 * 任一失败不改动输入。
 */
export function applyTaskPatches(
  previous: readonly TimelineTask[],
  patches: readonly TimelineTaskPatch[],
  at: string,
  maxTasks: number,
): AppliedTaskTree {
  const tasks = new Map<string, MutableTask>(previous.map((task) => [task.id, { ...task, history: [...task.history] }]));
  const beforeMeasures = measureTree(previous);
  const beforeProgress = treeMeasure(previous).progress;

  for (const patch of patches) {
    const before = tasks.get(patch.id);
    if (!before && !patch.title?.trim()) throw new Error(`New task ${patch.id} requires a title`);
    const done = patch.done ?? before?.done ?? [0, 1] as [number, number];
    const status = deriveStatus(patch, before, done);
    requireNote(patch, before, status);
    if (patch.subtree === true && status !== "retired") throw new Error(`Task ${patch.id}: subtree:true requires status:"retired"`);
    if (!before && patch.subtree === true) throw new Error(`Task ${patch.id}: a new task cannot retire a subtree`);
    if (before?.status === "retired" && patch.status === undefined) throw new Error(`Task ${patch.id}: restoring a retired task needs an explicit status`);
    const weight = patch.weight ?? before?.weight ?? 1;
    const parent = patch.parent === undefined ? (before?.parent ?? null) : patch.parent;
    const task: MutableTask = {
      id: patch.id,
      parent,
      title: patch.title ?? before?.title ?? "",
      description: patch.description ?? before?.description ?? "",
      status,
      done: status === "done" ? [done[1], done[1]] : done,
      weight,
      note: patch.note ?? before?.note ?? "",
      details: patch.details ?? before?.details ?? "",
      priority: patch.priority === undefined ? (before?.priority ?? null) : patch.priority,
      history: before?.history ?? [],
      createdAt: before?.createdAt ?? at,
      updatedAt: at,
    };
    tasks.set(task.id, task);
  }

  if (tasks.size > maxTasks) throw new Error(`At most ${maxTasks} tasks per tree`);

  const byId = new Map([...tasks.values()].map((task) => [task.id, task]));
  for (const task of tasks.values()) {
    if (task.parent !== null && !byId.has(task.parent)) throw new Error(`Unknown parent ${task.parent}`);
    if (task.parent === task.id) throw new Error("Task cannot be its own parent");
  }
  // 环检测：每个任务沿 parent 走到根；路径上重复即环。
  for (const task of tasks.values()) {
    const seen = new Set<string>([task.id]);
    let parent = task.parent;
    while (parent !== null) {
      if (seen.has(parent)) throw new Error("Task tree contains a cycle");
      seen.add(parent);
      parent = byId.get(parent)?.parent ?? null;
    }
  }

  // retire 子树：只有在显式 subtree:true 时向下传播；否则孤立子任务会被下方校验拒绝。
  for (const patch of patches) {
    if (patch.status !== "retired" || patch.subtree !== true) continue;
    for (const task of tasks.values()) {
      let parent = task.parent;
      while (parent !== null) {
        if (parent === patch.id) {
          task.status = "retired";
          task.updatedAt = at;
          break;
        }
        parent = byId.get(parent)?.parent ?? null;
      }
    }
  }

  const hasChildren = new Set<string>();
  for (const task of tasks.values()) {
    if (task.parent !== null && task.status !== "retired") hasChildren.add(task.parent);
  }
  const measures = measureTree([...tasks.values()]);
  for (const task of tasks.values()) {
    if (task.status === "retired") continue;
    if (task.parent !== null && byId.get(task.parent)?.status === "retired") throw new Error(`Task ${task.id}: retire the subtree or move its children`);
    if (!hasChildren.has(task.id)) continue;
    const patched = patches.some((patch) => patch.id === task.id);
    if (patched) {
      const patch = patches.find((item) => item.id === task.id)!;
      if (patch.done !== undefined || patch.status !== undefined) {
        throw new Error(`Group ${task.id} derives progress and status from children; update its leaves instead`);
      }
    }
    const measure = measures.get(task.id);
    task.done = [0, 1];
    if (measure) task.status = measure.status;
  }

  const ordered = [...tasks.values()];
  const afterMeasures = measureTree(ordered);
  const withRevisions = withHistory(ordered, previous, beforeMeasures, afterMeasures, at);
  const afterProgress = treeMeasure(withRevisions).progress;
  const changed = patches.map((patch) => {
    const task = withRevisions.find((item) => item.id === patch.id);
    if (!task) throw new Error(`Task ${patch.id} disappeared`);
    return {
      id: task.id,
      title: task.title,
      status: task.status,
      note: task.note,
      before: beforeMeasures.get(task.id)?.progress ?? 0,
      after: afterMeasures.get(task.id)?.progress ?? 0,
    };
  }).slice(0, 6);
  const receipt: TimelineReceipt = {
    version: 1,
    tree: "",
    title: "",
    at,
    before: beforeProgress,
    after: afterProgress,
    total: withRevisions.length,
    tasks: changed,
  };
  return { tasks: withRevisions, receipt };
}
