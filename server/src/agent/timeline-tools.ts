import type { ProviderTool } from "../providers/provider.js";
import { TIMELINE_PRIORITIES, TIMELINE_STATUSES } from "../timeline/types.js";

const TASK_INPUT = {
  type: "object",
  properties: {
    id: { type: "string", description: "Stable task id within this tree, 1–80 characters (for example check-save). Reuse it for updates." },
    parent: { type: ["string", "null"], description: "Parent task id. Omit for a new root or to keep the parent on update; use null to move to the root." },
    title: { type: "string", description: "Required for new tasks: 1–120 characters. Optional for updates." },
    description: { type: "string", description: "Task scope, at most 320 characters." },
    status: { type: "string", enum: [...TIMELINE_STATUSES], description: "Leaf state. pending = not started, active = in progress, paused = deferred, blocked = waiting for a dependency, retired = removed. For groups omit status and update their leaves." },
    done: { type: "array", items: { type: "number" }, description: "Leaf only: [completed, total], 0 ≤ completed ≤ total and total > 0. If status is omitted, this sets pending, active, or done." },
    weight: { type: "number", description: "Relative effort among siblings, including top-level tasks. Positive number; new tasks default to 1." },
    priority: { type: ["string", "null"], enum: [...TIMELINE_PRIORITIES, null], description: "Optional priority for scheduling: P0 highest through P3 lowest; null clears it. timeline_pull sorts by priority." },
    note: { type: "string", description: "Brief result or reason, at most 400 characters. Required when changing status, done, parent, or weight on an existing task, and when entering paused/blocked/retired." },
    details: { type: "string", description: "Explain the result, evidence, limits, and impact in 2–4 sentences, at most 4000 characters." },
    subtree: { type: "boolean", description: "With status retired, retire all descendants too. Omit for other updates." },
  },
  required: ["id"],
  additionalProperties: false,
} as const;

const TIMELINE_TREE_TOOL: ProviderTool = {
  name: "timeline_tree",
  description: "Start a new task tree for the current goal, select an existing tree, or update its title/description. Add or update tasks with timeline_tasks. Use a tree for multi-step work; it persists across turns and survives restarts.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["start", "select", "update"] },
      id: { type: "string", description: "Existing tree id (required for select/update)." },
      title: { type: "string", description: "For start/update: short goal label, 2–5 words, at most 120 characters." },
      description: { type: "string", description: "For start/update: optional purpose, at most 320 characters." },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

const TIMELINE_TASKS_TOOL: ProviderTool = {
  name: "timeline_tasks",
  description: "Atomically create or update tasks in one tree. New tasks need id and title; updates need id plus changed fields. Groups derive status and progress from their leaves, so update leaves only. Omitted tasks and fields stay unchanged. Every state change needs a short note.",
  inputSchema: {
    type: "object",
    properties: {
      tree: { type: "string", description: "Existing tree id; defaults to the selected tree. The write selects this tree." },
      tasks: { type: "array", items: TASK_INPUT, minItems: 1, description: "Non-empty batch of task patches." },
    },
    required: ["tasks"],
    additionalProperties: false,
  },
};

const TIMELINE_REPLY_TOOL: ProviderTool = {
  name: "timeline_reply",
  description: "Reply to user comments on the active task tree, optionally attaching the reply to a task and resolving comment ids. Use this when the user leaves feedback in the Timeline panel; do not use it for progress updates (timeline_tasks).",
  inputSchema: {
    type: "object",
    properties: {
      body: { type: "string", description: "Reply text, 1–2000 characters." },
      tree: { type: "string", description: "Existing tree id; defaults to the selected tree." },
      task: { type: "string", description: "Optional task id the reply is attached to." },
      resolves: {
        type: "array",
        items: { type: "string" },
        description: "Optional user comment ids addressed by this reply.",
      },
    },
    required: ["body"],
    additionalProperties: false,
  },
};

const TIMELINE_PULL_TOOL: ProviderTool = {
  name: "timeline_pull",
  description: "Check what remains before closing the current goal. Returns active or pending leaves in priority order; if none are runnable, returns blocked leaves. Paused tasks are counted but not suggested.",
  inputSchema: {
    type: "object",
    properties: {
      tree: { type: "string", description: "Existing tree id; defaults to the selected tree. Does not change the selection." },
      limit: { type: "integer", description: "Maximum suggestions, 1–50. Default 12." },
    },
    additionalProperties: false,
  },
};

const TIMELINE_READ_TOOL: ProviderTool = {
  name: "timeline_read",
  description: "Read the selected task tree, leaf progress, and up to 100 tasks. Filter by task status to inspect unfinished work. Use timeline_pull when deciding what to do next.",
  inputSchema: {
    type: "object",
    properties: {
      tree: { type: "string", description: "Optional existing tree id to inspect without selecting it." },
      task: { type: "string", description: "Optional task id to focus the response." },
      status: { type: "string", enum: ["unfinished", ...TIMELINE_STATUSES], description: "Optional leaf status filter; unfinished includes pending, active, paused, and blocked." },
      limit: { type: "integer", description: "Maximum tasks to return, 1–100. Default 100." },
    },
    additionalProperties: false,
  },
};

export const TIMELINE_TOOLS: readonly ProviderTool[] = [
  TIMELINE_TREE_TOOL,
  TIMELINE_TASKS_TOOL,
  TIMELINE_PULL_TOOL,
  TIMELINE_READ_TOOL,
  TIMELINE_REPLY_TOOL,
];

export const TIMELINE_TOOL_NAMES: ReadonlySet<string> = new Set(TIMELINE_TOOLS.map((tool) => tool.name));

export const TIMELINE_PROMPT_SECTION = [
  "## Timeline",
  "For multi-step work, start a task tree with timeline_tree, add tasks with timeline_tasks, and use timeline_pull/read to choose the next task.",
  "Keep group tasks as containers: update leaf status and progress; groups derive their state. Every state change needs a short note, and exactly one leaf should normally be active at a time.",
  "Keep the plan current as work completes, gets blocked, or is no longer needed. The plan is session state and persists across turns and restarts.\nWhen the Timeline panel shows open user comments, reply with timeline_reply and resolve comments once addressed.",
].join("\n");
