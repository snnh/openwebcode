import type { TimelineTask, TimelineTaskStatus } from "./types.js";

/** 分段进度条的四类份额（paused 归入 pending 展示）。 */
interface TimelineProgressParts {
  done: number;
  active: number;
  pending: number;
  blocked: number;
}

export interface TimelineMeasure {
  /** 0..1；未全部完成时最多 0.9999，避免显示 100% 但仍有未完成项。 */
  progress: number;
  status: TimelineTaskStatus;
  parts: TimelineProgressParts;
}

function emptyParts(): TimelineProgressParts {
  return { done: 0, active: 0, pending: 0, blocked: 0 };
}

/** 未完成部分的展示状态：active/blocked 保留，paused/pending 归入 pending。 */
function remainderState(status: TimelineTaskStatus): "active" | "pending" | "blocked" {
  return status === "active" || status === "blocked" ? status : "pending";
}

function leafMeasure(task: TimelineTask): TimelineMeasure {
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

/**
 * 计算整棵任务树的进度（组任务按同级最大权重归一化，子任务均分父任务份额）。
 *
 * 返回 Map 包含每个任务 id 与虚拟根 null 的度量；retired 任务不参与计算。
 */
export function measureTree(tasks: readonly TimelineTask[]): Map<string | null, TimelineMeasure> {
  const children = new Map<string | null, TimelineTask[]>();
  for (const task of tasks) {
    if (task.status === "retired") continue;
    const siblings = children.get(task.parent);
    if (siblings) siblings.push(task);
    else children.set(task.parent, [task]);
  }
  const result = new Map<string | null, TimelineMeasure>();

  const visit = (id: string | null): TimelineMeasure | undefined => {
    const rows = children.get(id);
    if (rows === undefined || rows.length === 0) return undefined;
    const values = rows.map((task) => {
      const child = visit(task.id) ?? leafMeasure(task);
      result.set(task.id, child);
      return { task, measure: child };
    });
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
      parts.blocked += share * measure.parts.blocked;
    }
    // 完成份额用 group progress 对齐封顶；其余三类按原比例缩放到 1-progress。
    parts.done = progress;
    const rest = parts.active + parts.pending + parts.blocked;
    if (rest > 0) {
      const scale = (1 - progress) / rest;
      parts.active *= scale;
      parts.pending *= scale;
      parts.blocked *= scale;
    } else if (progress < 1) {
      parts[remainderState(status)] = 1 - progress;
    }
    const measure: TimelineMeasure = { progress, status, parts };
    result.set(id, measure);
    return measure;
  };

  visit(null);
  return result;
}

/** 整棵树的总体进度；空树返回 0 / pending。 */
export function treeMeasure(tasks: readonly TimelineTask[]): TimelineMeasure {
  return measureTree(tasks).get(null) ?? { progress: 0, status: "pending", parts: emptyParts() };
}
