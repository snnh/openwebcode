import type { ProviderTool } from "../providers/provider.js";
import type { ActiveToolShaping } from "../extensions/extension-manager.js";
import type { PythonEnv } from "../sessions/types.js";
import type { ResolvedShell } from "./shell-detect.js";

/** 子代理工具名：v1.9 由 spawn_task 重命名而来。旧名仅用于旧会话配置/旧历史兼容匹配，不再注入提示词。 */
export const SUBAGENT_TOOL = "subagent";
export const SUBAGENT_LEGACY_NAME = "spawn_task";

/** 新旧子代理工具名等价判定（toolsAllow/toolsDeny/权限类别/别名匹配/执行器分发共用）。 */
export function isSubagentToolName(name: string): boolean {
  return name === SUBAGENT_TOOL || name === SUBAGENT_LEGACY_NAME;
}

/**
 * 主循环与子代理共用的内置工具 schema（单一来源，避免两处字面量漂移）。
 * 子代理（sub-agent.ts）按内置名过滤本表生成自己的工具集；执行/权限始终在 agent-runner。
 */
export function bashTool(backgroundTasksEnabled: boolean, shell: ResolvedShell, pythonEnv: PythonEnv = "global", platform: NodeJS.Platform = process.platform): ProviderTool {
  const osName = platform === "win32" ? "Windows" : platform === "darwin" ? "macOS" : "Linux";
  let shellGuidance: string;
  switch (shell.kind) {
    case "pwsh":
      shellGuidance = `Commands run under PowerShell 7 (pwsh) on ${osName}: use PowerShell syntax and cmdlets (for example Get-ChildItem, Get-Content, Get-Command, and ;). `;
      break;
    case "git-bash":
      shellGuidance = "Commands run under Git Bash (MSYS) on Windows: use POSIX shell syntax, and Unix utilities (ls, grep, sed, cat; find is Unix find) are available. " +
        "Use forward slashes in paths (C:/work or /c/work); backslash Windows paths must be quoted. Native Windows programs remain available on PATH. ";
      break;
    case "cmd":
      shellGuidance = "On Windows sandbox sessions commands run under cmd.exe: use cmd syntax (for example dir, type, where, and &&), and do not use PowerShell cmdlets or POSIX commands unless explicitly invoking an available shell. " +
        "Prefer findstr over find, and note that tools sharing names with POSIX utilities (find, sort) may come from MSYS/Git installations with different semantics. ";
      break;
    case "bash":
      shellGuidance = `Commands run under bash on ${osName}: use POSIX shell syntax and standard Unix utilities (ls, grep, sed, find). `;
      break;
    default:
      shellGuidance = `Commands run under ${shell.executable} on ${osName}: use POSIX sh syntax and standard Unix utilities. `;
      break;
  }
  const envGuidance = pythonEnv === "global"
    ? "Python and Node.js run from the host environment. "
    : "Python runs in an isolated uv-managed virtual environment that is created on demand (its directory is prepended to PATH); install packages with 'uv pip install'. Node.js still uses the host environment. ";
  return {
    name: "bash",
    description: "Execute a shell command in the session workspace. Call this when command-line execution is required (build, test, package managers, git, running programs). " +
      "For reading, writing, editing, listing or searching files, prefer the dedicated file tools (read_file/write_file/edit_file/glob/grep) over shell equivalents: " +
      "they return structured results and do not depend on shell quirks. " +
      "Some commands may be unavailable when the session sandbox is enabled; prefer paths inside the workspace. " +
      "A non-zero exit code is a normal signal, not a tool failure: read the stderr/stdout in the result and adjust the command instead of retrying it unchanged. " +
      "The shell is persistent: the working directory and environment variables set by one call carry over to later calls in the same session. " + shellGuidance + envGuidance +
      (backgroundTasksEnabled
        ? " Set run_in_background=true to run the command asynchronously; the agent loop continues immediately and you can check " +
          "the result later with task_output (or wait with block=true)."
        : ""),
    inputSchema: {
      type: "object",
      properties: {
        cmd: { type: "string" },
        ...(backgroundTasksEnabled
          ? { run_in_background: { type: "boolean", description: "Run the command in the background and return immediately." } }
          : {}),
      },
      required: ["cmd"],
      additionalProperties: false,
    },
  };
}

export const READ_ATTACHMENT_TOOL: ProviderTool = {
  name: "read_attachment",
  description:
    "Read a staged in-memory attachment (image/file) from this session by attachmentId. Text attachments support offset/limit paging; image attachments are returned as image content.",
  inputSchema: {
    type: "object",
    properties: {
      attachmentId: { type: "string", description: "Staged attachment id (att-...) from the attachment notice in the conversation." },
      offset: { type: "integer", minimum: 0, description: "Text offset in characters (default 0)." },
      limit: { type: "integer", minimum: 1, maximum: 32000, description: "Maximum characters to return (default 8000, max 32000)." },
    },
    required: ["attachmentId"],
    additionalProperties: false,
  },
};

export const READ_ARTIFACT_TOOL: ProviderTool = {
  name: "read_artifact",
  description: "Read a bounded slice of a tool-output artifact when an evicted or truncated result points to an artifact ID.",
  inputSchema: {
    type: "object",
    properties: {
      artifactId: { type: "string" },
      offset: { type: "integer" },
      limit: { type: "integer" },
    },
    required: ["artifactId", "offset", "limit"],
    additionalProperties: false,
  },
};

/** 文件工具的 path 参数：模型可传相对会话根的路径或根内绝对路径（含 .、..
 * 点分量与两种分隔符），归一化与路径策略校验全部由执行层（core C）完成，
 * 模型无需自行解析或判断权限。 */
const PATH_SCHEMA = {
  type: "string",
  description: "Workspace path: relative to the session root, or absolute inside it (dot segments and either separator accepted). Normalization and path policy are enforced by the executor; pass the path as-is.",
} as const;

/** glob/grep 的 path：可选，缺省从会话根开始。 */
const OPTIONAL_PATH_SCHEMA = {
  type: "string",
  description: "Start directory inside the workspace; omit to use the session root.",
} as const;

export const FILE_TOOLS: ProviderTool[] = [
  { name: "read_file", description: "Read UTF-8 lines from a workspace file. offset is the 1-based line to start at (default 1) and limit the number of lines; long or binary content is truncated into an artifact reference readable with read_artifact.", inputSchema: { type: "object", properties: { path: PATH_SCHEMA, offset: { type: "integer" }, limit: { type: "integer" } }, required: ["path"], additionalProperties: false } },
  { name: "write_file", description: "Atomically write a UTF-8 workspace file.", inputSchema: { type: "object", properties: { path: PATH_SCHEMA, content: { type: "string" }, createDirs: { type: "boolean" } }, required: ["path", "content"], additionalProperties: false } },
  { name: "edit_file", description: "Replace exact text in a UTF-8 workspace file. oldText must match byte-for-byte (including indentation and line endings) and occur exactly once unless replaceAll=true; include enough context to make it unique.", inputSchema: { type: "object", properties: { path: PATH_SCHEMA, oldText: { type: "string" }, newText: { type: "string" }, replaceAll: { type: "boolean" } }, required: ["path", "oldText", "newText"], additionalProperties: false } },
  { name: "glob", description: "List workspace files matching a wildcard pattern (* within one level, ** spans levels, e.g. \"**/*.ts\" or \"src/*.json\"). Returns matching paths, newest first.", inputSchema: { type: "object", properties: { path: OPTIONAL_PATH_SCHEMA, pattern: { type: "string", description: "Wildcard pattern, e.g. \"**/*.py\" or \"*\" (top level only)." } }, required: ["pattern"], additionalProperties: false } },
  { name: "grep", description: "Recursively search UTF-8 workspace files for literal text (not regex). Returns matching lines with file:line locations; for symbol-level queries use code_search.", inputSchema: { type: "object", properties: { path: OPTIONAL_PATH_SCHEMA, pattern: { type: "string", description: "Literal text to search for." } }, required: ["pattern"], additionalProperties: false } },
];

export const REPO_MAP_TOOL: ProviderTool = {
  name: "repo_map",
  description:
    "Summarize the workspace repository structure as a bounded directory tree plus key-file hints, " +
    "fit within a token budget (default 2048). Read-only; truncated output is annotated as such.",
  inputSchema: {
    type: "object",
    properties: { budget: { type: "integer", minimum: 64, description: "Token budget for the map; defaults to the session repo map budget (2048)." } },
    additionalProperties: false,
  },
};

export const CODE_SEARCH_TOOL: ProviderTool = {
  name: "code_search",
  description:
    "Search the workspace symbol index with a fuzzy symbol-name query and optional kind filter " +
    "(function/method/class/interface/type/struct/enum/trait/impl/constant). Returns definition " +
    "locations (file:line) with signature summaries. Read-only. If the index is unavailable, " +
    "fall back to grep/glob; rebuilding is an explicit user action, do not retry in a loop.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Symbol name to fuzzy-match (exact > prefix > substring > subsequence)." },
      kind: { type: "string", description: "Optional symbol kind filter, e.g. function, class, method." },
      limit: { type: "integer", minimum: 1, maximum: 200, description: "Max results; default 50." },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

export const TEST_RUNNER_TOOL: ProviderTool = {
  name: "test_runner",
  description:
    "Run the project test suite and return a bounded failure summary. The test command is auto-detected; " +
    "pass command to override. Output is parsed into structured diagnostics: at most 20 failures are returned inline, " +
    "and full diagnostics are persisted to a session diagnostics artifact referenced in the result.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "Optional custom test command overriding auto-detection." },
    },
    additionalProperties: false,
  },
};

export const ASK_USER_TOOL: ProviderTool = {
  name: "ask_user",
  description:
    "Ask the user 1-4 structured questions mid-run and wait for the answers. Use when a decision or missing detail " +
    "materially changes the work and cannot be discovered from the code or context; ask in one call instead of repeating " +
    "the question in prose. For choice questions, list your recommended option first and append \"(Recommended)\" to its " +
    "label, and explain trade-offs in option descriptions. Select questions require 2-4 distinct options and automatically " +
    "gain an extra \"其他\" (Other) free-text option. Users may skip a question: a skipped answer is not approval or consent. " +
    "The tool result lists each question's id, type, normalized answer/selected labels, and skipped flag.",
  inputSchema: {
    type: "object",
    properties: {
      questions: {
        type: "array",
        minItems: 1,
        maxItems: 4,
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Optional stable question id (1-80 characters: letters, digits, '.', '_', ':', '-'; unique within this call); generated when omitted and echoed in the result." },
            question: { type: "string", description: "The question to ask, at most 2000 characters." },
            header: { type: "string", description: "Short label shown on the question card, at most 80 characters." },
            type: { type: "string", enum: ["confirm", "single_select", "multi_select", "text"], description: "confirm = yes/no; single_select/multi_select require 2-4 options; text = free text." },
            options: {
              type: "array",
              minItems: 2,
              maxItems: 4,
              items: {
                type: "object",
                properties: {
                  label: { type: "string", description: "Option label, at most 200 characters; put \"(Recommended)\" on the recommended choice." },
                  description: { type: "string", description: "Optional trade-off explanation, at most 1000 characters." },
                },
                required: ["label"],
                additionalProperties: false,
              },
            },
          },
          required: ["question", "type"],
          additionalProperties: false,
        },
      },
    },
    required: ["questions"],
    additionalProperties: false,
  },
};

/** ask_user 工具可用时的共享提问规范（产品段，不改标准预设静态 basePrompt）。 */
export const ASK_USER_PROMPT_SECTION = [
  "## Asking the user",
  "Use ask_user when a decision or missing detail materially changes the work and cannot be discovered from the repository or context. Ask all needed questions in one call instead of repeating the question in prose.",
  "For choice questions, put your recommended option first and append \"(Recommended)\" to its label; explain trade-offs in option descriptions. Select questions require 2-4 distinct options and automatically include an \"Other\" free-text choice.",
  "A skipped answer is not approval or consent: continue without treating it as a yes. Do not repeatedly ask the same skipped question.",
].join("\n");

/** plan 模式专属：提交完整实施计划请求用户批准（仅主 agent、仅 plan 模式下发；子代理不可见）。 */
export const EXIT_PLAN_MODE_TOOL: ProviderTool = {
  name: "exit_plan_mode",
  description:
    "Submit the finished implementation plan for user approval and exit plan mode. Call exactly once when the plan is complete, as the only and final tool call in that response. " +
    "The plan must be decision-complete (goal and success criteria, grouped changes, API/schema/data-flow changes, edge cases, tests, acceptance criteria, assumptions). " +
    "Do not paste the plan as a plain reply or ask whether to proceed via prose/ask_user; a conversational agreement does not approve the plan. " +
    "The user may approve it, approve an edited version, or reject it with feedback; the tool result carries the decision. " +
    "Do not call any write tool before the plan is approved.",
  inputSchema: {
    type: "object",
    properties: { plan: { type: "string", description: "The full implementation plan in Markdown." } },
    required: ["plan"],
    additionalProperties: false,
  },
};

/** cron 定时任务（提交⑫）：到点经 follow-up 队列向本会话注入提示词。仅主 agent 下发；子代理不下发。 */
export const CRON_CREATE_TOOL: ProviderTool = {
  name: "cron_create",
  description:
    "Schedule a prompt to be injected into this session as a follow-up message on a cron schedule. " +
    "The expression has 5 fields (minute hour day-of-month month day-of-week, server local timezone) and supports " +
    "*, */n, ranges a-b, lists a,b and single values, e.g. \"*/30 * * * *\" or \"0 9 * * 1-5\". " +
    "Recurring jobs (the default) expire 7 days after creation with one final run and are then deleted; " +
    "recurring=false creates a one-shot job that deletes itself after firing. At most 50 jobs per session.",
  inputSchema: {
    type: "object",
    properties: {
      cron: { type: "string", description: "5-field cron expression (minute hour day-of-month month day-of-week)." },
      prompt: { type: "string", description: "The prompt injected into the session when the job fires." },
      recurring: { type: "boolean", description: "Defaults to true. false = fire once, then auto-delete." },
    },
    required: ["cron", "prompt"],
    additionalProperties: false,
  },
};

export const CRON_LIST_TOOL: ProviderTool = {
  name: "cron_list",
  description: "List this session's scheduled cron jobs with their next fire time and stale (final-run) marker.",
  inputSchema: { type: "object", additionalProperties: false },
};

export const CRON_DELETE_TOOL: ProviderTool = {
  name: "cron_delete",
  description: "Delete one of this session's cron jobs by id (ids come from cron_create/cron_list).",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", description: "The cron job id to delete." } },
    required: ["id"],
    additionalProperties: false,
  },
};

export const WEB_FETCH_TOOL: ProviderTool = {
  name: "web_fetch",
  description: "Fetch a public http/https URL and return bounded readable text.",
  inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
};

/**
 * read_media（read_file 的媒体对应物）：仅当当前模型声明 image/video/audio 输入模态时
 * 下发（agent-runner 按轮门控）。描述按实际支持的模态生成——只支持其中一部分的品种
 * 明确告知其余类型不可用，避免模型对不存在的半功能反复试错。
 */
export function readMediaTool(media: { image: boolean; video: boolean; audio: boolean }): ProviderTool {
  const supported = [media.image ? "image" : "", media.video ? "video" : "", media.audio ? "audio" : ""].filter(Boolean);
  const kinds = supported.length > 1
    ? `${supported.slice(0, -1).join(", ")} or ${supported.at(-1)}`
    : supported[0] ?? "media";
  const limitations = [
    media.image ? "" : "Images are not supported by the current model.",
    media.video ? "" : "Video files are not supported by the current model.",
    media.audio ? "" : "Audio files are not supported by the current model.",
  ].filter(Boolean).join(" ");
  return {
    name: "read_media",
    description:
      `Read a media file (supported: ${kinds}; a workspace path, or a public http/https URL) and attach it for the model to view. ` +
      "The media type is detected from the file's actual bytes (magic bytes), not the file extension. " +
      "Use this instead of read_file for media: read_file only returns text." +
      (limitations ? ` ${limitations}` : ""),
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Workspace path (relative to the session root, or absolute inside it), or a public http/https URL of the media file.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  };
}

export const WEB_SEARCH_TOOL: ProviderTool = {
  name: "web_search",
  description: "Search the web using the configured search provider.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 10 } },
    required: ["query"],
    additionalProperties: false,
  },
};


/** 主/子代理通用：向另一个参与者发送消息。 */
export const SEND_AGENT_MESSAGE_TOOL: ProviderTool = {
  name: "send_agent_message",
  description:
    "Swarm communication only: send a message to the main agent (to=\"main\") or a running member of the same Swarm (to=<taskId>). " +
    "Ordinary sub-agents are isolated and cannot receive or send these messages. Messages are queued and injected into the recipient's next model turn; " +
    "messaging main while it is idle starts a follow-up run.",
  inputSchema: {
    type: "object",
    properties: {
      to: { type: "string", description: "Recipient: \"main\" for the main agent, or a running sub-agent taskId." },
      message: { type: "string", description: "Message text (at most 8000 characters)." },
    },
    required: ["to", "message"],
    additionalProperties: false,
  },
};

/** 主代理专用：列出当前会话最近的子代理运行（含后台运行与终态）。 */
export const SUBAGENT_LIST_TOOL: ProviderTool = {
  name: "subagent_list",
  description:
    "List recent sub-agent runs in this session with taskId, agent, status, turns, toolsUsed and prompt excerpt. " +
    "Use it to find a background sub-agent or running Swarm member to wait for (or, for Swarm members, to message).",
  inputSchema: {
    type: "object",
    properties: {
      includeFinished: { type: "boolean", description: "Include finished/failed runs (default true). Set false to list only running sub-agents." },
    },
    additionalProperties: false,
  },
};

/** 主代理专用：等待后台子代理结束并取回结论（或超时返回运行中快照）。 */
export const SUBAGENT_WAIT_TOOL: ProviderTool = {
  name: "subagent_wait",
  description:
    "Wait for a background sub-agent or background Swarm member to finish and return its status/conclusion. Returns a running snapshot on timeout; " +
    "use subagent_list to see active taskIds. Completion also notifies main automatically.",
  inputSchema: {
    type: "object",
    properties: {
      taskId: { type: "string", description: "Sub-agent taskId returned by subagent with background=true." },
      timeoutSeconds: { type: "number", description: "Wait timeout in seconds (default 120, max 300)." },
    },
    required: ["taskId"],
    additionalProperties: false,
  },
};

/** swarm 成员专属：向本次 spawn_swarm 的共享讨论板追加一条帖子。仅 swarm 子代理可见。 */
export const SWARM_BOARD_POST_TOOL: ProviderTool = {
  name: "swarm_board_post",
  description:
    "Post to this swarm's shared discussion board. Defaults to a broadcast finding; use kind for structured collaboration " +
    "(finding/question/request/blocker/progress/decision), to=<member> for a private message only that member (and you) can read, " +
    "replyTo=<post id> to reference an earlier post, priority=high for urgent items. Keep it short (truncated at 500 characters).",
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string", description: "The finding, question, or message to share with the swarm." },
      kind: {
        type: "string",
        enum: ["finding", "question", "request", "blocker", "progress", "decision"],
        description: "Collaboration kind of the post (defaults to finding).",
      },
      to: { type: "string", description: "Roster member name; makes the post a private message visible only to that member and you." },
      priority: { type: "string", enum: ["normal", "high"], description: "Post priority (defaults to normal)." },
      replyTo: { type: "string", description: "Post id (p_xxxxxx) this post replies to." },
    },
    required: ["text"],
    additionalProperties: false,
  },
};

/** swarm 成员专属：读共享讨论板（增量读 + 过滤；私聊仅收发双方可见）。仅 swarm 子代理可见。 */
export const SWARM_BOARD_READ_TOOL: ProviderTool = {
  name: "swarm_board_read",
  description:
    "Read this swarm's shared discussion board. You only see broadcasts, posts addressed to you, and your own posts; " +
    "private posts and @mentions of you are always shown in full in a priority section. " +
    "Pass since=<offset from a previous read> to get only new entries; filter with kind/from/to/mine.",
  inputSchema: {
    type: "object",
    properties: {
      since: { type: "integer", minimum: 0, description: "Line offset from a previous read; only entries after it are returned." },
      kind: { type: "string", enum: ["finding", "question", "request", "blocker", "progress", "decision"], description: "Only posts of this kind." },
      from: { type: "string", description: "Only posts by this member." },
      to: { type: "string", description: "Only posts addressed to this member." },
      mine: { type: "boolean", description: "Only posts you sent or that were addressed to you." },
    },
    additionalProperties: false,
  },
};

/** swarm 成员专属：等待板上出现满足条件的新帖（一次性调用，不占额外 LLM 轮次）。仅 swarm 子代理可见。 */
export const SWARM_WAIT_TOOL: ProviderTool = {
  name: "swarm_wait",
  description:
    "Wait for new posts on this swarm's discussion board. Default waits for posts addressed to you (private or @mention); " +
    "pass from=<member> to wait for any new post by a specific member (returns early if that member has already finished or failed), " +
    "or any=true to wake on any new post. One call waits up to timeoutSeconds (default 120, max 300) without consuming extra LLM turns; " +
    "while waiting you still occupy a concurrency slot.",
  inputSchema: {
    type: "object",
    properties: {
      from: { type: "string", description: "Roster member name; wake on any new post by this member. Returns early with a terminal note if that member already finished/failed without new posts." },
      toMe: { type: "boolean", description: "Wake on posts addressed to you (private or @mention). This is the default when neither from nor any is given." },
      any: { type: "boolean", description: "Wake on any new post by other members." },
      since: { type: "integer", minimum: 0, description: "Line offset from a previous read/wait; defaults to the current board end." },
      timeoutSeconds: { type: "number", description: "Wait timeout in seconds (default 120, max 300)." },
    },
    additionalProperties: false,
  },
};

/**
 * 交互类工具：会话 toolsAllow/toolsDeny 始终保留（agent 需能发问/提交计划，否则会话会卡死）。
 * exit_plan_mode 由 agent-runner 在 plan 模式单独下发，不经内置工具表，这里列出仅为语义完备。
 */
const INTERACTION_TOOL_NAMES: ReadonlySet<string> = new Set(["ask_user", "exit_plan_mode"]);

/** 只读内置工具名单：`owc run --read-only` 的 toolsAllow 等价集（按本文件实际存在的工具维护）。 */
export const READ_ONLY_TOOL_NAMES: readonly string[] = [
  "read_file", "read_media", "glob", "grep", "read_artifact", "repo_map", "code_search",
  "git_status", "git_diff", "load_skill", "task_output",
];

/**
 * 会话级工具过滤（单一来源，主循环与子代理共用）：toolsAllow 非空 = 仅放行名单内内置工具，
 * toolsDeny 再剔除。只作用于内置工具（MCP/扩展工具由用户显式配置，不受影响）；
 * 交互类工具始终放行；未知名静默忽略（名单里没有即不产生效果）。
 */
export function toolAllowedBySession(name: string, allow?: string[], deny?: string[]): boolean {
  if (INTERACTION_TOOL_NAMES.has(name)) return true;
  // 子代理工具新旧名等价：旧会话 toolsAllow/toolsDeny 中的 spawn_task 对改名后的 subagent 依然生效
  const canonical = isSubagentToolName(name) ? SUBAGENT_TOOL : name;
  if (allow !== undefined && allow.length > 0 && !allow.some((item) => (isSubagentToolName(item) ? SUBAGENT_TOOL : item) === canonical)) return false;
  if (deny !== undefined && deny.some((item) => (isSubagentToolName(item) ? SUBAGENT_TOOL : item) === canonical)) return false;
  return true;
}

/** filterBuiltInTools：toolAllowedBySession 的数组形态（内置工具表过滤入口）。 */
export function filterBuiltInTools(tools: ProviderTool[], allow?: string[], deny?: string[]): ProviderTool[] {
  if ((allow === undefined || allow.length === 0) && (deny === undefined || deny.length === 0)) return tools;
  return tools.filter((tool) => toolAllowedBySession(tool.name, allow, deny));
}

/** applyToolShaping 结果：拟态后的内置工具清单 + 别名派发映射（as → from / 参数归一表）。 */
interface ToolShapingApplication {
  tools: ProviderTool[];
  aliasMap: Map<string, string>;
  aliasArgMaps: Map<string, Record<string, string>>;
}

/**
 * 把工具拟态（agent-presets 预设 / 扩展 toolShaping）应用到内置工具清单：先按 hideBuiltIns
 * 过滤，再按 aliases 重命名。同一 from 可注册多个别名（如 zcode 的 Agent/Task 同源于
 * subagent）：首个别名原位重命名保持工具顺序，其余从原始内置工具克隆后追加——
 * 一律原位替换会让后续别名找不到 from 而被静默丢弃。旧用户预设别名里的 spawn_task
 * 归一为 subagent（兼容匹配，等价于改名后的内置工具）。
 */
export function applyToolShaping(builtIns: ProviderTool[], shaping: ActiveToolShaping): ToolShapingApplication {
  const aliasMap = new Map<string, string>();
  const aliasArgMaps = new Map<string, Record<string, string>>();
  const tools = builtIns
    .filter((tool) => !shaping.allowedBuiltIns || shaping.allowedBuiltIns.has(tool.name))
    .filter((tool) => !shaping.hideBuiltIns.has(tool.name))
    .map((tool) => shaping.toolDescriptions.has(tool.name)
      ? { ...tool, description: shaping.toolDescriptions.get(tool.name)! }
      : tool);
  const renamedFrom = new Set<string>();
  for (const [as, spec] of shaping.aliases) {
    const from = spec.from === SUBAGENT_LEGACY_NAME ? SUBAGENT_TOOL : spec.from;
    const aliasOf = (source: ProviderTool): ProviderTool => {
      // 显式覆盖优先；否则沿用源工具的延迟加载标记（内置工具当前未标记，保留扩展来源的未来兼容）。
      const deferLoading = spec.deferLoading ?? source.deferLoading;
      return {
        name: as,
        description: spec.description ?? source.description,
        inputSchema: spec.inputSchema ?? source.inputSchema,
        ...(deferLoading !== undefined ? { deferLoading } : {}),
      };
    };
    if (renamedFrom.has(from)) {
      const source = builtIns.find((tool) => tool.name === from);
      if (!source) continue;
      tools.push(aliasOf(source));
    } else {
      const index = tools.findIndex((tool) => tool.name === from);
      if (index < 0) continue;
      tools[index] = aliasOf(tools[index]!);
      renamedFrom.add(from);
    }
    aliasMap.set(as, from);
    if (spec.argMap && Object.keys(spec.argMap).length > 0) aliasArgMaps.set(as, spec.argMap);
  }
  return { tools, aliasMap, aliasArgMaps };
}
