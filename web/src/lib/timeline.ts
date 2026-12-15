import type { TimelineTask, TimelineTaskStatus, TimelineTree, TimelineView } from "./contracts";

interface TimelineProgressParts {
  done: number;
  active: number;
  pending: number;
  paused: number;
  blocked: number;
}

export interface TimelineProgress {
  progress: number;
  status: TimelineTaskStatus;
  parts: TimelineProgressParts;
}

function emptyParts(): TimelineProgressParts {
  return { done: 0, active: 0, pending: 0, paused: 0, blocked: 0 };
}

function remainderState(status: TimelineTaskStatus): "active" | "pending" | "paused" | "blocked" {
  return status === "active" || status === "blocked" || status === "paused" ? status : "pending";
}

function leafProgress(task: TimelineTask): TimelineProgress {
  const total = task.done[1];
  const raw = task.status === "done" ? 1 : total > 0 ? task.done[0] / total : 0;
  const progress = Math.min(1, Math.max(0, raw));
  const parts = emptyParts();
  parts.done = progress;
  parts[remainderState(task.status)] = 1 - progress;
  return { progress, status: task.status, parts };
}

function groupStatus(statuses: readonly TimelineTaskStatus[]): TimelineTaskStatus {
  if (statuses.length > 0 && statuses.every((status) => status === "done")) return "done";
  if (statuses.includes("active")) return "active";
  if (statuses.includes("blocked")) return "blocked";
  if (statuses.includes("paused")) return "paused";
  return "pending";
}

/** 与 server/timeline/progress.ts 同口径：组任务按同级最大权重归一化。 */
export function measureTimelineTree(tasks: readonly TimelineTask[]): TimelineProgress {
  const children = new Map<string | null, TimelineTask[]>();
  for (const task of tasks) {
    if (task.status === "retired") continue;
    const siblings = children.get(task.parent);
    if (siblings) siblings.push(task);
    else children.set(task.parent, [task]);
  }
  const visit = (id: string | null): TimelineProgress | undefined => {
    const rows = children.get(id);
    if (!rows || rows.length === 0) return undefined;
    const values = rows.map((task) => ({ task, measure: visit(task.id) ?? leafProgress(task) }));
    const maxWeight = Math.max(...rows.map((task) => Math.max(0.000001, task.weight)));
    const total = values.reduce((sum, { task }) => sum + Math.max(0.000001, task.weight) / maxWeight, 0);
    const status = groupStatus(values.map(({ measure }) => measure.status));
    const progress = status === "done"
      ? 1
      : Math.min(0.9999, values.reduce((sum, { task, measure }) => sum + (Math.max(0.000001, task.weight) / maxWeight) * measure.progress, 0) / total);
    const parts = emptyParts();
    for (const { task, measure } of values) {
      const share = Math.max(0.000001, task.weight) / maxWeight / total;
      parts.done += share * measure.parts.done;
      parts.active += share * measure.parts.active;
      parts.pending += share * measure.parts.pending;
      parts.paused += share * measure.parts.paused;
      parts.blocked += share * measure.parts.blocked;
    }
    parts.done = progress;
    const rest = parts.active + parts.pending + parts.paused + parts.blocked;
    if (rest > 0) {
      const scale = (1 - progress) / rest;
      parts.active *= scale;
      parts.pending *= scale;
      parts.paused *= scale;
      parts.blocked *= scale;
    } else if (progress < 1) {
      parts[remainderState(status)] = 1 - progress;
    }
    return { progress, status, parts };
  };
  return visit(null) ?? { progress: 0, status: "pending", parts: emptyParts() };
}

export function activeTimelineTree(view: TimelineView | undefined): TimelineTree | undefined {
  return view?.activeTreeId ? view.trees.find((tree) => tree.id === view.activeTreeId) : undefined;
}

/** 任务在当前树中的层级（根任务 0）；用于面板缩进。 */
export function timelineTaskDepth(task: TimelineTask, tasks: readonly TimelineTask[]): number {
  const byId = new Map(tasks.map((item) => [item.id, item]));
  let depth = 0;
  let parent = task.parent;
  const seen = new Set<string>([task.id]);
  while (parent !== null && depth < 32) {
    if (seen.has(parent)) break;
    seen.add(parent);
    const next = byId.get(parent);
    if (!next) break;
    depth += 1;
    parent = next.parent;
  }
  return depth;
}

/** 当前可执行的叶子（不含组任务、done、retired）；按 active 优先。 */
export function timelineOpenLeaves(tree: TimelineTree): TimelineTask[] {
  const parents = new Set(tree.tasks.filter((task) => task.status !== "retired" && task.parent !== null).map((task) => task.parent!));
  return tree.tasks
    .filter((task) => task.status !== "done" && task.status !== "retired" && !parents.has(task.id))
    .sort((a, b) => Number(b.status === "active") - Number(a.status === "active"));
}

/** 统一进度百分比展示：小数位遵循 timeline 扩展的 progressDecimals（0–3，默认 2）。 */
export function formatTimelinePercent(value: number, decimals = 2): string {
  const digits = Math.max(0, Math.min(3, Number.isFinite(decimals) ? decimals : 2));
  return `${(value * 100).toFixed(digits)}%`;
}

/** 缺失/损坏的秒级时间（服务端 1970 兜底）显示为「未知」，不展示 1970 日期。 */
export function isUnknownTimelineTime(value: string | undefined): boolean {
  if (!value) return true;
  const ms = Date.parse(value);
  return !Number.isFinite(ms) || new Date(ms).getUTCFullYear() <= 1970;
}
