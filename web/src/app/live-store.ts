import type {
  AppEvent, LiveSubagentRun, LiveSubagentSynthesis, SubagentFinishedEvent, SubagentProgressEvent, SubagentStartedEvent, SubagentSynthesisEvent,
} from "../lib/contracts";
import type { CompactionMarker, CompactionMode } from "../lib/compaction";
import { capLiveSubagentRuns, LIVE_SUBAGENT_CAP, subagentRunIds } from "../lib/subagent-runs";
import { INACTIVE_STATES } from "../lib/agent-state";
import { createStore, useStore } from "./store";

/**
 * 实时运行数据（WS 事件驱动，框架无关）：
 * - 子代理运行（sessionId → taskId → run，终态保留，每会话封顶）
 * - 实时活动（agent.state + 未结束工具）
 * - 压缩检查点标记（context.compacting/compacted/compact_failed：运行中→原位沉降/失败）
 * 旧 use-live-subagents/use-live-activity 两个 hook 的 store 化移植：
 * 事件路由直接写入，任何组件（消息卡/标签条/子代理面板/活动条/检查点行）经 useStore 选择器读取。
 */

interface LiveActivityEntry {
  state?: string;
  since?: number;
  outstanding: Array<{ id: string; name: string }>;
}

export interface LiveActivityInfo {
  state?: string | undefined;
  /** 当前状态进入时间（epoch ms，来自 agent.state 的 since 时间戳） */
  since?: number | undefined;
  /** 最近一个尚未结束的工具名（tool.start 无配对 tool.end） */
  currentTool?: string | undefined;
  /** 并行未结束工具数（>1 时界面显示「等 N 项」） */
  toolCount: number;
}

interface LiveState {
  subagents: Record<string, Record<string, LiveSubagentRun>>;
  /**
   * 已被视图移除的子代理标识（sessionId → taskId/toolCallId → true）：
   * 实时条目的移除靠 subagents 直接筛掉，这里额外挡住「从消息推导的历史条目」
   * （面板/标签条都要过滤），见「新批次清旧批」与 `/clear` 两条规则。
   */
  hiddenSubagents: Record<string, Record<string, true>>;
  /** 本轮 run 是否已出现首次 spawn：用于判定「模型开始新一批子代理」（agent.state=accepted 时清零） */
  spawnedThisRun: Record<string, true>;
  /** swarm 合成轮状态（sessionId → toolCallId → 条目；subagent.synthesis 事件驱动） */
  syntheses: Record<string, Record<string, LiveSubagentSynthesis>>;
  activities: Record<string, LiveActivityEntry>;
  /** 压缩检查点标记（sessionId → 标记数组，时间升序；运行中占位至多一个，沉降至多保留 CAP 条） */
  compactions: Record<string, CompactionMarker[]>;
}

const INITIAL_STATE: LiveState = { subagents: {}, hiddenSubagents: {}, spawnedThisRun: {}, syntheses: {}, activities: {}, compactions: {} };
const EMPTY_ACTIVITY: LiveActivityEntry = { outstanding: [] };

/** 每会话已沉降压缩标记上限（运行中占位不计）：超出丢最旧 */
const LIVE_COMPACTION_CAP = 10;
/** 每会话隐藏子代理标识上限：长跑反复清批/清空时防止 Set 式 Map 无限增长。 */
const HIDDEN_SUBAGENTS_CAP = 512;
/** 每会话 swarm 合成轮状态上限（正常远小于此值，只防长跑无限累积）。 */
const LIVE_SYNTHESIS_CAP = 100;
/** 运行中占位 id：同一会话同时至多一次压缩（server 对运行中/并发 409），沉降时原位替换同 id 保持 React key 稳定 */
const LIVE_COMPACTION_ID = "compaction:live";

export const liveStore = createStore<LiveState>(INITIAL_STATE);

function removeKey<T>(previous: Record<string, T>, id: string): Record<string, T> {
  if (!(id in previous)) return previous;
  const { [id]: _removed, ...remaining } = previous;
  return remaining;
}

/** 保留最近 cap 个键（插入序）；未超限返回原引用，避免无谓重渲。 */
function capRecord<T>(record: Record<string, T>, cap: number): Record<string, T> {
  const keys = Object.keys(record);
  if (keys.length <= cap) return record;
  return Object.fromEntries(keys.slice(keys.length - cap).map((key) => [key, record[key]!]));
}

/** 合并实时条目与服务端快照：终态优先，字段取更完整/更新的一方。 */
function mergeHydratedRun(current: LiveSubagentRun, incoming: LiveSubagentRun): LiveSubagentRun {
  const status = current.status !== "running" ? current.status : incoming.status;
  const turns = Math.max(current.turns, incoming.turns);
  const toolsUsed = incoming.toolsUsed.length > current.toolsUsed.length ? incoming.toolsUsed : current.toolsUsed;
  const prompt = current.prompt || incoming.prompt;
  const agent = current.agent ?? incoming.agent;
  const role = current.role ?? incoming.role;
  const model = current.model ?? incoming.model;
  const swarm = current.swarm ?? incoming.swarm;
  const background = current.background ?? incoming.background;
  const error = current.error ?? incoming.error;
  const changed = status !== current.status
    || turns !== current.turns
    || toolsUsed !== current.toolsUsed
    || prompt !== current.prompt
    || agent !== current.agent
    || role !== current.role
    || model !== current.model
    || swarm !== current.swarm
    || background !== current.background
    || error !== current.error;
  if (!changed) return current;
  return {
    taskId: current.taskId,
    toolCallId: current.toolCallId,
    prompt,
    ...(agent ? { agent } : {}),
    ...(role ? { role } : {}),
    ...(model ? { model } : {}),
    ...(swarm ? { swarm } : {}),
    ...(background ? { background: true } : {}),
    status,
    turns,
    toolsUsed,
    ...(error ? { error } : {}),
  };
}

export const live = {
  /** subagent.started/progress/finished 维护条目（终态保留，供子代理面板会话级历史） */
  applySubagentEvent(event: AppEvent, onStarted?: (sessionId: string, payload: SubagentStartedEvent) => void): void {
    const sessionId = event.sessionId;
    if (!sessionId) return;
    if (event.type === "subagent.started") {
      const payload = event.payload as SubagentStartedEvent;
      liveStore.set((previous) => {
        const sessionRuns = previous.subagents[sessionId] ?? {};
        const firstSpawnOfRun = previous.spawnedThisRun[sessionId] !== true;
        // 新一轮 run 的首次 spawn：清掉上一批的已终态子代理（运行中的保留——否则并行运行会丢掉监控入口）。
        // 清掉的条目记进 hiddenSubagents，让面板里由消息推导的同批历史条目一起消失。
        const hidden = { ...previous.hiddenSubagents[sessionId] };
        let kept: Record<string, LiveSubagentRun> = sessionRuns;
        if (firstSpawnOfRun) {
          kept = {};
          for (const [taskId, run] of Object.entries(sessionRuns)) {
            if (run.status === "running") kept[taskId] = run;
          }
          for (const taskId of Object.keys(sessionRuns)) {
            if (!(taskId in kept)) hidden[taskId] = true;
          }
          // 组内条目全被丢弃才按 toolCallId 隐藏：否则会连带把同组仍在运行的条目
          // （部分完成的 swarm）一起从标签条/面板过滤掉
          for (const toolCallId of new Set(Object.values(sessionRuns).map((run) => run.toolCallId))) {
            if (!Object.values(kept).some((run) => run.toolCallId === toolCallId)) hidden[toolCallId] = true;
          }
        }
        const cappedHidden = capRecord(hidden, HIDDEN_SUBAGENTS_CAP);
        return {
          spawnedThisRun: { ...previous.spawnedThisRun, [sessionId]: true },
          hiddenSubagents: { ...previous.hiddenSubagents, [sessionId]: cappedHidden },
          subagents: {
            ...previous.subagents,
            [sessionId]: capLiveSubagentRuns({
              ...kept,
              [payload.taskId]: {
                taskId: payload.taskId,
                toolCallId: payload.toolCallId,
                prompt: payload.prompt,
                ...(payload.agent ? { agent: payload.agent } : {}),
                ...(payload.role ? { role: payload.role } : {}),
                ...(payload.model ? { model: payload.model } : {}),
                ...(payload.swarm ? { swarm: payload.swarm } : {}),
                ...(payload.background ? { background: true } : {}),
                status: "running",
                turns: 0,
                toolsUsed: [],
              },
            }, LIVE_SUBAGENT_CAP),
          },
        };
      });
      onStarted?.(sessionId, payload);
      return;
    }
    if (event.type === "subagent.progress") {
      const payload = event.payload as SubagentProgressEvent;
      liveStore.set((previous) => {
        const sessionRuns = previous.subagents[sessionId];
        const run = sessionRuns?.[payload.taskId];
        if (!sessionRuns || !run) return {};
        return {
          subagents: { ...previous.subagents, [sessionId]: { ...sessionRuns, [payload.taskId]: { ...run, turns: payload.turns, toolsUsed: Array.isArray(payload.toolsUsed) ? payload.toolsUsed : [] } } },
        };
      });
      return;
    }
    if (event.type === "subagent.finished") {
      const payload = event.payload as SubagentFinishedEvent;
      liveStore.set((previous) => {
        const sessionRuns = previous.subagents[sessionId];
        const run = sessionRuns?.[payload.taskId];
        if (!sessionRuns || !run) return {};
        return {
          subagents: {
            ...previous.subagents,
            [sessionId]: {
              ...sessionRuns,
              [payload.taskId]: {
                ...run,
                status: payload.status,
                ...(payload.turns !== undefined ? { turns: payload.turns } : {}),
                ...(payload.toolsUsed ? { toolsUsed: payload.toolsUsed } : {}),
                ...(payload.error ? { error: payload.error } : {}),
              },
            },
          },
        };
      });
      return;
    }
    if (event.type === "subagent.synthesis") {
      const payload = event.payload as SubagentSynthesisEvent;
      liveStore.set((previous) => ({
        syntheses: {
          ...previous.syntheses,
          [sessionId]: capRecord({
            ...previous.syntheses[sessionId],
            [payload.toolCallId]: {
              toolCallId: payload.toolCallId,
              status: payload.phase === "started" ? "running" : payload.status ?? "done",
              ...(payload.model ? { model: payload.model } : {}),
              ...(payload.error ? { error: payload.error } : {}),
            },
          }, LIVE_SYNTHESIS_CAP),
        },
      }));
    }
  },

  /**
   * 把服务端子代理运行快照合并进 live-store（页面刷新/重连/WS resync 后的水合）：
   * - 保留已有实时条目，只补缺失的运行；
   * - 同一 taskId：终态优先于 running（服务端可能已知客户端漏掉的完成事件），
   *   turns/toolsUsed 取更完整的一份，缺失的 agent/role/model/swarm/prompt 由快照补齐；
   * - 已被 /clear 或新批次隐藏的 taskId/toolCallId 不重新引入。
   */
  hydrateSubagentRuns(sessionId: string, runs: readonly LiveSubagentRun[]): void {
    if (runs.length === 0) return;
    liveStore.set((previous) => {
      const existing = previous.subagents[sessionId] ?? {};
      const hidden = previous.hiddenSubagents[sessionId];
      let next = existing;
      let changed = false;
      for (const incoming of runs) {
        if (!incoming || typeof incoming.taskId !== "string" || !incoming.taskId || typeof incoming.toolCallId !== "string" || !incoming.toolCallId) continue;
        if (hidden?.[incoming.taskId] || hidden?.[incoming.toolCallId]) continue;
        const current = next[incoming.taskId];
        if (!current) {
          next = { ...next, [incoming.taskId]: incoming };
          changed = true;
          continue;
        }
        const merged = mergeHydratedRun(current, incoming);
        if (merged !== current) {
          next = { ...next, [incoming.taskId]: merged };
          changed = true;
        }
      }
      if (!changed) return {};
      return { subagents: { ...previous.subagents, [sessionId]: capLiveSubagentRuns(next) } };
    });
  },

  /** agent.state / tool.start / tool.end 维护会话实时活动 */
  applyActivityEvent(event: AppEvent): void {
    const sessionId = event.sessionId;
    if (!sessionId) return;
    if (event.type === "agent.state") {
      const payload = event.payload as { state?: string; since?: string };
      if (!payload.state) return;
      const state = payload.state;
      liveStore.set((previous) => {
        const entry = previous.activities[sessionId] ?? EMPTY_ACTIVITY;
        // 新一轮开始或进入终态时清空未结束工具（防御 tool.end 丢失）
        const resetTools = INACTIVE_STATES.has(state) || state === "accepted" || state === "starting";
        return {
          // 新一轮 run 开始（accepted）：清掉「本轮已有 spawn」标记，首个 spawn 时清理上一批终态条目。
          // 进入终态也清掉：下一轮 accepted 不再需要它，避免按会话常驻一个布尔键。
          ...(state === "accepted" || INACTIVE_STATES.has(state) ? { spawnedThisRun: removeKey(previous.spawnedThisRun, sessionId) } : {}),
          activities: {
            ...previous.activities,
            [sessionId]: {
              state,
              ...(payload.since ? { since: Date.parse(payload.since) } : entry.since !== undefined ? { since: entry.since } : {}),
              outstanding: resetTools ? [] : entry.outstanding,
            },
          },
        };
      });
      return;
    }
    if (event.type === "tool.start") {
      const payload = event.payload as { toolCallId?: string; name?: string };
      if (!payload.toolCallId || !payload.name) return;
      const tool = { id: payload.toolCallId, name: payload.name };
      liveStore.set((previous) => {
        const entry = previous.activities[sessionId] ?? EMPTY_ACTIVITY;
        if (entry.outstanding.some((item) => item.id === tool.id)) return {};
        return { activities: { ...previous.activities, [sessionId]: { ...entry, outstanding: [...entry.outstanding, tool] } } };
      });
      return;
    }
    if (event.type === "tool.end") {
      const payload = event.payload as { toolCallId?: string };
      if (!payload.toolCallId) return;
      liveStore.set((previous) => {
        const entry = previous.activities[sessionId];
        if (!entry || !entry.outstanding.some((item) => item.id === payload.toolCallId)) return {};
        return { activities: { ...previous.activities, [sessionId]: { ...entry, outstanding: entry.outstanding.filter((item) => item.id !== payload.toolCallId) } } };
      });
    }
  },

  /** context.compacting/compacted/compact_failed 维护压缩检查点标记（运行中→原位沉降/失败） */
  applyCompactionEvent(event: AppEvent): void {
    const sessionId = event.sessionId;
    if (!sessionId) return;
    if (event.type === "context.compacting") {
      const payload = event.payload as { mode?: string; forced?: boolean };
      const marker: CompactionMarker = {
        id: LIVE_COMPACTION_ID,
        uptoIndex: -1,
        mode: (payload.mode as CompactionMode | undefined) ?? "overview",
        forced: payload.forced === true,
        createdAt: new Date().toISOString(),
        status: "running",
      };
      liveStore.set((previous) => ({
        compactions: {
          ...previous.compactions,
          [sessionId]: [...(previous.compactions[sessionId] ?? []).filter((item) => item.status !== "running"), marker],
        },
      }));
      return;
    }
    if (event.type === "context.compacted") {
      const payload = event.payload as { mode?: string; uptoIndex?: number; uptoMessageId?: string; forced?: boolean; createdAt?: string };
      const createdAt = typeof payload.createdAt === "string" ? payload.createdAt : new Date().toISOString();
      liveStore.set((previous) => {
        const list = previous.compactions[sessionId] ?? [];
        const running = list.find((item) => item.status === "running");
        // 沉降：id 与账本记录一致（`compaction:<createdAt>`），ContextView 刷新后由还原版（带摘要）取代
        const settled: CompactionMarker = {
          id: `compaction:${createdAt}`,
          uptoIndex: Number.isSafeInteger(payload.uptoIndex) ? payload.uptoIndex! : -1,
          ...(typeof payload.uptoMessageId === "string" && payload.uptoMessageId ? { uptoMessageId: payload.uptoMessageId } : {}),
          mode: (payload.mode as CompactionMode | undefined) ?? running?.mode ?? "overview",
          forced: payload.forced === true || running?.forced === true,
          createdAt,
          status: "settled",
        };
        const rest = list.filter((item) => item.status !== "running" && item.id !== settled.id);
        return { compactions: { ...previous.compactions, [sessionId]: [...rest, settled].slice(-LIVE_COMPACTION_CAP) } };
      });
      return;
    }
    if (event.type === "context.compact_skipped") {
      // 自动压缩触发但无可压区段：撤掉运行中占位，不生成失败检查点（账本没有变化）。
      liveStore.set((previous) => {
        const list = previous.compactions[sessionId] ?? [];
        const rest = list.filter((item) => item.status !== "running");
        return rest.length === list.length ? {} : { compactions: { ...previous.compactions, [sessionId]: rest } };
      });
      return;
    }
    if (event.type === "context.compact_failed") {
      const payload = event.payload as { message?: string };
      liveStore.set((previous) => {
        const list = previous.compactions[sessionId] ?? [];
        const running = list.find((item) => item.status === "running");
        if (!running) return {};
        const failed: CompactionMarker = {
          ...running,
          id: `compaction:failed:${new Date().toISOString()}`,
          status: "failed",
          ...(typeof payload.message === "string" ? { error: payload.message } : {}),
        };
        return { compactions: { ...previous.compactions, [sessionId]: [...list.filter((item) => item !== running), failed] } };
      });
    }
  },

  /** /compact 的 POST 沉降（无 compacted 事件的空跑/拒绝兜底）：清除运行中占位，不留残痕 */
  clearRunningCompaction(sessionId: string): void {
    liveStore.set((previous) => {
      const list = previous.compactions[sessionId];
      if (!list?.some((item) => item.status === "running")) return {};
      return { compactions: { ...previous.compactions, [sessionId]: list.filter((item) => item.status !== "running") } };
    });
  },

  /** 失败检查点行的关闭按钮 */
  dismissCompaction(sessionId: string, id: string): void {
    liveStore.set((previous) => {
      const list = previous.compactions[sessionId];
      if (!list?.some((item) => item.id === id)) return {};
      return { compactions: { ...previous.compactions, [sessionId]: list.filter((item) => item.id !== id) } };
    });
  },

  /**
   * `/clear`（context.cleared）：把该会话的子代理整体清空——实时条目移除，且把它们的
   * taskId/toolCallId 记进 hiddenSubagents，使面板中由消息推导的同批历史条目一并消失
   * （/clear 语义是「上下文已清空」，旧子代理不应继续占据标签条与面板；对话里的工具卡
   * 仍保留，需要时还能回看结果）。
   */
  clearSubagentRuns(sessionId: string): void {
    liveStore.set((previous) => {
      const sessionRuns = previous.subagents[sessionId];
      if (!sessionRuns || Object.keys(sessionRuns).length === 0) return {};
      const hidden = { ...previous.hiddenSubagents[sessionId] };
      for (const id of subagentRunIds(sessionRuns)) hidden[id] = true;
      return {
        subagents: { ...previous.subagents, [sessionId]: {} },
        hiddenSubagents: { ...previous.hiddenSubagents, [sessionId]: capRecord(hidden, HIDDEN_SUBAGENTS_CAP) },
        // 已清空：下一个 spawn 重新算「本批首次」，无需再清（也不该误清新批次）
        spawnedThisRun: removeKey(previous.spawnedThisRun, sessionId),
      };
    });
  },

  /**
   * 会话列表刷新后按 id 收敛实时数据：删除已不在列表中的会话条目（归档/远端删除等）。
   * 只做键过滤，不动仍在列表里的运行状态。
   */
  retainSessions(ids: ReadonlySet<string>): void {
    const filter = <T>(record: Record<string, T>): Record<string, T> => {
      let changed = false;
      const next: Record<string, T> = {};
      for (const [sessionId, value] of Object.entries(record)) {
        if (ids.has(sessionId)) next[sessionId] = value;
        else changed = true;
      }
      return changed ? next : record;
    };
    liveStore.set((previous) => {
      const subagents = filter(previous.subagents);
      const hiddenSubagents = filter(previous.hiddenSubagents);
      const spawnedThisRun = filter(previous.spawnedThisRun);
      const syntheses = filter(previous.syntheses);
      const activities = filter(previous.activities);
      const compactions = filter(previous.compactions);
      if (subagents === previous.subagents
        && hiddenSubagents === previous.hiddenSubagents
        && spawnedThisRun === previous.spawnedThisRun
        && syntheses === previous.syntheses
        && activities === previous.activities
        && compactions === previous.compactions) return {};
      return { subagents, hiddenSubagents, spawnedThisRun, syntheses, activities, compactions };
    });
  },

  /** 会话删除：清理实时数据 */
  removeSession(sessionId: string): void {
    liveStore.set((previous) => ({
      subagents: removeKey(previous.subagents, sessionId),
      hiddenSubagents: removeKey(previous.hiddenSubagents, sessionId),
      spawnedThisRun: removeKey(previous.spawnedThisRun, sessionId),
      syntheses: removeKey(previous.syntheses, sessionId),
      activities: removeKey(previous.activities, sessionId),
      compactions: removeKey(previous.compactions, sessionId),
    }));
  },
};

/** 活动条目 → 展示信息（LiveActivityBar/StatusBar 共用） */
export function deriveActivityInfo(entry: LiveActivityEntry | undefined): LiveActivityInfo | undefined {
  if (!entry) return undefined;
  const latest = entry.outstanding.at(-1);
  return {
    ...(entry.state !== undefined ? { state: entry.state } : {}),
    ...(entry.since !== undefined ? { since: entry.since } : {}),
    ...(latest ? { currentTool: latest.name } : {}),
    toolCount: entry.outstanding.length,
  };
}

const EMPTY_RUNS: Record<string, LiveSubagentRun> = {};

/** React 绑定：某会话的实时子代理运行（引用稳定，无更新不抖动） */
export function useLiveSubagentRuns(sessionId: string | undefined): Record<string, LiveSubagentRun> {
  return useStore(liveStore, (state) => (sessionId ? state.subagents[sessionId] : undefined) ?? EMPTY_RUNS);
}

const EMPTY_HIDDEN: Record<string, true> = {};

/** React 绑定：某会话被移除（清批/清空）的子代理标识，供面板与标签条过滤历史条目 */
export function useHiddenSubagentTasks(sessionId: string | undefined): Record<string, true> {
  return useStore(liveStore, (state) => (sessionId ? state.hiddenSubagents[sessionId] : undefined) ?? EMPTY_HIDDEN);
}

/** React 绑定：某次 spawn_swarm 调用的合成轮状态（无合成轮时 undefined） */
export function useLiveSubagentSynthesis(sessionId: string | undefined, toolCallId: string | undefined): LiveSubagentSynthesis | undefined {
  return useStore(liveStore, (state) => (sessionId && toolCallId ? state.syntheses[sessionId]?.[toolCallId] : undefined));
}

/** React 绑定：某会话的实时活动条目（用 deriveActivityInfo 派生展示信息） */
export function useLiveActivityEntry(sessionId: string | undefined): LiveActivityEntry | undefined {
  return useStore(liveStore, (state) => (sessionId ? state.activities[sessionId] : undefined));
}

const EMPTY_COMPACTIONS: CompactionMarker[] = [];

/** React 绑定：某会话的压缩检查点实时标记（引用稳定，无更新不抖动） */
export function useLiveCompactions(sessionId: string | undefined): CompactionMarker[] {
  return useStore(liveStore, (state) => (sessionId ? state.compactions[sessionId] : undefined) ?? EMPTY_COMPACTIONS);
}
