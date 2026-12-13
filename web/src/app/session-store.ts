import type { AgentErrorPayload, ContextUsage, ContextWatermark } from "../lib/contracts";
import { applyDiagnosticsBadgeUpdate, clearDiagnosticsBadge } from "../lib/diagnostics";
import { isBusyState } from "../lib/agent-state";
import { createStore } from "./store";

/** WS 即时权限卡（permission.request 到达即渲染）；与服务端待决列表按 requestId 去重合并 */
export interface PendingPermission {
  requestId: string;
  tool: string;
  input: Record<string, unknown>;
}

/**
 * 按会话键控的运行态（WS 事件驱动，REST 之外）：
 * agent 状态、上下文水位/用量、运行失败、Problems 角标、即时权限卡。
 * 事件路由（event-router）写入；任意组件经 useStore 选择器读取，消灭 props 透传。
 */
interface SessionMetaState {
  agentStates: Record<string, string>;
  watermarks: Record<string, ContextWatermark>;
  usages: Record<string, ContextUsage>;
  /** 上一轮 provider 调用用量：前缀复用率的分母（上一轮总输入）与本地回退来源。 */
  previousUsages: Record<string, ContextUsage>;
  runFailures: Record<string, AgentErrorPayload>;
  problemsBadges: Record<string, number>;
  /** 当前会话的 WS 即时权限卡（切换会话/resync 时清空，由服务端列表重建） */
  pendingPermissions: PendingPermission[];
  /**
   * 跨会话待办计数（会话列表角标）：`GET /api/sessions` 的 attention 播种，
   * 之后按 permission.request/resolved、interaction.requested/answered 增量维护；
   * run 终态时清掉该会话的计数（此时不可能还挂着待答）。
   */
  attention: Record<string, AttentionCounts>;
}

export interface AttentionCounts {
  permissions: number;
  interactions: number;
}

const INITIAL_STATE: SessionMetaState = {
  agentStates: {},
  watermarks: {},
  usages: {},
  previousUsages: {},
  runFailures: {},
  problemsBadges: {},
  pendingPermissions: [],
  attention: {},
};

export const sessionStore = createStore<SessionMetaState>(INITIAL_STATE);

function removeKey<T>(previous: Record<string, T>, id: string): Record<string, T> {
  if (!(id in previous)) return previous;
  const { [id]: _removed, ...remaining } = previous;
  return remaining;
}

/** 同一次调用的重复 usage 帧不应把上一轮覆盖成自己（流式端点可能多次上报终态）。 */
function sameUsage(a: ContextUsage, b: ContextUsage): boolean {
  return a.inputTokens === b.inputTokens
    && a.outputTokens === b.outputTokens
    && a.cacheRead === b.cacheRead
    && a.cacheWrite === b.cacheWrite;
}

export const sessionMeta = {
  setAgentState(sessionId: string, state: string): void {
    sessionStore.set((previous) => ({ agentStates: { ...previous.agentStates, [sessionId]: state } }));
  },
  /** resync 对齐服务端真相后清除本地残留的 busy 态（服务端无活跃 run） */
  clearAgentStateIfIdle(sessionId: string): void {
    sessionStore.set((previous) => {
      if (!isBusyState(previous.agentStates[sessionId])) return {};
      return { agentStates: removeKey(previous.agentStates, sessionId) };
    });
  },
  setWatermark(sessionId: string, watermark: ContextWatermark): void {
    sessionStore.set((previous) => ({ watermarks: { ...previous.watermarks, [sessionId]: watermark } }));
  },
  setUsage(sessionId: string, usage: ContextUsage): void {
    sessionStore.set((previous) => {
      const current = previous.usages[sessionId];
      const previousUsages = current && !sameUsage(current, usage)
        ? { ...previous.previousUsages, [sessionId]: current }
        : previous.previousUsages;
      return { usages: { ...previous.usages, [sessionId]: usage }, previousUsages };
    });
  },
  setRunFailure(sessionId: string, failure: AgentErrorPayload): void {
    sessionStore.set((previous) => ({ runFailures: { ...previous.runFailures, [sessionId]: failure } }));
  },
  clearRunFailure(sessionId: string): void {
    sessionStore.set((previous) => ({ runFailures: removeKey(previous.runFailures, sessionId) }));
  },
  /** 清除会话实时水位：账本被改动（压缩/清空/驱逐/恢复）后让显示回落到 REST stats 事实 */
  clearWatermark(sessionId: string): void {
    sessionStore.set((previous) => ({ watermarks: removeKey(previous.watermarks, sessionId) }));
  },
  bumpProblemsBadge(sessionId: string, failed: number): void {
    sessionStore.set((previous) => ({ problemsBadges: applyDiagnosticsBadgeUpdate(previous.problemsBadges, sessionId, failed) }));
  },
  clearProblemsBadge(sessionId: string): void {
    sessionStore.set((previous) => ({ problemsBadges: clearDiagnosticsBadge(previous.problemsBadges, sessionId) }));
  },
  upsertPermission(request: PendingPermission): void {
    sessionStore.set((previous) => ({
      pendingPermissions: [...previous.pendingPermissions.filter((item) => item.requestId !== request.requestId), request],
    }));
  },
  removePermission(requestId: string): void {
    sessionStore.set((previous) => ({
      pendingPermissions: previous.pendingPermissions.filter((item) => item.requestId !== requestId),
    }));
  },
  clearPermissions(): void {
    sessionStore.set({ pendingPermissions: [] });
  },
  /**
   * `GET /api/sessions` 的 attention 播种：整表替换（服务端是唯一真相），
   * 期间到达的 WS 增量会在下一轮播种时被纠正，不会长期漂移。
   */
  seedAttention(sessions: Array<{ id: string; attention?: AttentionCounts }>): void {
    const attention: Record<string, AttentionCounts> = {};
    for (const session of sessions) {
      const counts = session.attention;
      if (counts && (counts.permissions > 0 || counts.interactions > 0)) attention[session.id] = { ...counts };
    }
    sessionStore.set({ attention });
  },
  /** WS 增量：新增/解除一条待办（kind：权限或交互；握手失败/取消都会走到这里） */
  bumpAttention(sessionId: string, kind: keyof AttentionCounts, delta: 1 | -1): void {
    sessionStore.set((previous) => {
      const current = previous.attention[sessionId] ?? { permissions: 0, interactions: 0 };
      const next = Math.max(0, current[kind] + delta);
      const counts = { ...current, [kind]: next };
      if (counts.permissions === 0 && counts.interactions === 0) {
        return { attention: removeKey(previous.attention, sessionId) };
      }
      return { attention: { ...previous.attention, [sessionId]: counts } };
    });
  },
  /** run 终态：该会话不可能还挂着待答（未答的交互随 run 中止作废），清掉角标 */
  clearAttention(sessionId: string): void {
    sessionStore.set((previous) => ({ attention: removeKey(previous.attention, sessionId) }));
  },
  /** 会话列表刷新后删除已不存在的会话键（归档/远端删除等），避免按会话 Map 随历史增长。 */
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
    sessionStore.set((previous) => {
      const agentStates = filter(previous.agentStates);
      const watermarks = filter(previous.watermarks);
      const usages = filter(previous.usages);
      const previousUsages = filter(previous.previousUsages);
      const runFailures = filter(previous.runFailures);
      const problemsBadges = filter(previous.problemsBadges);
      const attention = filter(previous.attention);
      if (agentStates === previous.agentStates
        && watermarks === previous.watermarks
        && usages === previous.usages
        && previousUsages === previous.previousUsages
        && runFailures === previous.runFailures
        && problemsBadges === previous.problemsBadges
        && attention === previous.attention) return {};
      return { agentStates, watermarks, usages, previousUsages, runFailures, problemsBadges, attention };
    });
  },

  /** 会话删除：清理全部按会话键控的条目 */
  removeSession(sessionId: string): void {
    sessionStore.set((previous) => ({
      agentStates: removeKey(previous.agentStates, sessionId),
      watermarks: removeKey(previous.watermarks, sessionId),
      usages: removeKey(previous.usages, sessionId),
      previousUsages: removeKey(previous.previousUsages, sessionId),
      runFailures: removeKey(previous.runFailures, sessionId),
      problemsBadges: removeKey(previous.problemsBadges, sessionId),
      attention: removeKey(previous.attention, sessionId),
    }));
  },
};
