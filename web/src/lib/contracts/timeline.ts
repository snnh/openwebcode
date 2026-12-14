/** Timeline 任务树契约（与 server/src/timeline/types.ts 对齐）。 */

export type TimelineTaskStatus = "pending" | "active" | "paused" | "blocked" | "done" | "retired";
export type TimelinePriority = "P0" | "P1" | "P2" | "P3";

export interface TimelineTaskRevision {
  at: string;
  title: string;
  status: TimelineTaskStatus;
  done: [number, number];
  weight: number;
  priority: TimelinePriority | null;
  note: string;
  progress: number;
  previousProgress: number | null;
}

export interface TimelineTask {
  id: string;
  parent: string | null;
  title: string;
  description: string;
  status: TimelineTaskStatus;
  done: [number, number];
  weight: number;
  note: string;
  details: string;
  priority: TimelinePriority | null;
  history: TimelineTaskRevision[];
  createdAt: string;
  updatedAt: string;
}

export interface TimelineTree {
  id: string;
  title: string;
  description: string;
  tasks: TimelineTask[];
  createdAt: string;
  lastTaskUpdate?: string;
}

export interface TimelineAnnotation {
  id: string;
  treeId: string;
  taskId: string | null;
  body: string;
  author: "user" | "agent";
  createdAt: string;
  resolved: boolean;
}

export interface TimelineReportStats {
  total: number;
  done: number;
  active: number;
  pending: number;
  paused: number;
  blocked: number;
  progress: number;
}

export interface TimelineReport {
  id: string;
  treeId: string;
  treeTitle: string;
  createdAt: string;
  trigger: "manual" | "timer";
  summary: string;
  stats: TimelineReportStats;
}

export interface TimelineView {
  version: 1;
  trees: TimelineTree[];
  activeTreeId?: string;
  reports?: TimelineReport[];
  annotations?: TimelineAnnotation[];
  updatedAt: string;
}

interface TimelineReceiptTask {
  id: string;
  title: string;
  status: TimelineTaskStatus;
  note: string;
  before: number;
  after: number;
}

export interface TimelineReceipt {
  version: 1;
  tree: string;
  title: string;
  at: string;
  before: number;
  after: number;
  total: number;
  tasks: TimelineReceiptTask[];
}

export interface TimelineActionResponse {
  view: TimelineView;
  treeId?: string;
  taskId?: string;
  report?: TimelineReport;
  annotation?: TimelineAnnotation;
}

export type TimelineAction =
  | { action: "create"; title: string; description?: string }
  | { action: "select"; treeId: string }
  | { action: "remove"; treeId: string }
  | { action: "report"; treeId?: string }
  | { action: "annotate"; treeId?: string; taskId?: string; body: string }
  | { action: "resolve"; annotationId: string; resolved: boolean }
  | { action: "addTask"; treeId?: string; title: string; parent?: string | null; priority?: TimelinePriority | null; weight?: number }
  | { action: "updateTask"; treeId?: string; taskId: string; title?: string; status?: TimelineTaskStatus; priority?: TimelinePriority | null; weight?: number; note?: string }
  | { action: "retireTask"; treeId?: string; taskId: string; note?: string }
  | { action: "updateTree"; treeId?: string; title?: string; description?: string };
