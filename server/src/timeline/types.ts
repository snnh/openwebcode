/**
 * Timeline 任务树的数据契约。
 *
 * 语义对齐 DSH Timeline：任务树按权重计算进度，组任务的状态/进度由子任务推导；
 * 存储按 OWC 的会话侧文件（timeline.json）简化，不引入事件溯源。
 */

export const TIMELINE_STATUSES = ["pending", "active", "paused", "blocked", "done", "retired"] as const;
export type TimelineTaskStatus = (typeof TIMELINE_STATUSES)[number];

export const TIMELINE_PRIORITIES = ["P0", "P1", "P2", "P3"] as const;
export type TimelinePriority = (typeof TIMELINE_PRIORITIES)[number];

/** 单条任务修订（有界，最多保留 100 条）。 */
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
  /** [已完成, 总量]；组任务的 done 固定为 [0, 1]，进度由子任务推导。 */
  done: [number, number];
  /** 同级相对工作量；组任务的权重覆盖整组。 */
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

/** 会话级 Timeline 投影：任务树、报告与讨论。 */
export interface TimelineView {
  version: 1;
  trees: TimelineTree[];
  activeTreeId?: string;
  /** 有界报告历史；旧文件缺省时按空数组处理。 */
  reports?: TimelineReport[];
  /** 有界任务评论/Agent 回复；旧文件缺省时按空数组处理。 */
  annotations?: TimelineAnnotation[];
  updatedAt: string;
}

export interface TimelineReportModel {
  readonly configured: boolean;
  complete(input: { system: string; prompt: string; maxTokens: number }): Promise<{ text: string }>;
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

/** 一次 Timeline 报告（手动或 run 结束后自动生成）。 */
export interface TimelineReport {
  id: string;
  treeId: string;
  treeTitle: string;
  createdAt: string;
  trigger: "manual" | "timer";
  summary: string;
  stats: TimelineReportStats;
}

/** 工具结果附带的对话内进度卡数据（持久化在 tool_result.timeline 中）。 */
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

export interface TimelineToolOutcome {
  content: string;
  receipt?: TimelineReceipt;
}

export interface TimelineConfig {
  /** Timeline 启用时是否保留 todo_write；默认 false（由 Timeline 替代 Todo）。 */
  allowTodo: boolean;
  /** 连续多少次 agent 迭代没有成功更新任务后提醒。 */
  reminderIterations: number;
  maxTasks: number;
  maxTrees: number;
  progressDecimals: number;
  /** 首个任务树出现时是否自动打开底部时间线面板。 */
  autoOpenPanel: boolean;
  /** 手动/定时报告的最大输出 tokens。 */
  reportMaxTokens: number;
  /** 运行结束后的自动报告节流（分钟）；0 = 关闭。 */
  reportIntervalMinutes: number;
}

const DEFAULT_TIMELINE_CONFIG: TimelineConfig = {
  allowTodo: false,
  reminderIterations: 24,
  maxTasks: 500,
  maxTrees: 30,
  progressDecimals: 2,
  autoOpenPanel: true,
  reportMaxTokens: 1200,
  reportIntervalMinutes: 0,
};

function boolValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function intValue(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** 扩展配置来自可编辑 JSON：逐项夹取，坏值回落默认。 */
export function readTimelineConfig(raw: Record<string, unknown> | undefined): TimelineConfig {
  return {
    allowTodo: boolValue(raw?.allowTodo, DEFAULT_TIMELINE_CONFIG.allowTodo),
    reminderIterations: intValue(raw?.reminderIterations, DEFAULT_TIMELINE_CONFIG.reminderIterations, 1, 1000),
    maxTasks: intValue(raw?.maxTasks, DEFAULT_TIMELINE_CONFIG.maxTasks, 1, 1000),
    maxTrees: intValue(raw?.maxTrees, DEFAULT_TIMELINE_CONFIG.maxTrees, 1, 100),
    progressDecimals: intValue(raw?.progressDecimals, DEFAULT_TIMELINE_CONFIG.progressDecimals, 0, 3),
    autoOpenPanel: boolValue(raw?.autoOpenPanel, DEFAULT_TIMELINE_CONFIG.autoOpenPanel),
    reportMaxTokens: intValue(raw?.reportMaxTokens, DEFAULT_TIMELINE_CONFIG.reportMaxTokens, 256, 4096),
    reportIntervalMinutes: intValue(raw?.reportIntervalMinutes, DEFAULT_TIMELINE_CONFIG.reportIntervalMinutes, 0, 1440),
  };
}

/** GET/POST 接口返回的统一投影。 */
export interface TimelineActionResponse {
  view: TimelineView;
  treeId?: string;
  taskId?: string;
  report?: TimelineReport;
  annotation?: TimelineAnnotation;
}

/** 用户动作（不包含 Agent 工具写入；工具直接走 TimelineService）。 */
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
