import type { QueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import type {
  AgentErrorPayload, AppEvent, BackgroundTaskInfo, ContextUsage, ContextWatermark,
  ModelFallbackPayload, PendingPermission, Session, TodoItem,
} from "../lib/contracts";
import { agentErrorToastText } from "../lib/agent-error";
import { compactionModeText } from "../lib/compaction";
import { INACTIVE_STATES, isBusyState } from "../lib/agent-state";
import type { NotificationKind, NotificationTarget } from "../lib/notifications";
import { qk } from "./queries";
import { sessionMeta } from "./session-store";
import type { StreamBuffer } from "../chat/stream-buffer";

/**
 * 写类事件（scm.updated / run 终态）的合并重取窗口。
 * agent 在一个 run 内可能连续写很多文件，每次都立即重取会让 SCM 的 git status（大仓库全树扫描）
 * 与文件树目录请求成倍放大；这里先把相关查询标脏（refetchType: "none"，不立即取数），
 * 静默 400ms 后对活动查询统一重取一次——用户看到的仍是「自动刷新」，但一次批量写入只付一次成本。
 * 面板上的显式操作（提交/暂存/刷新按钮）不走这里，仍是立即刷新。
 */
const COALESCE_REFETCH_MS = 400;
const pendingRefetches = new Map<string, { timer: ReturnType<typeof setTimeout>; keys: Set<string>; waiters: Array<() => void> }>();

/**
 * 合并重取：先把相关查询标脏（refetchType:"none"，不立即取数），静默 400ms 后对活动查询
 * 统一重取一次。返回的 Promise 在合并后的实际重取完成时兑现（永不拒绝）——idle 收尾等
 * 「等持久化拉完再撤临时流」的语义据此保持。
 */
function scheduleCoalescedRefetch(queryClient: QueryClient, sessionId: string, keys: string[]): Promise<void> {
  for (const key of keys) queryClient.invalidateQueries({ queryKey: [key, sessionId], refetchType: "none" });
  const pending = pendingRefetches.get(sessionId);
  if (pending) clearTimeout(pending.timer);
  const merged = new Set([...(pending?.keys ?? []), ...keys]);
  const waiters = [...(pending?.waiters ?? [])];
  const done = new Promise<void>((resolve) => waiters.push(resolve));
  const timer = setTimeout(() => {
    pendingRefetches.delete(sessionId);
    void Promise.all([...merged].map((key) => queryClient.refetchQueries({ queryKey: [key, sessionId], type: "active" })))
      .finally(() => { for (const waiter of waiters) waiter(); });
  }, COALESCE_REFETCH_MS);
  pendingRefetches.set(sessionId, { timer, keys: merged, waiters });
  return done;
}

export interface EventRouterDeps {
  queryClient: QueryClient;
  getCurrentSessionId(): string | undefined;
  /** 会话列表快照（完成通知/桌面通知的标题来源） */
  getSessions(): Session[] | undefined;
  t(chinese: string, english: string): string;
  notify(text: string, kind?: NotificationKind): void;
  pushEventNotification(text: string, kind: NotificationKind, target?: NotificationTarget): void;
  /** 页面失焦时的系统通知（权限待批/交互待答/run 终态）；失焦门控与权限检查在装配层 */
  desktopNotify?(info: { sessionId: string; title: string; body: string }): void;
  applyRunEvent(event: AppEvent): void;
  applyActivityEvent(event: AppEvent): void;
  applySubagentEvent(event: AppEvent): void;
  /** 压缩检查点标记写入（live-store.applyCompactionEvent 的装配注入） */
  applyCompactionEvent(event: AppEvent): void;
  /** 清除某会话「运行中」压缩占位（live-store.clearRunningCompaction 的装配注入；终态/自愈路径用） */
  clearRunningCompaction(sessionId: string): void;
  /** `/clear` 上下文清空：清掉该会话的子代理运行与标签条（live-store.clearSubagentRuns 的装配注入） */
  clearSubagentRuns(sessionId: string): void;
  stream: StreamBuffer;
  /** resync 命中当前会话时的附加清理（分页缓存等，由聊天视图装配注入） */
  onResyncCurrent?(sessionId: string): void;
  /** 其他客户端删除会话：清理按会话键控的前端状态并按需切换当前会话。 */
  onSessionDeleted?(sessionId: string): void;
}

export interface EventRouter {
  route(event: AppEvent): void;
  /** 会话删除后清理完成检测残留 */
  forgetSession(sessionId: string): void;
  /** 应用装配卸载：取消所有挂起的合并重取并兑现等待者，避免定时器/闭包泄漏 */
  dispose(): void;
}

/**
 * WS 事件 → 应用副作用的路由（旧 App.handleSessionEvent 的框架无关移植）：
 * queryClient 失效/直写、session-store 运行态、流式缓冲、通知。
 * 全局订阅：服务端在未传 sessionId 时全量推送，这里按 event.sessionId 分发。
 */
export function createEventRouter(deps: EventRouterDeps): EventRouter {
  const { queryClient, t } = deps;
  // agent 完成检测（通知中心）：记录每个会话上一状态，busy→idle 视为一轮任务完成
  const lastStates: Record<string, string> = {};

  const sessionTitle = (sessionId: string): string =>
    deps.getSessions()?.find((session) => session.id === sessionId)?.title ?? sessionId;

  const route = (event: AppEvent): void => {
    const currentId = deps.getCurrentSessionId();
    deps.applyRunEvent(event);
    deps.applyActivityEvent(event);

    if (event.type === "resync.required") {
      // 事件流为全局订阅：按事件所属会话刷新，默认回退当前会话。
      const targetId = event.sessionId ?? currentId;
      // resync 表示事件历史出现缺口/服务端重启：本地流式缓冲可能对应已结束或
      // 已不存在的 run，先清掉再以 REST/后续事件重建，避免永久停在“正在输出”。
      if (targetId) deps.stream.clear(targetId);
      if (targetId === currentId) {
        // 本地即时权限卡清掉，由服务端待决列表（invalidate 后重取）重建
        sessionMeta.clearPermissions();
        if (targetId) deps.onResyncCurrent?.(targetId);
      }
      queryClient.invalidateQueries({ queryKey: qk.session(targetId ?? "") });
      queryClient.invalidateQueries({ queryKey: ["context", targetId] });
      queryClient.invalidateQueries({ queryKey: ["checkpoints", targetId] });
      queryClient.invalidateQueries({ queryKey: ["todos", targetId] });
      queryClient.invalidateQueries({ queryKey: ["timeline-state", targetId] });
      queryClient.invalidateQueries({ queryKey: ["tasks", targetId] });
      if (targetId) queryClient.invalidateQueries({ queryKey: qk.subagentRuns(targetId) });
      queryClient.invalidateQueries({ queryKey: ["diagnostics", targetId] });
      queryClient.invalidateQueries({ queryKey: ["scm-status", targetId] });
      queryClient.invalidateQueries({ queryKey: ["scm-worktrees", targetId] });
      queryClient.invalidateQueries({ queryKey: ["permissions", targetId] });
      queryClient.invalidateQueries({ queryKey: ["interactions", targetId] });
      queryClient.invalidateQueries({ queryKey: ["queue", targetId] });
      if (targetId) {
        queryClient.invalidateQueries({ queryKey: qk.run(targetId) });
        // 幽灵运行态修复：resync（事件缺口/服务端重启）后以服务端真相对齐本地
        // agentStates 与 run 缓存；服务端无 run（null）时清掉本地残留的 busy 态。
        const reconcileId = targetId;
        api.run(reconcileId)
          .then((run) => {
            queryClient.setQueryData(qk.run(reconcileId), run);
            // 服务端无 run（null）：清掉本地残留的 busy 态，压缩必然已终止
            if (!run) {
              sessionMeta.clearAgentStateIfIdle(reconcileId);
              deps.clearRunningCompaction(reconcileId);
              return;
            }
            sessionMeta.setAgentState(reconcileId, run.state);
            // 服务端 run 已是终态：该会话不可能仍在压缩，清除滞留的运行中占位
            if (INACTIVE_STATES.has(run.state)) deps.clearRunningCompaction(reconcileId);
          })
          .catch(() => {
            queryClient.setQueryData(qk.run(reconcileId), undefined);
            sessionMeta.clearAgentStateIfIdle(reconcileId);
            // 请求失败（服务端重启/不可达）：压缩必然已终止，清除滞留的运行中占位
            deps.clearRunningCompaction(reconcileId);
          });
      }
      return;
    }

    // agent.state 跨会话跟踪：驱动侧栏运行标记与头部状态徽章
    if (event.type === "agent.state" && event.sessionId) {
      const state = (event.payload as { state?: string }).state;
      if (state) {
        const previousState = lastStates[event.sessionId];
        lastStates[event.sessionId] = state;
        if (state === "idle" && previousState && isBusyState(previousState)) {
          deps.pushEventNotification(
            t(`会话任务已完成（${sessionTitle(event.sessionId)}）`, `Run finished (${sessionTitle(event.sessionId)})`),
            "info",
            { sessionId: event.sessionId, view: "sessions" },
          );
        }
        sessionMeta.setAgentState(event.sessionId, state);
        // 终态/空闲：run 已结束，压缩不可能仍在进行——清掉错过 context.compacted/
        // compact_failed 事件留下的「运行中」占位（WS 缺口自愈；跨会话同样生效）
        if (INACTIVE_STATES.has(state)) {
          deps.clearRunningCompaction(event.sessionId);
          // 会话已停止：不可能还挂着待答（run 中止会作废未答交互），清掉待办角标
          sessionMeta.clearAttention(event.sessionId);
          // 非当前会话的临时流不再需要保留（当前会话在 idle 收尾里 flush 后再清）
          if (event.sessionId !== currentId) deps.stream.clear(event.sessionId);
        }
        if (state === "thinking" || state === "starting" || state === "preparing_context") {
          sessionMeta.clearRunFailure(event.sessionId);
        }
      }
    }

    // run 终态事件（completed/failed/aborted，先于兼容用的 agent.state idle 发布）：
    // 同上自愈——压缩只可能发生在 run 内或 /compact POST 期间，run 已终态即不可能再有
    // 进行中的压缩，清掉滞留占位。跨会话生效（任意会话的终态都清）。
    if (event.sessionId && (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.aborted" || event.type === "run.budget_paused")) {
      deps.clearRunningCompaction(event.sessionId);
      // run 期间工作树可能被 bash/命令改动（这类改动不发 scm.updated）：终态补一次标脏，
      // 覆盖 SCM 面板与文件树（未挂载的查询只是标脏，不产生额外请求）。
      scheduleCoalescedRefetch(queryClient, event.sessionId, ["scm-status", "scm-worktrees", "scm-diff", "files", "file-content"]);
      if (event.sessionId !== currentId) deps.stream.clear(event.sessionId);
    }

    // 桌面通知：页面失焦时，权限待批/交互待答/run 终态弹系统通知（跨会话）
    if (event.sessionId && ["permission.request", "interaction.requested", "run.completed", "run.failed"].includes(event.type)) {
      const title0 = sessionTitle(event.sessionId);
      let title: string;
      let body = title0;
      if (event.type === "permission.request") {
        const tool = (event.payload as { tool?: string }).tool ?? "";
        title = t("权限待批准", "Permission needed");
        body = `${title0}：${tool}`;
      } else if (event.type === "interaction.requested") {
        const interactionTitle = (event.payload as { title?: string }).title ?? "";
        title = t("等待你的回复", "Input needed");
        body = `${title0}：${interactionTitle}`;
      } else if (event.type === "run.completed") {
        title = t("任务完成", "Run completed");
      } else {
        title = t("任务失败", "Run failed");
        const message = (event.payload as { error?: { message?: string } }).error?.message;
        body = message ? `${title0}：${message}` : title0;
      }
      deps.desktopNotify?.({ sessionId: event.sessionId, title, body });
    }

    // 上下文窗口水位跨会话跟踪：驱动会话头与上下文面板的占用 meter
    if (event.type === "context.watermark" && event.sessionId) {
      sessionMeta.setWatermark(event.sessionId, event.payload as ContextWatermark);
    }
    if (event.type === "context.usage" && event.sessionId) {
      sessionMeta.setUsage(event.sessionId, event.payload as ContextUsage);
    }
    // 子代理生命周期跨会话跟踪：驱动消息轨道实时卡片与子代理面板（终态保留）
    deps.applySubagentEvent(event);
    // 子代理每轮/每批工具结束后已追加转录：立即失效该会话的活动转录查询（打开中的标签页实时刷新）
    if (event.sessionId && (event.type === "subagent.progress" || event.type === "subagent.finished" || event.type === "subagent.message")) {
      queryClient.invalidateQueries({ queryKey: ["subagent-transcript", event.sessionId], refetchType: "active" });
    }
    if (event.type === "run.accepted" && event.sessionId) {
      sessionMeta.clearRunFailure(event.sessionId);
    }
    // 诊断更新：刷新 Problems 视图数据并更新角标；不弹窗不打断
    if (event.type === "diagnostics.updated" && event.sessionId) {
      queryClient.invalidateQueries({ queryKey: ["diagnostics", event.sessionId] });
      const failed = (event.payload as { summary?: { failed?: number } }).summary?.failed ?? 0;
      sessionMeta.bumpProblemsBadge(event.sessionId, failed);
      if (failed > 0) {
        deps.pushEventNotification(t(`诊断更新：${failed} 项失败`, `Diagnostics updated: ${failed} failure(s)`), "error", { sessionId: event.sessionId, view: "problems" });
      }
    }
    // 项目级执行配置默认不信任：server 每个会话只发一次，进通知中心并深链到开关。
    // 该事件可能属于后台会话，必须在按 currentId 过滤之前处理。
    if (event.type === "hook.project_config_untrusted") {
      const path = (event.payload as { path?: string }).path ?? ".owc/hooks.json";
      deps.pushEventNotification(
        t(
          `项目级执行配置未启用：已忽略 ${path}。确认项目可信后，可在 设置 → 服务信息 开启“信任项目级执行配置”。`,
          `Project-level exec config is off: ${path} was ignored. If you trust this project, enable “Trust project-level exec config” in Settings → Server info.`,
        ),
        "info",
        { settingsTab: "info" },
      );
    }
    // SCM 更新：刷新源代码管理面板数据；不弹窗不打断
    if (event.type === "scm.updated" && event.sessionId) {
      // 工具写文件/编辑器保存 → SCM 面板与文件树一起刷新（合并重取，见 scheduleCoalescedRefetch）
      scheduleCoalescedRefetch(queryClient, event.sessionId, ["scm-status", "scm-worktrees", "scm-diff", "files", "file-content"]);
      deps.pushEventNotification(t("源代码管理状态已更新", "Source control state updated"), "info", { sessionId: event.sessionId, view: "scm" });
    }
    if (event.type === "agent.error" && event.sessionId) {
      const payload = event.payload as Partial<AgentErrorPayload>;
      sessionMeta.setRunFailure(event.sessionId, {
        message: payload.message ?? t("未知错误", "unknown error"),
        ...(payload.kind ? { kind: payload.kind } : {}),
        retryable: payload.retryable === true,
      });
    }
    // 全局配置/目录事件无 sessionId，必须在按会话过滤之前处理。
    if (event.type === "server.settings_updated") {
      queryClient.invalidateQueries({ queryKey: qk.providers });
      queryClient.invalidateQueries({ queryKey: qk.settings });
      queryClient.invalidateQueries({ queryKey: qk.health });
      if (currentId) queryClient.invalidateQueries({ queryKey: ["context", currentId] });
    }
    if (event.type === "models.updated") {
      queryClient.invalidateQueries({ queryKey: qk.models });
      queryClient.invalidateQueries({ queryKey: qk.settings });
    }
    if (event.type === "provider_profiles.updated") {
      queryClient.invalidateQueries({ queryKey: qk.providerProfiles });
      queryClient.invalidateQueries({ queryKey: qk.providers });
      queryClient.invalidateQueries({ queryKey: qk.models });
      queryClient.invalidateQueries({ queryKey: qk.settings });
    }
    // MCP server 连接失败降级：该 server 工具未注入，给出告警
    if (event.type === "mcp.degraded" && event.sessionId === currentId) {
      deps.notify((event.payload as { message?: string }).message ?? t("MCP server 降级", "MCP server degraded"), "error");
    }
    // 上下文清空（/clear 命令）：刷新会话详情与上下文面板并提示；同时清空该会话的子代理
    // 运行与标签条（跨会话生效——清空语义与「当前会话」无关），对话里的工具卡仍可回看
    if (event.type === "context.cleared" && event.sessionId) {
      deps.clearSubagentRuns(event.sessionId);
      queryClient.invalidateQueries({ queryKey: qk.subagentRuns(event.sessionId) });
      if (event.sessionId === currentId) {
        deps.notify(t("上下文已清空（历史保留，子代理列表已清空）", "Context cleared (history retained, subagents cleared)"));
      }
    }
    // 上下文压缩开始（手动/自动）：压缩可能耗时（vault 多次快速模型调用），先给即时反馈；
    // 同时写入 live-store：消息流尾部出现运行中检查点行
    if (event.type === "context.compacting" && event.sessionId === currentId) {
      deps.applyCompactionEvent(event);
      const payload = event.payload as { mode?: string; forced?: boolean };
      deps.notify(t(`正在压缩上下文（${payload.forced ? "自动 · " : ""}${t(...compactionModeText(payload.mode ?? "overview"))}）…`, `Compacting context (${payload.forced ? "auto · " : ""}${t(...compactionModeText(payload.mode ?? "overview"))})…`));
    }
    // 上下文压缩（手动/自动）：运行中检查点行原位沉降为常驻行；刷新上下文面板并提示
    if (event.type === "context.compacted" && event.sessionId === currentId) {
      deps.applyCompactionEvent(event);
      const payload = event.payload as { mode?: string; forced?: boolean };
      const modeLabel = payload.mode === "truncated" ? t(...compactionModeText("truncated")) : t(...compactionModeText(payload.mode ?? "overview"));
      deps.notify(t(`已压缩上下文（${payload.forced ? "自动 · " : ""}${modeLabel}）`, `Context compacted (${payload.forced ? "auto · " : ""}${modeLabel})`));
    }
    if (event.type === "context.compact_skipped" && event.sessionId === currentId) {
      deps.applyCompactionEvent(event);
      const reason = (event.payload as { reason?: string }).reason;
      deps.notify(t(`上下文未压缩：${reason ?? "没有可压缩区段"}`, `Context not compacted: ${reason ?? "no compactable span"}`));
    }
    if (event.type === "context.compact_fallback" && event.sessionId === currentId) {
      deps.notify(t(`上下文压缩降级：${(event.payload as { message?: string }).message ?? "已回退核心压缩"}`, `Context compaction fallback: ${(event.payload as { message?: string }).message ?? "fell back to core compactor"}`));
    }
    if (event.type === "context.compact_failed" && event.sessionId === currentId) {
      deps.applyCompactionEvent(event);
      deps.notify(t(`上下文压缩失败：${(event.payload as { message?: string }).message ?? "未知错误"}`, `Context compaction failed: ${(event.payload as { message?: string }).message ?? "unknown error"}`), "error");
    }
    // 会话生命周期（可能来自其他客户端/标签页）：created/deleted 都要刷新列表；
    // deleted 还需清理 live/流式/分页等按会话键控状态，否则当前视图会继续显示已删除会话。
    if (event.type === "session.created") {
      queryClient.invalidateQueries({ queryKey: qk.sessions });
    }
    if (event.type === "session.deleted" && event.sessionId) {
      queryClient.invalidateQueries({ queryKey: qk.sessions });
      deps.onSessionDeleted?.(event.sessionId);
      return;
    }
    // 会话显示属性变更（重命名/置顶，可能来自其他客户端）：任何会话都刷新列表；详情仅当前会话
    if (event.type === "session.updated" && event.sessionId) {
      queryClient.invalidateQueries({ queryKey: qk.sessions });
      if (event.sessionId === currentId) queryClient.invalidateQueries({ queryKey: qk.session(event.sessionId) });
    }
    // 权限挂起消失（本客户端或其他客户端 respond / 中断 abort / 会话停止）：
    // 撤掉本地即时权限卡并刷新服务端待决列表，避免权限卡悬挂。
    if (event.type === "permission.resolved" && event.sessionId) {
      const resolved = event.payload as { requestId?: string };
      if (resolved.requestId) sessionMeta.removePermission(resolved.requestId);
      queryClient.invalidateQueries({ queryKey: ["permissions", event.sessionId] });
    }

    // 跨会话待办角标（会话列表「等你回答」）：任何会话的权限/交互请求都计数，与当前会话无关。
    // 计数在服务端由 GET /api/sessions 的 attention 播种，这里只做事件增量；
    // run 终态时清掉该会话（未答的交互随 run 中止作废，不会有对应 answered 事件）。
    if (event.sessionId && (event.type === "permission.request" || event.type === "permission.resolved"
      || event.type === "interaction.requested" || event.type === "interaction.answered" || event.type === "interaction.cancelled"
      || event.type === "run.completed" || event.type === "run.failed" || event.type === "run.aborted" || event.type === "run.budget_paused")) {
      const sessionId = event.sessionId;
      if (event.type === "permission.request") sessionMeta.bumpAttention(sessionId, "permissions", 1);
      else if (event.type === "permission.resolved") sessionMeta.bumpAttention(sessionId, "permissions", -1);
      else if (event.type === "interaction.requested") sessionMeta.bumpAttention(sessionId, "interactions", 1);
      else if (event.type === "interaction.answered" || event.type === "interaction.cancelled") sessionMeta.bumpAttention(sessionId, "interactions", -1);
      else sessionMeta.clearAttention(sessionId);
    }

    if (!event.sessionId || event.sessionId !== currentId) return;

    if (event.type === "checkpoint.failed") {
      const message = (event.payload as { message?: string }).message ?? t("未知错误", "unknown error");
      deps.notify(t(
        `自动快照失败，但本次消息仍会继续发送：${message}。可切换为“仅手动”，或使用具备快照权限的账户重试。`,
        `Automatic snapshot failed, but this message will still be sent: ${message}. Switch to Manual only or retry with an account that has snapshot permission.`,
      ), "error");
    }
    if (event.type === "agent.error") {
      // toast 只给一句话摘要（按 kind 分类），原始错误细节留在轨道上的错误卡中
      deps.notify(agentErrorToastText(event.payload as Partial<AgentErrorPayload>, t), "error");
    }
    // 模型 fallback 切换：run 继续，提示新生效模型与原因
    if (event.type === "agent.model_fallback") {
      const fallback = event.payload as ModelFallbackPayload;
      deps.notify(t(
        `模型已切换：${fallback.from.provider}/${fallback.from.model} → ${fallback.to.provider}/${fallback.to.model}（${fallback.message}）`,
        `Model switched: ${fallback.from.provider}/${fallback.from.model} → ${fallback.to.provider}/${fallback.to.model} (${fallback.message})`,
      ));
    }
    if (event.type === "timeline.updated") {
      queryClient.invalidateQueries({ queryKey: qk.timelineState(event.sessionId ?? currentId ?? "") });
    }

    if (event.type === "todos.updated") {
      queryClient.setQueryData<TodoItem[]>(["todos", event.sessionId], (event.payload as { items?: TodoItem[] }).items ?? []);
    }
    if (event.type === "message.delta") {
      const text = (event.payload as { text?: string }).text ?? "";
      deps.stream.queueDelta(event.sessionId, text);
    }
    if (event.type === "message.thinking_delta") {
      const text = (event.payload as { text?: string }).text ?? "";
      deps.stream.queueDelta(event.sessionId, text, true);
    }
    if (event.type === "message.tool_call_delta") {
      const payload = event.payload as { id?: string; name?: string; text?: string };
      if (payload.id) deps.stream.queueToolCallDelta(event.sessionId, payload.id, payload.name, payload.text ?? "");
    }
    // provider 重试：上一 attempt 的增量作废，清空该会话的流式缓冲
    if (event.type === "message.stream_reset") {
      deps.stream.clear(event.sessionId);
    }
    if (event.type === "permission.request") {
      const req = event.payload as PendingPermission;
      sessionMeta.upsertPermission(req);
      queryClient.invalidateQueries({ queryKey: ["permissions", event.sessionId] });
    }
    // 智能审核（review 模式）：模型判定低风险自动通过的通知进通知流，不弹 toast
    if (event.type === "permission.reviewed") {
      const reviewed = event.payload as { tool?: string; verdict?: string };
      if (reviewed.verdict === "low") {
        deps.pushEventNotification(t(`${reviewed.tool ?? ""} 经智能审核自动通过`, `${reviewed.tool ?? ""} auto-approved by smart review`), "info");
      }
    }
    if (event.type.startsWith("queue.") || event.type.startsWith("steering.")) {
      queryClient.invalidateQueries({ queryKey: ["queue", event.sessionId] });
    }
    if (event.type.startsWith("interaction.")) queryClient.invalidateQueries({ queryKey: ["interactions", event.sessionId] });
    // 后台任务完成通知：刷新任务列表
    if (event.type === "task.finished") {
      const task = event.payload as BackgroundTaskInfo;
      deps.notify(t(`后台任务 ${task.taskId} 已结束（exit ${task.exitCode ?? "?"}）`, `Background task ${task.taskId} finished (exit ${task.exitCode ?? "?"})`));
      queryClient.invalidateQueries({ queryKey: ["tasks", currentId] });
    }
    // 任务启动即时刷新徽标（不打扰用户，仅 invalidate；配合轮询收敛——空闲会话不再 5s 盲轮询）
    if (event.type === "task.started") {
      queryClient.invalidateQueries({ queryKey: ["tasks", event.sessionId ?? currentId] });
    }
    if (event.sessionId && (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.aborted" || event.type === "run.budget_paused")) {
      // run 终态对账服务端子代理索引：即便漏收 subagent.finished，也能把残留 running 收敛为终态
      queryClient.invalidateQueries({ queryKey: qk.subagentRuns(event.sessionId) });
    }
    const refreshDetail = ["agent.state", "tool.end", "agent.error", "session.config_updated", "subagent.finished"].includes(event.type);
    const refreshContext = ["context.usage", "context.budget_updated", "context.restored", "context.evicted", "context.compacted", "context.cleared"].includes(event.type);
    // 账本被改动（压缩/清空/驱逐/恢复）的事件：会话静止期不会再发新 context.watermark，
    // 旧水位是改动前的数值，会让 deriveWindowInfo 忽略 REST refetch 的新 stats，
    // 先清除水位让显示回落到 REST 事实；下一轮 agent 的 watermark 照常覆盖。
    // context.usage / context.budget_updated 不改账本，不在清除列表。
    const clearsWatermark = ["context.restored", "context.evicted", "context.compacted", "context.cleared"].includes(event.type);
    const refreshCheckpoints = ["checkpoint.created", "checkpoint.restored", "checkpoint.deleted", "checkpoint.failed"].includes(event.type);
    if (refreshDetail || refreshContext || refreshCheckpoints) {
      if (refreshContext && clearsWatermark) sessionMeta.clearWatermark(event.sessionId);
      // detail/context 走合并重取：一个 run 内 tool.end 会多次到达（多工具并行时几乎同时），
      // 逐次立即重取会把「100 条消息 + 上下文视图」两个大 payload 成倍放大；400ms 窗口内
      // 只付一次成本。idle 收尾的「等持久化拉完再撤临时流」由返回的 done promise 保持。
      const coalescedKeys = [...(refreshDetail ? ["session"] : []), ...(refreshContext ? ["context"] : [])];
      const detailRefresh = coalescedKeys.length > 0
        ? scheduleCoalescedRefetch(queryClient, event.sessionId!, coalescedKeys)
        : Promise.resolve();
      if (refreshCheckpoints) queryClient.invalidateQueries({ queryKey: ["checkpoints", event.sessionId] });
      // 完整回滚会截断消息并替换账本：同时刷新消息列表与上下文视图，避免展示回退前的旧历史
      if (event.type === "checkpoint.restored") {
        void queryClient.invalidateQueries({ queryKey: qk.session(event.sessionId) });
        void queryClient.invalidateQueries({ queryKey: ["context", event.sessionId] });
      }
      if (event.type === "agent.state" && (event.payload as { state?: string }).state === "idle") {
        deps.stream.flush();
        // 等持久化消息重新拉取完成后再撤掉临时流，避免思考/正文在切换到历史卡片时闪烁或消失。
        void detailRefresh.finally(() => deps.stream.clear(event.sessionId!));
      }
    }
  };

  return {
    route,
    forgetSession(sessionId) {
      delete lastStates[sessionId];
      // 删除会话时取消尚未执行的合并重取，并兑现等待者，避免 idle 收尾的
      // detailRefresh Promise 永久悬挂在已删除会话上。
      const pending = pendingRefetches.get(sessionId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingRefetches.delete(sessionId);
        for (const waiter of pending.waiters) waiter();
      }
    },
    dispose() {
      for (const pending of pendingRefetches.values()) {
        clearTimeout(pending.timer);
        for (const waiter of pending.waiters) waiter();
      }
      pendingRefetches.clear();
      for (const key of Object.keys(lastStates)) delete lastStates[key];
    },
  };
}
