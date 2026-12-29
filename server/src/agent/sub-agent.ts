import { randomUUID } from "node:crypto";
import { appendFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { writeUtf8Atomically } from "../atomic-file.js";
import type { CoreClientLike } from "../core-client.js";
import { ensureDirWithMode } from "../fs-utils.js";
import { ContextManager } from "../context/context-manager.js";
import { boundToolResult } from "../context/tool-result-budget.js";
import type { Provider, ProviderEvent, ProviderTool } from "../providers/provider.js";
import { streamProviderTurn } from "../providers/retry.js";
import { ProviderTurnAccumulator } from "../providers/turn-accumulator.js";
import type { EffortLevel, ThinkingMode, ThinkingStyle } from "../context/model-profile.js";
import type { ChatMessage, MessageContent, MessageRole } from "../sessions/types.js";
import {
  bashTool,
  CODE_SEARCH_TOOL,
  FILE_TOOLS,
  READ_ARTIFACT_TOOL,
  REPO_MAP_TOOL,
  SEND_AGENT_MESSAGE_TOOL,
  SWARM_BOARD_POST_TOOL,
  SWARM_BOARD_READ_TOOL,
  SWARM_WAIT_TOOL,
  TEST_RUNNER_TOOL,
  WEB_FETCH_TOOL,
  WEB_SEARCH_TOOL,
} from "./tool-schemas.js";
import {
  appendSwarmBoard,
  isSwarmBoardKind,
  readSwarmBoard,
  SWARM_BOARD_KINDS,
  waitSwarmBoard,
  writeSwarmLifecycle,
  type SwarmBoardEntry,
  type SwarmRosterMember,
} from "./swarm-board.js";
import { resolveShell, type ResolvedShell } from "./shell-detect.js";
import { normalizeBuiltinToolInput } from "./tool-alias.js";
import { subagentTranscriptPaths } from "./subagent-transcript.js";
import { formatAgentMessageForPrompt, type AgentMessage } from "./subagent-channel.js";

/**
 * 子代理允许使用的只读工具全集（构造上只读；subagent 不在其中，子代理不可再派生）。
 */
export const SUB_AGENT_TOOL_NAMES = ["read_file", "glob", "grep", "read_artifact"] as const;

/**
 * general 内置子代理的工具全集：文件读写/编辑 + glob/grep + bash + repo_map/code_search
 * + test_runner + web_fetch/web_search（可用时）。编排类（subagent/spawn_swarm）与
 * 会话控制类工具刻意排除——子代理不可再派生，也不能触碰父会话状态。
 * 键名一律为真实内置名（工具形态别名由 agent-runner 归一后再传入）。
 */
export const GENERAL_AGENT_TOOL_NAMES = [
  "read_file", "write_file", "edit_file", "glob", "grep", "read_artifact",
  "bash", "repo_map", "code_search", "test_runner", "web_fetch", "web_search",
] as const;

/** 结论硬上限（防单条结论撑爆主上下文；正常结论远小于此值）。 */
const SUB_AGENT_CONCLUSION_LIMIT = 64_000;

type BuiltinSubAgentKind = "explore" | "general";

export interface BuiltinSubAgent {
  id: BuiltinSubAgentKind;
  /** 中文描述（GET /api/agents；前端按 id 做 i18n）。 */
  description: string;
  toolNames: readonly string[];
  maxTurns: number;
}

/** 内置子代理类型注册表：explore 为缺省（只读探索，行为与历史一致），general 为可写通用子代理。 */
export const BUILTIN_SUB_AGENTS: readonly BuiltinSubAgent[] = [
  {
    id: "explore",
    description: "只读探索子代理（read_file/glob/grep/read_artifact）",
    toolNames: SUB_AGENT_TOOL_NAMES,
    maxTurns: 100,
  },
  {
    id: "general",
    description: "通用子代理（可读写文件、执行命令，走会话权限链与沙盒）",
    toolNames: GENERAL_AGENT_TOOL_NAMES,
    maxTurns: 100,
  },
];

export function getBuiltinSubAgent(name: string): BuiltinSubAgent | undefined {
  return BUILTIN_SUB_AGENTS.find((agent) => agent.id === name);
}

/** 子代理工具 schema 总表：复用 tool-schemas 的内置 schema，按名字过滤出各类型允许集。
 * bash 不在此静态表——其描述随会话实际 shell 生成（runSubAgent 的 shell 选项）。 */
const SUB_AGENT_TOOL_SCHEMAS: readonly ProviderTool[] = [
  ...FILE_TOOLS,
  READ_ARTIFACT_TOOL,
  REPO_MAP_TOOL,
  CODE_SEARCH_TOOL,
  TEST_RUNNER_TOOL,
  WEB_FETCH_TOOL,
  WEB_SEARCH_TOOL,
];

/** 一次子代理工具调用经调用方（agent-runner）的权限链 + 沙盒执行后的结果。 */
interface SubAgentToolExecutor {
  (call: { name: string; input: Record<string, unknown>; toolCallId: string }): Promise<{ content: string; isError: boolean }>;
}

export interface SubAgentOptions {
  provider: Provider;
  model: string;
  prompt: string;
  /** 请求放行的工具名；实际生效为 ∩ 解析类型的允许集。 */
  toolNames: string[];
  /** 内置类型：explore（默认，只读）或 general（可写，工具经 executeTool 走权限链）。 */
  agentKind?: BuiltinSubAgentKind;
  /** 会话实际 shell（bash 工具描述按它生成；缺省按 default 探测）。 */
  shell?: ResolvedShell;
  systemExtra?: string;
  modelOverride?: string;
  /** 角色档/主模型解析出的思考开关与力度；缺省不下发（跟随模型默认）。 */
  thinking?: ThinkingMode;
  effort?: EffortLevel;
  agent?: string;
  core: CoreClientLike;
  sessionId: string;
  cwd: string;
  contextRoot: string;
  signal: AbortSignal;
  maxTurns?: number;
  /** 手动启动等需要预分配 taskId 的场景；缺省内部生成（转录文件名即 <taskId>.json）。 */
  taskId?: string;
  /**
   * general 类型的工具执行入口（由 agent-runner 注入）：每个工具调用经会话权限链
   * （authorizeTool：plan 门禁 + 权限模式/规则 + permission.request 挂起）与主循环
   * 同一沙盒配置执行。explore/自定义类型不注入，保持本地只读执行。
   */
  executeTool?: SubAgentToolExecutor;
  /**
   * swarm 成员上下文（仅 spawn_swarm 派发时注入）：boardPath 为本次 swarm 的共享讨论板
   * （<sessionDir>/subagents/swarm-<swarmId>-board.jsonl），member 为发帖署名（成员名，
   * 缺省回落 taskId）。roster 为全员分工表（系统提示注入 + to 校验），role/model 为自身档位。
   * 注入后子代理额外获得 swarm_board_post / swarm_board_read / swarm_wait 三个工具。
   */
  swarm?: { boardPath: string; member?: string; roster?: SwarmRosterMember[]; role?: string; model?: string };
  /** 会话级代理消息通道：每轮 provider 调用前 drain 新消息注入上下文；send 仅 Swarm 成员提供。 */
  channel?: {
    drain: () => Promise<AgentMessage[]>;
    send?: ((to: string, text: string) => Promise<void>) | undefined;
  };
  /** 每次 LLM 用量事件回调（由调用方记账，子代理 token 计入会话成本）。 */
  onUsage?: (usage: Extract<ProviderEvent, { type: "usage" }>) => void | Promise<void>;
  /** taskId 生成后立即回调（用于发布 subagent.started；转录文件名即 <taskId>.json）。支持异步（回调完成后子代理才开始，保证 SubagentStart 先于 Stop）。 */
  onStart?: (taskId: string) => void | Promise<void>;
  /** 每轮 provider 调用结束与每批工具执行结束后回调（仅元数据，不含文本；用于发布 subagent.progress）。 */
  onProgress?: (progress: { turns: number; toolsUsed: string[] }) => void;
  /** 思维链回传（仅 OpenAI 兼容接口生效）：由调用方按实际请求模型（modelOverride ?? model）的能力声明下发。
   * 子代理每轮把 thinking_delta/thinking_end 累积为带 provider 的 thinking 块写入对话历史，
   * 下一轮由 provider 按能力声明回传（DeepSeek 思维模式强制要求，缺素材会 400）。 */
  reasoningContent?: boolean;
  /** 思考方式声明（模型目录 capabilities.thinkingStyle）：provider 按此分发各端点思考参数
   * key（thinking:{type} / enable_thinking / effort_only / fixed / anthropic extended-adaptive）。 */
  thinkingStyle?: ThinkingStyle;
  /** 加密思维链回放（仅 OpenAI Responses 接口生效）：由调用方按实际请求模型（modelOverride ?? model）
   * 的能力声明下发；true 时 provider 走 dsh same-model 口径（include 参数 + rs_/fc_ id 与 encrypted_content 原样回放）。 */
  responsesEncryptedReplay?: boolean;
  /** 服务端联网搜索（请求级，仅 OpenAI Responses 接口生效）：model-api 模式下由调用方统一下发。 */
  serverWebSearch?: boolean;
  /** 运行结束收尾回调（含失败/中止）：调用方用于注销消息通道、清理后台运行登记。 */
  onEnd?: (taskId: string, outcome: { status: "done" | "failed"; error?: string }) => void | Promise<void>;
}

export interface SubAgentResult {
  taskId: string;
  conclusion: string;
  turns: number;
  toolsUsed: string[];
}

function systemPrompt(kind: BuiltinSubAgentKind, cwd: string, systemExtra: string | undefined): string {
  const base = kind === "general"
    ? `You are a general-purpose coding sub-agent of OpenWebCode (workspace: ${cwd}). ` +
      "You run in an isolated context without access to the parent conversation. " +
      "Complete the assigned task end-to-end with the tools provided: inspect relevant code before editing, then run commands as needed. " +
      "Write and command calls go through the session's permission chain and sandbox; if denied, adjust rather than retrying the identical call. " +
      "When done, reply with one concise conclusion in the user's language (default 中文): what changed and how it was verified. " +
      "Do not ask questions; make reasonable assumptions."
    : `You are a read-only exploration sub-agent of OpenWebCode (workspace: ${cwd}). ` +
      "You run in an isolated context without access to the parent conversation. " +
      "Use only the read-only tools provided; do not modify files or run commands. " +
      "Investigate the task, then reply with one concise conclusion in the user's language (default 中文). " +
      "Do not ask questions; make reasonable assumptions.";
  return `${base}${systemExtra ? `\n\n${systemExtra}` : ""}`;
}

export async function runSubAgent(options: SubAgentOptions): Promise<SubAgentResult> {
  const kind = options.agentKind ?? "explore";
  const builtin = getBuiltinSubAgent(kind) ?? BUILTIN_SUB_AGENTS[0]!;
  const maxTurns = options.maxTurns ?? builtin.maxTurns;
  const taskId = options.taskId ?? randomUUID();
  // 发帖署名缺省回落 taskId（需在系统提示组装前确定，member 表与引导文案引用它）
  if (options.swarm && !options.swarm.member) options.swarm.member = taskId;
  const allowed = new Set(options.toolNames.filter((name) => builtin.toolNames.includes(name)));
  const tools = SUB_AGENT_TOOL_SCHEMAS.filter((tool) => allowed.has(tool.name));
  // 子代理 bash 不开后台任务（run_in_background 依赖主循环的 BackgroundTaskRegistry）；
  // 描述随会话实际 shell（执行经 executeTool 回落到主循环同一路径）
  if (allowed.has("bash")) tools.unshift(bashTool(false, options.shell ?? resolveShell("default")));
  let system = systemPrompt(kind, options.cwd, options.systemExtra);
  if (options.swarm) {
    // swarm 成员专属工具：会话内通信，不走类型允许集/权限链（本地板文件读写，失败静默降级）
    allowed.add(SWARM_BOARD_POST_TOOL.name);
    allowed.add(SWARM_BOARD_READ_TOOL.name);
    allowed.add(SWARM_WAIT_TOOL.name);
    tools.push(SWARM_BOARD_POST_TOOL, SWARM_BOARD_READ_TOOL, SWARM_WAIT_TOOL);
    system += `\n\n## Shared discussion board\n${swarmBoardGuidance(options.swarm)}`;
  }
  if (options.channel?.send) {
    // 仅 Swarm 成员：会话级协作通道（主代理 ↔ Swarm 成员）；普通子代理保持隔离，只接收用户补充要求
    allowed.add(SEND_AGENT_MESSAGE_TOOL.name);
    tools.push(SEND_AGENT_MESSAGE_TOOL);
    system += "\n\n## Swarm messaging\nYou are a Swarm member. You can exchange messages with the main agent (to=\"main\") and members of the same Swarm using send_agent_message. " +
      "Incoming messages are delivered as user messages at the start of your next turn; use them to adjust your work or reply. Keep messages concise and factual.";
  }

  const startedAt = new Date().toISOString();
  await options.onStart?.(taskId);
  // 生命周期系统贴：started（失败静默降级，不拖垮子代理）
  if (options.swarm) await writeSwarmLifecycle(options.swarm.boardPath, options.swarm.member ?? taskId, "started");
  const messages: ChatMessage[] = [subMessage("user", [{ type: "text", text: options.prompt }])];
  const toolsUsed: string[] = [];
  let turns = 0;
  let conclusion = "";
  // 转录边跑边写：子代理标签页以会话流形式实时展示内部消息。
  // 性能：running 阶段只做「初始一次快照 + 每轮少量增量 journal 追加」（O(n) 总写入），
  // 不再每轮整份 JSON 原子重写（长任务原为 O(n²) 字节 I/O）；终态写一份完整快照并删 journal。
  // 读取方（路由）合并 snapshot + journal；截断/半行崩溃记录由合并函数容忍。
  const transcriptDir = path.join(options.contextRoot, "subagents");
  activeTranscriptsOps.add(transcriptDir, taskId);
  const { snapshotPath, journalPath } = subagentTranscriptPaths(options.contextRoot, taskId);
  let journalReady = false;
  let persistedMessageCount = 0;
  let lastMetaFingerprint = "";
  let finalStatus: "done" | "failed" = "done";
  let finalError: string | undefined;
  const transcriptPayload = (status: "running" | "done" | "failed", error: string | undefined, now: string): Record<string, unknown> => ({
    id: taskId,
    prompt: options.prompt,
    ...(options.agent ? { agent: options.agent } : {}),
    startedAt,
    updatedAt: now,
    ...(status === "running" ? {} : { finishedAt: now }),
    status,
    ...(error ? { error: error.slice(0, 4_000) } : {}),
    turns,
    toolsUsed: [...toolsUsed],
    conclusion,
    messages,
  });
  const persistSnapshot = async (status: "running" | "done" | "failed", error?: string): Promise<boolean> => {
    const now = new Date().toISOString();
    try {
      await ensureDirWithMode(transcriptDir, 0o700);
      await writeUtf8Atomically(snapshotPath, `${JSON.stringify(transcriptPayload(status, error, now))}\n`, { mode: 0o600 });
      return true;
    } catch (writeError) {
      process.stderr.write(`[sub-agent] 转录写入失败：${writeError instanceof Error ? writeError.message : String(writeError)}\n`);
      return false;
    }
  };
  const persistDelta = async (): Promise<void> => {
    const metaFingerprint = JSON.stringify([turns, toolsUsed, conclusion]);
    const appendMessages = messages.slice(persistedMessageCount);
    if (appendMessages.length === 0 && metaFingerprint === lastMetaFingerprint) return;
    try {
      if (!journalReady) {
        await ensureDirWithMode(transcriptDir, 0o700);
        journalReady = true;
      }
      const now = new Date().toISOString();
      const delta = {
        updatedAt: now,
        turns,
        toolsUsed: [...toolsUsed],
        conclusion,
        ...(appendMessages.length > 0 ? { appendMessages } : {}),
      };
      await appendFile(journalPath, `${JSON.stringify(delta)}\n`, { encoding: "utf8", mode: 0o600 });
      persistedMessageCount = messages.length;
      lastMetaFingerprint = metaFingerprint;
    } catch (writeError) {
      process.stderr.write(`[sub-agent] 转录追加失败：${writeError instanceof Error ? writeError.message : String(writeError)}\n`);
    }
  };
  const finalizeTranscript = async (status: "done" | "failed", error?: string): Promise<void> => {
    const written = await persistSnapshot(status, error);
    if (written) await rm(journalPath, { force: true }).catch(() => undefined);
  };
  await rm(journalPath, { force: true }).catch(() => undefined);
  await persistSnapshot("running");
  persistedMessageCount = messages.length;
  lastMetaFingerprint = JSON.stringify([turns, toolsUsed, conclusion]);
  try {
    let finished = false;
    let lastText = "";
    for (let turn = 0; turn < maxTurns; turn++) {
      options.signal.throwIfAborted();
      if (options.channel) {
        const incoming = await options.channel.drain();
        if (incoming.length > 0) {
          for (const message of incoming) {
            messages.push(subMessage("user", [{ type: "text", text: formatAgentMessageForPrompt(message) }]));
          }
          await persistDelta();
        }
      }
      // 事件到达即折叠进累加器，不再保留整轮 ProviderEvent[]；重试 attempt 丢弃上一轮增量。
      const accumulator = new ProviderTurnAccumulator({
        providerName: options.provider.name,
        dedupeLabel: "sub-agent",
        webSearchProvider: true,
      });
      await streamProviderTurn(options.provider, {
        model: options.modelOverride ?? options.model,
        system,
        messages,
        tools,
        signal: options.signal,
        ...(options.thinking ? { thinking: options.thinking } : {}),
        ...(options.effort ? { effort: options.effort } : {}),
        ...(options.reasoningContent !== undefined ? { reasoningContent: options.reasoningContent } : {}),
        ...(options.thinkingStyle ? { thinkingStyle: options.thinkingStyle } : {}),
        ...(options.responsesEncryptedReplay !== undefined ? { responsesEncryptedReplay: options.responsesEncryptedReplay } : {}),
        ...(options.serverWebSearch !== undefined ? { serverWebSearch: options.serverWebSearch } : {}),
      }, {
        onRetry: () => accumulator.reset(),
        onEvent: (event) => accumulator.push(event),
      });
      turns += 1;
      // done 的 stopReason 不参与收尾判定：兼容 provider 会在给出 tool_call 的同时报
      // end_turn（见下方 toolCalls 判定），是否继续循环只看本轮有没有工具调用。
      const assistantContent = accumulator.content;
      for (const usage of accumulator.usages) await options.onUsage?.(usage);
      if (assistantContent.length > 0) messages.push(subMessage("assistant", assistantContent));
      lastText = accumulator.text || lastText;
      await persistDelta();
      options.onProgress?.({ turns, toolsUsed: [...toolsUsed] });
      const toolCalls = assistantContent.filter((block) => block.type === "tool_call");
      // 兼容 provider 可能给出非 tool_use 的 stop reason 但已产生 tool_call：与主循环一致，
      // 仍执行这些调用并落盘 tool_result（丢弃会让下一轮请求的历史形状非法）。
      if (toolCalls.length === 0) {
        finished = true;
        break;
      }
      const results: MessageContent[] = [];
      for (const call of toolCalls) {
        if (call.type !== "tool_call") continue;
        const outcome = await executeSubTool(options, allowed, call.name, call.input, call.id);
        if (!outcome.isError && !toolsUsed.includes(call.name)) toolsUsed.push(call.name);
        results.push({ type: "tool_result", toolCallId: call.id, content: outcome.content, isError: outcome.isError });
      }
      messages.push(subMessage("tool", results));
      await persistDelta();
      options.onProgress?.({ turns, toolsUsed: [...toolsUsed] });
    }
    conclusion = finished
      ? lastText
      : lastText
        ? `${lastText}\n[reached max turns (${maxTurns}); partial answer]`
        : `[reached max turns (${maxTurns}) without a final answer]`;
    conclusion = truncateConclusion(conclusion);
    // 生命周期系统贴：finished（正常收尾；写失败静默）
    if (options.swarm) await writeSwarmLifecycle(options.swarm.boardPath, options.swarm.member ?? taskId, "finished");
    return { taskId, conclusion, turns, toolsUsed };
  } catch (error) {
    finalStatus = "failed";
    finalError = options.signal.aborted ? "aborted" : error instanceof Error ? error.message : String(error);
    // 生命周期系统贴：failed（含中断；reason 截断，写失败静默）
    if (options.swarm) {
      await writeSwarmLifecycle(options.swarm.boardPath, options.swarm.member ?? taskId, "failed", finalError);
    }
    throw error;
  } finally {
    await finalizeTranscript(finalStatus, finalError);
    try {
      await options.onEnd?.(taskId, { status: finalStatus, ...(finalError ? { error: finalError } : {}) });
    } catch (error) {
      process.stderr.write(`[sub-agent] 结束回调失败：${error instanceof Error ? error.message : String(error)}\n`);
    }
    activeTranscriptsOps.delete(transcriptDir, taskId);
    // 转录是运行期视图：终态后只保留最近若干份，防长会话反复委派撑爆 subagents/。
    await pruneSubagentTranscripts(transcriptDir).catch(() => undefined);
  }
}

/** 每会话保留的子代理转录份数（按 mtime 保留最新；运行中的任务另有 active 集合兜底保护）。 */
const SUBAGENT_TRANSCRIPT_LIMIT = 50;

/**
 * 本进程仍在运行的子代理 taskId（按转录目录分组）。running 阶段只追加 journal、
 * 不更新 snapshot mtime；若只按 snapshot mtime 淘汰，长跑子代理会被同批完成的兄弟删除。
 */
const activeTranscripts = new Map<string, Map<string, number>>();
const activeTranscriptsOps = {
  add(directory: string, taskId: string): void {
    const tasks = activeTranscripts.get(directory) ?? new Map<string, number>();
    tasks.set(taskId, (tasks.get(taskId) ?? 0) + 1);
    activeTranscripts.set(directory, tasks);
  },
  delete(directory: string, taskId: string): void {
    const tasks = activeTranscripts.get(directory);
    if (!tasks) return;
    const remaining = (tasks.get(taskId) ?? 0) - 1;
    if (remaining > 0) tasks.set(taskId, remaining);
    else tasks.delete(taskId);
    if (tasks.size === 0) activeTranscripts.delete(directory);
  },
  has(directory: string, taskId: string): boolean {
    return activeTranscripts.get(directory)?.has(taskId) === true;
  },
};

async function pruneSubagentTranscripts(directory: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return;
  }
  const files = names.filter((name) => name.endsWith(".json"));
  const snapshots = new Set(files);
  // 快照已不存在的孤儿 journal（如崩溃/手工清理后残留）一并清掉
  const orphanJournals = names.filter((name) => name.endsWith(".journal.jsonl") &&
    !snapshots.has(name.replace(/\.journal\.jsonl$/, ".json")));
  await Promise.all(orphanJournals.map((name) => rm(path.join(directory, name), { force: true }).catch(() => undefined)));
  if (files.length <= SUBAGENT_TRANSCRIPT_LIMIT) return;
  const entries = await Promise.all(files.map(async (name) => {
    try {
      const info = await stat(path.join(directory, name));
      const journalName = name.replace(/\.json$/, ".journal.jsonl");
      let mtimeMs = info.mtimeMs;
      try {
        const journalInfo = await stat(path.join(directory, journalName));
        mtimeMs = Math.max(mtimeMs, journalInfo.mtimeMs);
      } catch { /* 无 journal（尚未产出增量） */ }
      return { name, mtimeMs };
    } catch {
      return undefined;
    }
  }));
  const expired = entries
    .filter((entry): entry is { name: string; mtimeMs: number } => entry !== undefined)
    .sort((left, right) => left.mtimeMs - right.mtimeMs)
    .slice(0, files.length - SUBAGENT_TRANSCRIPT_LIMIT);
  for (const entry of expired) {
    const taskId = entry.name.replace(/\.json$/, "");
    if (activeTranscriptsOps.has(directory, taskId)) continue;
    await Promise.all([
      rm(path.join(directory, entry.name), { force: true }).catch(() => undefined),
      rm(path.join(directory, entry.name.replace(/\.json$/, ".journal.jsonl")), { force: true }).catch(() => undefined),
    ]);
  }
}

/** swarm 成员系统提示段：成员表（含分工）+ 自身位置/档位 + 协作引导。 */
function swarmBoardGuidance(swarm: { boardPath: string; member?: string; roster?: SwarmRosterMember[]; role?: string; model?: string }): string {
  const self = swarm.member ?? "unknown";
  const selfEntry = swarm.roster?.find((entry) => entry.member === self);
  const lines: string[] = [];
  lines.push(`You are member "${self}" of a parallel swarm working on sibling subtasks` +
    `${selfEntry ? ` (position ${selfEntry.index}/${swarm.roster!.length}` : ""}` +
    `${swarm.role || swarm.model ? `; your tier/model: ${[swarm.role, swarm.model].filter(Boolean).join(" / ")}` : ""}. ` +
    "Members coordinate via a shared discussion board.");
  if (swarm.roster && swarm.roster.length > 0) {
    lines.push("Members:");
    for (const entry of swarm.roster) {
      const tags = [entry.agent, entry.role, entry.model].filter(Boolean).join(" / ");
      lines.push(`- ${entry.member}${tags ? ` [${tags}]` : ""}${entry.taskExcerpt ? ` — ${entry.taskExcerpt}` : ""}`);
    }
  }
  lines.push(
    "Board semantics: posts default to broadcast findings; set kind (finding/question/request/blocker/progress/decision) for structured collaboration; " +
    "to=<member> sends a private message only that member (and you) can read; replyTo=<post id> references an earlier post; priority=high marks urgent items.",
    "Workflow: swarm_board_read at the start to see what others have already found; swarm_board_post to share key findings, questions, requests and blockers as you reach them; " +
    "swarm_wait when you need someone's input before you can proceed (default waits for posts addressed to you; from=<member> waits on a specific member and returns early if they already finished or failed); " +
    "swarm_board_read once more before finishing to fold in anything new. Keep posts short and factual.",
  );
  return lines.join("\n");
}

/** 板帖的紧凑行格式：`[p_x1 08:00:01] alice (question) → bob: text`。 */
function formatBoardEntry(entry: SwarmBoardEntry): string {
  const time = entry.ts.length >= 19 ? entry.ts.slice(11, 19) : entry.ts;
  const kind = entry.kind && entry.kind !== "lifecycle" ? ` (${entry.kind})` : "";
  const to = entry.to ? ` → ${entry.to}` : "";
  const reply = entry.replyTo ? ` [re ${entry.replyTo}]` : "";
  const priority = entry.priority === "high" ? " (!)" : "";
  return `[${entry.id} ${time}]${priority} ${entry.from}${kind}${to}${reply}: ${entry.text}`;
}

/** swarm_board_read 结果渲染：成员表/状态行 + 优先段（私聊/提及）+ 新段原文 + 旧段聚合 + 偏移行。 */
function formatBoardRead(board: Awaited<ReturnType<typeof readSwarmBoard>>): string {
  const sections: string[] = [];
  if (board.members.length > 0) {
    sections.push(`Members: ${board.members.map((entry) => {
      const status = board.memberStatus[entry.member];
      const tags = [entry.agent, entry.role, entry.model].filter(Boolean).join("/");
      return `${entry.member}${tags ? ` (${tags})` : ""}${status ? ` [${status.event}]` : ""}`;
    }).join("; ")}`);
  }
  if (board.priority.length > 0) {
    sections.push(`Priority (private/@mention):\n${board.priority.map(formatBoardEntry).join("\n")}`);
  }
  if (board.entries.length > 0) {
    sections.push(board.entries.map(formatBoardEntry).join("\n"));
  }
  if (board.aggregated.length > 0) {
    sections.push(`Earlier posts (aggregated):\n${board.aggregated.map((line) => `- ${line}`).join("\n")}`);
  }
  if (sections.length === 0) {
    return board.total === 0 ? "(board is empty)" : `(no new entries; offset=${board.offset})`;
  }
  return `${sections.join("\n\n")}\n(offset=${board.offset}, total=${board.total})`;
}

async function executeSubTool(
  options: SubAgentOptions,
  allowed: ReadonlySet<string>,
  name: string,
  input: Record<string, unknown>,
  toolCallId: string,
): Promise<{ content: string; isError: boolean }> {
  // 异名参数容错与主循环一致（file_path → path 等），权限/执行只看规范参数名
  input = normalizeBuiltinToolInput(name, input);
  if (!allowed.has(name)) {
    const list = [...allowed].join(", ") || "(none)";
    return { content: `Tool not available to this sub-agent: ${name}. Allowed tools: ${list}`, isError: true };
  }
  if (name === SEND_AGENT_MESSAGE_TOOL.name) {
    const to = typeof input.to === "string" ? input.to.trim() : "";
    const text = typeof input.message === "string" ? input.message.trim() : "";
    if (!to || !text) return { content: "send_agent_message requires non-empty to and message", isError: true };
    if (!options.channel?.send) return { content: "Agent messaging is only available to Swarm members", isError: true };
    try {
      await options.channel.send(to, text);
      return { content: `Message sent to ${to}`, isError: false };
    } catch (error) {
      return { content: error instanceof Error ? error.message : String(error), isError: true };
    }
  }
  // swarm 讨论板：本地板文件读写，不经权限链；读写失败静默降级为提示文本，不拖垮子代理
  if (name === "swarm_board_post" || name === "swarm_board_read" || name === "swarm_wait") {
    const swarm = options.swarm;
    if (!swarm) return { content: `${name} is only available to swarm members`, isError: true };
    const viewer = swarm.member ?? "unknown";
    if (name === "swarm_board_post") {
      const text = typeof input.text === "string" ? input.text.trim() : "";
      if (!text) return { content: "swarm_board_post requires a non-empty text", isError: true };
      const kind = typeof input.kind === "string" && input.kind ? input.kind : undefined;
      if (kind !== undefined && !isSwarmBoardKind(kind)) {
        return { content: `Unknown kind: ${kind} (expected one of ${SWARM_BOARD_KINDS.join("/")})`, isError: true };
      }
      const to = typeof input.to === "string" && input.to.trim() ? input.to.trim() : undefined;
      if (to !== undefined && swarm.roster && swarm.roster.length > 0 && !swarm.roster.some((entry) => entry.member === to)) {
        return { content: `Unknown swarm member: ${to} (roster: ${swarm.roster.map((entry) => entry.member).join(", ")})`, isError: true };
      }
      const priority = input.priority === undefined ? undefined : input.priority === "high" ? "high" as const : input.priority === "normal" ? "normal" as const : undefined;
      if (input.priority !== undefined && priority === undefined) {
        return { content: `Unknown priority: ${String(input.priority)} (expected normal/high)`, isError: true };
      }
      const replyTo = typeof input.replyTo === "string" && input.replyTo.trim() ? input.replyTo.trim() : undefined;
      const ok = await appendSwarmBoard(swarm.boardPath, viewer, text, {
        ...(kind ? { kind } : {}),
        ...(to ? { to } : {}),
        ...(priority ? { priority } : {}),
        ...(replyTo ? { replyTo } : {}),
      });
      return { content: ok ? "ok" : "ok (board unavailable; post dropped)", isError: false };
    }
    if (name === "swarm_board_read") {
      const since = input.since === undefined ? 0 : Number(input.since);
      const kind = typeof input.kind === "string" && input.kind ? input.kind : undefined;
      if (kind !== undefined && !isSwarmBoardKind(kind)) {
        return { content: `Unknown kind: ${kind} (expected one of ${SWARM_BOARD_KINDS.join("/")})`, isError: true };
      }
      const from = typeof input.from === "string" && input.from.trim() ? input.from.trim() : undefined;
      const to = typeof input.to === "string" && input.to.trim() ? input.to.trim() : undefined;
      const board = await readSwarmBoard(swarm.boardPath, {
        since: Number.isInteger(since) && since > 0 ? since : 0,
        viewer,
        ...(kind ? { kind } : {}),
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
        ...(input.mine === true ? { mine: true } : {}),
      });
      return { content: formatBoardRead(board), isError: false };
    }
    // swarm_wait：一次性等待（fs.watch + 回落轮询），命中/目标终态/超时/中止四态返回
    const from = typeof input.from === "string" && input.from.trim() ? input.from.trim() : undefined;
    if (from !== undefined && swarm.roster && swarm.roster.length > 0 && !swarm.roster.some((entry) => entry.member === from)) {
      return { content: `Unknown swarm member: ${from} (roster: ${swarm.roster.map((entry) => entry.member).join(", ")})`, isError: true };
    }
    const since = input.since === undefined ? undefined : Number(input.since);
    const timeoutSeconds = typeof input.timeoutSeconds === "number" && Number.isFinite(input.timeoutSeconds) ? input.timeoutSeconds : undefined;
    const result = await waitSwarmBoard(swarm.boardPath, {
      viewer,
      ...(from ? { from } : {}),
      ...(input.toMe === true ? { toMe: true } : {}),
      ...(input.any === true ? { any: true } : {}),
      ...(since !== undefined && Number.isInteger(since) && since > 0 ? { since } : {}),
      ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      signal: options.signal,
    });
    if (result.outcome === "aborted") return { content: "swarm_wait aborted", isError: true };
    if (result.outcome === "terminal") {
      return { content: `(terminal) ${result.note ?? "target member reached a terminal state"}\n(offset=${result.offset})`, isError: false };
    }
    if (result.outcome === "timeout") {
      return { content: `(timeout) ${result.note ?? "no matching posts before the deadline"}\n(offset=${result.offset})`, isError: false };
    }
    const lines = result.entries.map(formatBoardEntry);
    return { content: `${lines.join("\n")}\n(offset=${result.offset})`, isError: false };
  }
  // general 类型：全部工具（含只读）统一经调用方注入的权限链执行入口
  if (options.executeTool) {
    try {
      return await options.executeTool({ name, input, toolCallId });
    } catch (error) {
      if (options.signal.aborted) throw error;
      return { content: error instanceof Error ? error.message : String(error), isError: true };
    }
  }
  try {
    let raw: string;
    if (name === "read_artifact") {
      const manager = new ContextManager(options.contextRoot);
      raw = await manager.readArtifact(String(input.artifactId), Number(input.offset), Number(input.limit));
    } else {
      // 与主循环 callCoreFileTool 同规则：glob/grep 的 path 缺省会话根
      const targetPath = typeof input.path === "string" && input.path ? input.path : (name === "glob" || name === "grep" ? "." : "");
      if (!targetPath) throw new Error(`${name} requires a non-empty path`);
      let value: unknown;
      if (name === "read_file") {
        value = await options.core.readFile({
          sessionId: options.sessionId,
          path: targetPath,
          ...(input.offset === undefined ? {} : { offset: Number(input.offset) }),
          ...(input.limit === undefined ? {} : { limit: Number(input.limit) }),
        });
      } else if (name === "glob") {
        value = await options.core.globFiles({ sessionId: options.sessionId, path: targetPath, pattern: String(input.pattern ?? "") });
      } else {
        value = await options.core.grepFiles({ sessionId: options.sessionId, path: targetPath, pattern: String(input.pattern ?? "") });
      }
      raw = JSON.stringify(value);
    }
    const bounded = await boundToolResult(options.contextRoot, name, raw);
    return { content: bounded.content, isError: false };
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true };
  }
}

function truncateConclusion(text: string): string {
  if (text.length <= SUB_AGENT_CONCLUSION_LIMIT) return text;
  return `${text.slice(0, SUB_AGENT_CONCLUSION_LIMIT)}…(truncated)`;
}

function subMessage(role: MessageRole, content: MessageContent[]): ChatMessage {
  return { id: randomUUID(), role, content, createdAt: new Date().toISOString() };
}
