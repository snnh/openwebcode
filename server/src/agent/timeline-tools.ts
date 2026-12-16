import type { ProviderTool } from "../providers/provider.js";
import { TIMELINE_PRIORITIES, TIMELINE_STATUSES } from "../timeline/types.js";

const TASK_INPUT = {
  type: "object",
  properties: {
    id: { type: "string", description: "Stable task id within this tree, 1–80 characters: letters, digits, '.', '_', ':', or '-' (for example check-save). Reuse the same id to update the task." },
    parent: { type: ["string", "null"], description: "Parent task id. Omit for a new root or to keep the parent on update; use null to move the task to the root. A task without an explicit priority inherits it from its nearest ancestor." },
    title: { type: "string", description: "Required for new tasks: 1–120 characters. Optional on update." },
    description: { type: "string", description: "Task scope and completion criteria, at most 320 characters." },
    status: { type: "string", enum: [...TIMELINE_STATUSES], description: "Leaf state: pending = not started, active = in progress, paused = deferred, blocked = waiting on a dependency, retired = removed. Groups derive status from leaves, so omit status on groups." },
    done: { type: "array", items: { type: "number" }, description: "Leaf only: [completed, total], 0 ≤ completed ≤ total and total > 0. If status is omitted, this sets pending, active, or done." },
    weight: { type: "number", description: "Relative effort among siblings and top-level tasks. Positive number; new tasks default to 1." },
    priority: { type: ["string", "null"], enum: [...TIMELINE_PRIORITIES, null], description: "Scheduling priority: P0 highest through P3 lowest; null clears the explicit priority. Tasks without one inherit from their nearest ancestor with a priority. timeline_pull sorts by effective priority." },
    note: { type: "string", description: "Brief result or reason, at most 400 characters. Required when changing status, done, parent, or weight on an existing task, and when entering paused, blocked, or retired." },
    details: { type: "string", description: "Explain the result, evidence, limits, and impact in 2–4 sentences, at most 4000 characters." },
    subtree: { type: "boolean", description: "With status retired, retire all descendants too. Omit for other updates." },
  },
  required: ["id"],
  additionalProperties: false,
} as const;

const TIMELINE_TREE_TOOL: ProviderTool = {
  name: "timeline_tree",
  description: "Start a new task tree for the current goal, select an existing tree, or update its title/description. Starting or updating selects the tree; tasks live under the selected tree and persist across turns and restarts.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["start", "select", "update"], description: "start creates and selects a new tree; select switches the active tree; update edits title/description and selects that tree." },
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
  description: "Atomically create or update tasks in one tree. Batch parent and child tasks together; new tasks need id and title, while updates need id plus changed fields. Omitted tasks and fields stay unchanged, and a successful write selects the target tree. Groups derive status and progress from leaves, so update leaves only. Every state change needs a short note; use details for evidence and impact.",
  inputSchema: {
    type: "object",
    properties: {
      tree: { type: "string", description: "Existing tree id; defaults to the selected tree. The write selects this tree." },
      tasks: { type: "array", items: TASK_INPUT, minItems: 1, description: "Non-empty batch of task patches; all patches apply atomically or none do." },
    },
    required: ["tasks"],
    additionalProperties: false,
  },
};

const TIMELINE_REPLY_TOOL: ProviderTool = {
  name: "timeline_reply",
  description: "Reply to user comments on a task tree, optionally attaching the reply to a task and resolving the comment ids you addressed. Use this for feedback in the Timeline panel; use timeline_tasks for progress updates.",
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
  description: "Check what remains before closing the current goal or choosing the next unit. Returns runnable active/pending leaves sorted by effective priority (explicit priority inherited from ancestors), falling back to blocked leaves for a recheck. Paused tasks are counted but not suggested. Call again before the final answer.",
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
  description: "Read a task tree, its leaf progress, and up to 100 tasks. Use task to focus one task, status to filter unfinished leaves, or report/annotation to read a single item; tasks include effective priorities and open-comment counts. Use timeline_pull to decide what to do next.",
  inputSchema: {
    type: "object",
    properties: {
      tree: { type: "string", description: "Optional existing tree id to inspect without selecting it." },
      task: { type: "string", description: "Optional task id to focus the response." },
      status: { type: "string", enum: ["unfinished", ...TIMELINE_STATUSES], description: "Optional leaf status filter; unfinished includes pending, active, paused, and blocked." },
      report: { type: "string", description: "Optional Timeline report id to read in full; cannot be combined with task/status/annotation." },
      annotation: { type: "string", description: "Optional comment/annotation id to read with its task and tree context; cannot be combined with task/status/report." },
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
  "Use the timeline task tree as shared, durable session state for multi-step work. Start or select one tree per goal with timeline_tree, batch task creates/updates with timeline_tasks, and use timeline_pull/timeline_read to plan and choose the next leaf.",
  "Keep group tasks as containers: update leaf status, progress, weight, and priority; groups derive status and progress from leaves. Exactly one leaf should normally be active. Every state change needs a short note; put evidence, limits, and impact in details, and update the plan promptly when work completes, blocks, pauses, or is no longer needed.",
  "New task ids are 1–80 characters (letters, digits, '.', '_', ':', '-'); reuse the same id to update a task. Batch a new parent with its children. Priority runs P0 (highest) through P3 (lowest); a task without a priority inherits it from its nearest ancestor with one.",
  "Mark a leaf blocked only when it is waiting on a concrete dependency; difficulty, uncertainty, or remaining work is not blocked.",
  "Before your final answer, call timeline_pull and do not claim completion while runnable work remains. If it returns recheck-blocked, recheck dependencies before choosing more work. Only restore paused tasks when the user asks.",
  "When the Timeline panel shows open user comments, call timeline_read annotation=<id> for full text if needed, then reply with timeline_reply and resolve the comment ids you addressed.",
  "When delegating work to subagents, record the task first and pass the tree/task ids, scope, and completion criteria; reconcile the result with timeline_tasks afterward.",
].join("\n");
