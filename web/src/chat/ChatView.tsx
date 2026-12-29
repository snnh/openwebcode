/**
 * 会话区容器：装配 SessionHeader + MessageList + 交互卡/Steering 队列 + Composer + todos。
 * 发送/编辑重发/重新生成/分叉/中断/配置变更等会话动作全部在此（旧 App.tsx 对应逻辑的移植）；
 * 共享动作经 ChatActionsContext 下发（chat/types.ts 契约）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { extractAttachmentPaths, toAttachments } from "../lib/attachments";
import type { AgentRun, ChatMessage, SessionDetail } from "../lib/contracts";
import { formatCurrency } from "../lib/format";
import { deriveWindowInfo } from "../lib/context-window";
import { INACTIVE_STATES, isBusyState } from "../lib/agent-state";
import { useStore } from "../app/store";
import { qk, useContextViewQuery, useInteractionsQuery, useModelsQuery, usePendingPermissionsQuery, useQueueQuery, useSessionQuery, useTodosQuery, useExtensionsQuery, useTimelineStateQuery } from "../app/queries";
import { sessionMeta, sessionStore } from "../app/session-store";
import { deriveActivityInfo, live, useHiddenSubagentTasks, useLiveActivityEntry, useLiveCompactions, useLiveSubagentRuns, type LiveActivityInfo } from "../app/live-store";
import { deriveRestoredCompactions, mergeCompactionMarkers } from "../lib/compaction";
import { auxViews } from "../workbench/aux-views";
import { layout } from "../workbench/layout";
import { configErrorMessage } from "../lib/config-error";
import { activeTimelineTree } from "../lib/timeline";
import { ui } from "../app/ui-store";
import { chatBridge } from "../app/chat-bridge";
import { deriveSubagentRunsFromMessages, filterHiddenSubagentRuns, mergeSubagentRuns } from "../lib/subagent-runs";
import type { UseSubagentTabsResult } from "../hooks/use-subagent-tabs";
import type { UseTerminalTabsResult } from "../hooks/use-terminal-tabs";
import { useStreamActive, useStreamBlocks } from "./stream-buffer";
import { MOBILE_BREAKPOINT, useMediaQuery } from "../hooks/use-media-query";
import { compatibleOlderMessages, loadOlderMessages, mergeOlderMessages, reconcileOlderMessages, useOlderMessages } from "./pagination-store";
import { clearSentComposerState, getAttachments, getDraft, isPendingFile, setDraftValue, type PendingAttachment } from "../composer/drafts";
import { ChatActionsContext, type ChatActions, type EditingMessage, type MessageListProps } from "./types";
import { MessageList } from "./MessageList";
import { SubagentTabStrip, SubagentTabView, subagentTabButtonId, subagentTabPanelId } from "./SubagentTabs";
import { TerminalView } from "../terminal/TerminalView";
import { InteractionCard } from "./cards/InteractionCard";
import { PermissionCard } from "./cards/PermissionCard";
import { PlanApprovalCard } from "./cards/PlanApprovalCard";
import { SteeringQueue } from "./cards/SteeringQueue";
import { pendingZoneMaxHeight, usePendingAccordion } from "./cards/pending-accordion";
import { Composer } from "../composer/Composer";
import { SessionHeader } from "../workbench/SessionHeader";
import { SessionSkeleton } from "../components/SessionSkeleton";
import { useI18n } from "../i18n";

/** `/compact` 及其参数（如 `/compact tools`）；成功/失败路径共用，避免转义漂移。 */
const COMPACT_COMMAND_PATTERN = /^\/compact(?:\s|$)/i;

interface ChatViewProps {
  sessionId: string;
  /** useAgentRun 的 REST/WS 合并 run 快照（App 装配层实例化） */
  currentRun?: AgentRun | undefined;
  /** 主区子代理/终端标签状态（App 装配层实例化，按会话隔离） */
  subagentTabs: UseSubagentTabsResult;
  terminalTabs: UseTerminalTabsResult;
  /** 移动端：打开左上角导航菜单 */
  onOpenNavMenu?(): void;
}

/** 流式订阅下沉包装：useStreamBlocks 的逐帧提交只重渲 MessageList 子树，
 *  ChatView 顶层（顶栏/输入栏/标签条）不随 token 帧连带重渲。 */
function StreamingMessageList(props: Omit<MessageListProps, "streamBlocks"> & { sessionId: string }): ReactElement {
  const streamBlocks = useStreamBlocks(props.sessionId);
  return <MessageList {...props} streamBlocks={streamBlocks} />;
}

export function ChatView({ sessionId, currentRun, subagentTabs, terminalTabs, onOpenNavMenu }: ChatViewProps): ReactElement {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const detail = useSessionQuery(sessionId);
  const models = useModelsQuery();
  const contextView = useContextViewQuery(sessionId);
  const queue = useQueueQuery(sessionId);
  const interactions = useInteractionsQuery(sessionId);
  const todos = useTodosQuery(sessionId);
  const serverPermissions = usePendingPermissionsQuery(sessionId);
  const extensions = useExtensionsQuery();
  const contentLens = useMemo(() => extensions.data?.find((extension) => extension.id === "content-lens" && extension.enabled), [extensions.data]);
  const timelineExtension = useMemo(() => extensions.data?.find((extension) => extension.id === "timeline" && extension.enabled), [extensions.data]);
  const timelineEnabled = timelineExtension !== undefined;
  const timelineAllowTodo = timelineExtension?.config.allowTodo === true;
  const timelineDecimals = typeof timelineExtension?.config.progressDecimals === "number"
    ? Math.max(0, Math.min(3, timelineExtension.config.progressDecimals))
    : 2;
  const timelineState = useTimelineStateQuery(sessionId, timelineEnabled);
  const activeTimeline = useMemo(() => activeTimelineTree(timelineState.data), [timelineState.data]);
  const autoOpenedTimeline = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!timelineEnabled || !activeTimeline || timelineExtension?.config.autoOpenPanel === false) return;
    if (typeof window !== "undefined" && window.matchMedia(MOBILE_BREAKPOINT).matches) return;
    const key = `${sessionId}:${activeTimeline.id}`;
    if (autoOpenedTimeline.current === key) return;
    autoOpenedTimeline.current = key;
    layout.setBottomTab("taskTimeline");
    layout.setBottomOpen(true);
  }, [sessionId, timelineEnabled, activeTimeline, timelineExtension?.config.autoOpenPanel]);

  const openTimeline = useCallback((): void => {
    layout.setBottomTab("taskTimeline");
    layout.setBottomOpen(true);
  }, []);

  const current = detail.data;
  const agentState = useStore(sessionStore, (state) => state.agentStates[sessionId]);
  const watermark = useStore(sessionStore, (state) => state.watermarks[sessionId]);
  const latestUsage = useStore(sessionStore, (state) => state.usages[sessionId]);
  const previousUsage = useStore(sessionStore, (state) => state.previousUsages[sessionId]);
  const runError = useStore(sessionStore, (state) => state.runFailures[sessionId]);
  const localPermissions = useStore(sessionStore, (state) => state.pendingPermissions);
  // 流式订阅下沉：ChatView 只订「有无流式内容」布尔（翻转才重渲），逐帧提交由
  // StreamingMessageList 内部订阅承担——顶栏/输入栏/标签条不再随 token 帧连带重渲。
  const streamActive = useStreamActive(sessionId);
  const liveSubagents = useLiveSubagentRuns(sessionId);
  const activityEntry = useLiveActivityEntry(sessionId);
  const liveCompactions = useLiveCompactions(sessionId);
  // 压缩检查点标记：实时事件（运行中/沉降/失败）+ 账本还原（多次历史，带摘要可展开）合并
  const compactionMarkers = useMemo(
    () => mergeCompactionMarkers(liveCompactions, deriveRestoredCompactions(contextView.data)),
    [liveCompactions, contextView.data],
  );

  const currentState = currentRun?.state ?? agentState;
  const running = streamActive || isBusyState(currentState);

  // 合并分页加载的更早消息，形成完整显示会话：
  // 刷新/恢复后尾部窗口可能回退，旧缓存中与尾部重叠或晚于尾部首条的消息必须裁掉并按 id 去重，
  // 否则旧消息会被重新拼回对话造成重复。
  const older = useOlderMessages(sessionId);
  const currentMessages = current?.messages;
  const effectiveOlder = useMemo(
    () => compatibleOlderMessages(older.older, currentMessages ?? []),
    [older.older, currentMessages],
  );
  const displaySession = useMemo<SessionDetail | undefined>(() => {
    if (!current) return current;
    if (older.older.length === 0) return current;
    if (effectiveOlder.length === 0) return current;
    return { ...current, messages: mergeOlderMessages(older.older, current.messages) };
  }, [current, older.older, effectiveOlder]);
  // 会话详情刷新后对齐分页缓存（正常追加时无操作）
  useEffect(() => {
    if (!current) return;
    reconcileOlderMessages(sessionId, current.messages);
  }, [sessionId, current]);
  // 未翻页前以详情尾页的是否还有更早消息为准；翻过页后以有效分页缓存为准
  const hasMoreMessages = effectiveOlder.length > 0
    ? older.hasMore
    : current?.hasMoreMessages === true || (older.older.length === 0 && older.hasMore);
  const onLoadMore = useCallback((): void => {
    if (!current || older.loading) return;
    const oldestId = effectiveOlder[0]?.id ?? current.messages[0]?.id;
    if (!oldestId) return;
    void loadOlderMessages(sessionId, oldestId);
  }, [current, effectiveOlder, older.loading, sessionId]);

  // 子代理标签数据源：实时运行优先，消息推导的历史运行补齐（刷新后无实时事件时标签状态仍可用）；
  // 再过滤掉被清批（新一批子代理）或 /clear 清空掉的条目
  const derivedSubagentRuns = useMemo(() => deriveSubagentRunsFromMessages(displaySession?.messages ?? []), [displaySession]);
  const hiddenSubagentRuns = useHiddenSubagentTasks(sessionId);
  const subagentRuns = useMemo(
    () => filterHiddenSubagentRuns(mergeSubagentRuns(liveSubagents, derivedSubagentRuns), hiddenSubagentRuns),
    [liveSubagents, derivedSubagentRuns, hiddenSubagentRuns],
  );
  // 主区标签（按会话隔离）：selectedSubagentTab 默认表示「主对话」（或终端选中时的终端）
  // 标签只对「仍有运行记录」的组可见——新一批子代理清掉上一批、/clear 清空后标签随之消失
  const currentSubagentTabs = (subagentTabs.tabsBySession[sessionId] ?? []).filter((tab) => (
    Object.values(subagentRuns).some((run) => run.toolCallId === tab.toolCallId)
  ));
  const selectedTabState = subagentTabs.selectedBySession[sessionId];
  const selectedSubagentTab = selectedTabState !== undefined && currentSubagentTabs.some((tab) => tab.toolCallId === selectedTabState)
    ? selectedTabState
    : undefined;
  const terminalOpen = terminalTabs.openBySession[sessionId] === true;
  const terminalSelected = terminalOpen && terminalTabs.selectedBySession[sessionId] === true;
  // 选中互斥：选主对话/子代理标签时取消终端选中，反之亦然
  const onSelectTab = useCallback((toolCallId?: string): void => {
    subagentTabs.selectTab(sessionId, toolCallId);
    terminalTabs.setTerminalSelected(sessionId, false);
  }, [sessionId, subagentTabs, terminalTabs]);
  const onSelectTerminal = useCallback((): void => {
    subagentTabs.selectTab(sessionId, undefined);
    terminalTabs.setTerminalSelected(sessionId, true);
  }, [sessionId, subagentTabs, terminalTabs]);
  const chatVisible = selectedSubagentTab === undefined && !terminalSelected;

  // 服务端待决列表 + WS 即时权限卡，按 requestId 去重合并
  const mergedPermissions = useMemo(() => {
    const server = serverPermissions.data ?? [];
    const local = localPermissions.filter((item) => !server.some((entry) => entry.requestId === item.requestId));
    return [...server, ...local];
  }, [serverPermissions.data, localPermissions]);

  // ===== 待回答区（权限/交互/计划批准/运行队列）：手风琴展开 + 高度护栏 + 新卡滚到底 =====
  // 顺序即「队列最早在前」：权限确认（服务端待决列表，run 被它卡住）→ 交互/计划批准（按创建时间）
  const pendingInteractions = useMemo(
    () => (interactions.data ?? []).filter((item) => item.status === "pending").sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [interactions.data],
  );
  const pendingIds = useMemo(
    () => [...mergedPermissions.map((item) => item.requestId), ...pendingInteractions.map((item) => item.id)],
    [mergedPermissions, pendingInteractions],
  );
  const accordion = usePendingAccordion(sessionId, pendingIds);
  const workbenchRef = useRef<HTMLElement>(null);
  // 移动端（≤768px）兜底下限更小：见 pendingZoneMaxHeight 注释
  const pendingMobile = useMediaQuery(MOBILE_BREAKPOINT);
  // 待回答区上限：未折叠时铺满整个信息流区域 = 会话区高度扣掉实测 chrome（顶栏/标签条/
  // Composer）。上限加在容器上，卡内容完整渲染、由容器整体滚动，不截断选项。
  useEffect(() => {
    const el = workbenchRef.current;
    if (!el) return undefined;
    const apply = (): void => {
      // 软键盘弹出时 window.innerHeight 不随之缩小（移动端），visualViewport 才是真实可视高度
      const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
      let chromeHeight = 0;
      for (const child of Array.from(el.children)) {
        const node = child as HTMLElement;
        if (node.classList.contains("pending-zone") || node.classList.contains("main-tab-panel")) continue;
        chromeHeight += node.offsetHeight;
      }
      el.style.setProperty("--pending-zone-max", `${Math.round(pendingZoneMaxHeight({ workbenchHeight: el.clientHeight, viewportHeight, chromeHeight, mobile: pendingMobile }))}px`);
    };
    apply();
    window.addEventListener("resize", apply);
    window.visualViewport?.addEventListener("resize", apply);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(apply) : undefined;
    observer?.observe(el);
    return () => {
      window.removeEventListener("resize", apply);
      window.visualViewport?.removeEventListener("resize", apply);
      observer?.disconnect();
    };
    // current?.id：首帧详情未到时走早退分支（ref 未挂上），详情到达后必须重跑一次，
    // 否则 --pending-zone-max 永不写入、待回答区退回 CSS 的 60vh 兜底
  }, [pendingMobile, current?.id]);
  // 新卡出现（id 集合变化）→ 递增信号让消息列表滚到底，看清问题来自哪段对话
  const [scrollToBottomSignal, setScrollToBottomSignal] = useState(0);
  const pendingKeyRef = useRef("");
  const announcedPendingRef = useRef<Set<string>>(new Set());
  const [pendingAnnouncement, setPendingAnnouncement] = useState("");
  useEffect(() => {
    const key = pendingIds.join("|");
    if (key === pendingKeyRef.current) return;
    pendingKeyRef.current = key;
    if (pendingIds.length > 0) setScrollToBottomSignal((value) => value + 1);
    const previous = announcedPendingRef.current;
    const added = pendingIds.filter((id) => !previous.has(id));
    announcedPendingRef.current = new Set(pendingIds);
    if (added.length === 0) return;
    const parts: string[] = [];
    for (const id of added) {
      const permission = mergedPermissions.find((item) => item.requestId === id);
      if (permission) { parts.push(t(`需要批准：${permission.tool}`, `Approval needed: ${permission.tool}`)); continue; }
      const interaction = pendingInteractions.find((item) => item.id === id);
      if (interaction) {
        const label = interaction.questions && interaction.questions.length > 1
          ? t(`${interaction.questions.length} 个问题`, `${interaction.questions.length} questions`)
          : interaction.title;
        parts.push(t(`需要回答：${label}`, `Input needed: ${label}`));
      }
    }
    if (parts.length > 0) setPendingAnnouncement(parts.join(t("；", "; ")));
  }, [pendingIds, mergedPermissions, pendingInteractions, t]);

  // 对话区底部实时活动条：WS 工具事件优先，状态/起始时间回退到 run 快照（刷新页面后首个事件前可用）
  const liveActivity = useMemo<LiveActivityInfo | undefined>(() => {
    const info = deriveActivityInfo(activityEntry);
    const state = info?.state ?? currentState;
    if (!state || INACTIVE_STATES.has(state)) return undefined;
    const since = info?.since ?? (currentRun?.since ? Date.parse(currentRun.since) : undefined);
    return {
      state,
      ...(since !== undefined && !Number.isNaN(since) ? { since } : {}),
      ...(info?.currentTool ? { currentTool: info.currentTool } : {}),
      toolCount: info?.toolCount ?? 0,
    };
  }, [activityEntry, currentState, currentRun?.since]);

  const model = useMemo(() => models.data?.find((item) => item.id === current?.model && item.provider === current?.provider), [models.data, current?.model, current?.provider]);
  // 上下文窗口占用：WS 实时水位优先，否则由 REST stats + 模型档案播种（刷新后首个 watermark 前可用）
  const windowInfo = useMemo(() => deriveWindowInfo(watermark, contextView.data?.stats, model), [watermark, contextView.data?.stats, model]);

  const costSummary = useMemo(() => {
    const ledger = contextView.data?.ledger;
    if (!ledger || !contextView.data) return undefined;
    const currency = contextView.data.preferences.currency;
    return {
      tokens: ledger.usage.inputTokens + ledger.usage.outputTokens,
      costLabel: formatCurrency(currency === "CNY" ? ledger.cost.cnyMicroUnits : ledger.cost.usdMicroUnits, currency),
      tokenBudget: ledger.policy?.maxSessionTokens,
      paused: currentState === "budget_paused",
      unpricedTokens: ledger.cost.unpricedTokens,
    };
  }, [contextView.data, currentState]);

  const notify = ui.notify;

  // ===== 编辑重发：进入时暂存当前草稿并把目标 user 消息文本灌入 Composer；取消/Esc/切换会话恢复暂存 =====
  const [editingMessage, setEditingMessage] = useState<{ sessionId: string; messageId: string; hadAttachments: boolean } | undefined>();
  const editingRef = useRef(editingMessage);
  useEffect(() => { editingRef.current = editingMessage; }, [editingMessage]);
  const editStashRef = useRef("");
  const focusComposer = useCallback((): void => {
    document.getElementById("composer-input")?.focus();
  }, []);
  const cancelEdit = useCallback((restoreDraft = true): void => {
    const target = editingRef.current;
    if (!target) return;
    if (restoreDraft) setDraftValue(target.sessionId, editStashRef.current);
    setEditingMessage(undefined);
  }, []);
  const startEditMessage = useCallback((message: ChatMessage): void => {
    if (running) return;
    const text = message.content
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("\n")
      .trim();
    if (!text) return;
    // 连续点两条消息的「编辑」时，保留第一次进入编辑前的原始草稿。
    if (!editingRef.current) editStashRef.current = getDraft(sessionId);
    setEditingMessage({ sessionId, messageId: message.id, hadAttachments: message.content.some((block) => block.type !== "text") });
    setDraftValue(sessionId, text);
    focusComposer();
  }, [sessionId, running, focusComposer]);
  // 会话切换：退出编辑态并把暂存草稿还给原会话；本地即时权限卡改由服务端列表播种
  useEffect(() => {
    const target = editingRef.current;
    if (target && target.sessionId !== sessionId) cancelEdit();
    sessionMeta.clearPermissions();
  }, [sessionId, cancelEdit]);

  const send = useMutation({
    mutationFn: async (input: { sessionId: string; text: string; behavior: "start" | "steer" | "follow_up"; composerSnapshot?: { draft: string; attachments: PendingAttachment[] } }) => {
      const pending = input.composerSnapshot ? input.composerSnapshot.attachments : getAttachments(input.sessionId);
      const images = pending.filter((attachment) => !isPendingFile(attachment)).map(({ mediaType, data }) => ({ mediaType, data }));
      const attachmentPaths = [
        ...extractAttachmentPaths(input.text),
        ...pending.flatMap((attachment) => (isPendingFile(attachment) && attachment.status === "ready" && attachment.path ? [attachment.path] : [])),
      ];
      const uniquePaths = [...new Set(attachmentPaths)];
      const pathAttachments = toAttachments(uniquePaths);
      // `!` 前缀走 shell 快捷路由：不进 agent run，权限挂起时后端 409 由 onError 提示
      if (input.text.startsWith("!")) return api.runShell(input.sessionId, input.text.slice(1).trim());
      return api.sendMessage(input.sessionId, input.text, images, pathAttachments.length ? pathAttachments : undefined, input.behavior);
    },
    onSuccess: (result, input) => {
      if (input.composerSnapshot) clearSentComposerState(input.sessionId, input.composerSnapshot);
      // 入队不再弹 toast：SteeringQueue 卡片就在输入栏上方，已按 kind 标注「下一轮纠偏 / 完成后续跑」并给出序号。
      // 卡片可见性因此不能只依赖 WS queue.queued 事件——响应成功即失效队列查询，事件延迟/丢失时卡片也可靠出现
      if ((result as { queued?: boolean } | undefined)?.queued) {
        void queryClient.invalidateQueries({ queryKey: qk.queue(input.sessionId) });
      }
      // /clear 分隔线由 context 视图（ledger.cleared）驱动：响应成功即刷新该查询，
      // WS context.cleared 事件延迟/丢失时分隔线也可靠出现（不依赖事件时序）
      if (/^\/clear\s*$/i.test(input.text.trim())) {
        void queryClient.invalidateQueries({ queryKey: ["context", input.sessionId] });
        // WS context.cleared 延迟/丢失时也清掉子代理运行与标签（与事件路径同一实现）
        live.clearSubagentRuns(input.sessionId);
      }
      // /compact 沉降兜底：changed 时运行中占位已由 context.compacted 事件原位沉降；
      // 空跑（compacted:false）或无声失败时清掉占位，消息流不留残痕
      if (COMPACT_COMMAND_PATTERN.test(input.text.trim())) {
        live.clearRunningCompaction(input.sessionId);
        if ((result as { compacted?: boolean }).compacted === false) {
          notify((result as { result?: { reason?: string } }).result?.reason ?? t("无需压缩", "No compaction needed"));
        }
      }
      void queryClient.invalidateQueries({ queryKey: qk.session(input.sessionId) });
    },
    onError: (error, input) => {
      if (COMPACT_COMMAND_PATTERN.test(input.text.trim())) live.clearRunningCompaction(input.sessionId);
      notify(error instanceof Error ? error.message : t("发送失败", "Send failed"), "error");
    },
  });

  // 「运行中」压缩占位自愈：本会话详情/上下文视图的 REST 刷新（切换会话/重连后重取）完成、
  // 且无进行中的 run、无消息 POST 在途时，清掉滞留的占位——WS 缺口错过
  // context.compacted/compact_failed 时 spinner 不再永驻。守卫：agent busy（压缩可能正在
  // 进行）或 /compact 等同步压缩 POST 在途时不清理，事件正常到达时的原位沉降/失败不受影响。
  useEffect(() => {
    if (!sessionId || send.isPending || isBusyState(currentState)) return;
    live.clearRunningCompaction(sessionId);
  }, [sessionId, detail.data, contextView.data, currentState, send.isPending]);

  // Composer 发送与编辑重发共用的提交逻辑
  const submitDraft = useCallback((behavior?: "start" | "steer" | "follow_up"): void => {
    // 请求进行中（如 /compact 同步压缩可能耗时）防重复提交：避免二次压缩或 run 与压缩抢写账本
    if (send.isPending) return;
    const draftSnapshot = getDraft(sessionId);
    const text = draftSnapshot.trim();
    const pendingAttachments = [...getAttachments(sessionId)];
    // 纯图片/PDF/文件消息（无文字）也允许发送：正文由服务端落占位文本（会话格式不变）
    const hasPendingAttachments = pendingAttachments.length > 0;
    if (!text && !hasPendingAttachments) return;
    if (pendingAttachments.some((attachment) => isPendingFile(attachment) && attachment.status !== "ready")) {
      notify(t("请等待文件上传完成，或重试/移除失败的文件", "Wait for file uploads to finish, or retry/remove failed files"), "error");
      return;
    }
    // 编辑重发：走 retry（检出到父节点 + 附带编辑后的 user 消息重跑），不走普通消息 POST
    if (editingMessage && editingMessage.sessionId === sessionId) {
      // 重发必须带正文（editedContent 只支持文本）
      if (!text) {
        notify(t("重发需要正文", "Resending requires message text"), "error");
        return;
      }
      const target = editingMessage;
      cancelEdit(false);
      api.retryMessage(sessionId, target.messageId, { editedContent: text })
        .then(() => {
          clearSentComposerState(sessionId, { draft: draftSnapshot, attachments: [] });
          void queryClient.invalidateQueries({ queryKey: qk.session(sessionId) });
          void queryClient.invalidateQueries({ queryKey: qk.timeline(sessionId) });
        })
        .catch((error: unknown) => notify(error instanceof Error ? error.message : t("重发失败", "Resend failed"), "error"));
      return;
    }
    // /help 是纯客户端内置命令：打开设置「快捷键」页签，不进 agent run
    if (text === "/help") {
      setDraftValue(sessionId, "");
      ui.openSettings("shortcuts");
      return;
    }
    send.mutate({
      sessionId,
      text,
      behavior: behavior ?? (running ? "steer" : "start"),
      composerSnapshot: { draft: draftSnapshot, attachments: pendingAttachments },
    });
  }, [sessionId, editingMessage, cancelEdit, queryClient, notify, t, send, running]);

  // 命令体系（Ctrl+Enter/命令面板「发送消息」）经桥路由到 submitDraft
  useEffect(() => {
    chatBridge.submitDraft = submitDraft;
    return () => { chatBridge.submitDraft = undefined; };
  }, [submitDraft]);

  // 错误卡「重试」：重发本会话最近一条用户消息（跳过 `!` 前缀的 shell 快捷消息）
  const lastUserMessageText = useMemo(() => {
    const messages = displaySession?.messages ?? [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!;
      if (message.role !== "user") continue;
      const text = message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text ?? "")
        .join("\n")
        .trim();
      if (text && !text.startsWith("!")) return text;
    }
    return undefined;
  }, [displaySession]);
  const retryRun = useCallback((): void => {
    if (!lastUserMessageText || running) return;
    send.mutate({ sessionId, text: lastUserMessageText, behavior: "start" });
  }, [sessionId, lastUserMessageText, running, send]);

  // 重新生成：检出到该 user 消息的父节点并重跑（服务端 202 起新 run）
  const regenerateMessage = useCallback((message: ChatMessage): void => {
    if (running) return;
    api.retryMessage(sessionId, message.id, {})
      .then(() => {
        void queryClient.invalidateQueries({ queryKey: qk.session(sessionId) });
        void queryClient.invalidateQueries({ queryKey: qk.timeline(sessionId) });
      })
      .catch((error: unknown) => notify(error instanceof Error ? error.message : t("重新生成失败", "Regeneration failed"), "error"));
  }, [sessionId, running, queryClient, notify, t]);

  // 分叉：复制到该节点为止的对话为新会话并切换过去（运行中允许）
  const forkMessage = useCallback((message: ChatMessage): void => {
    api.forkSession(sessionId, { messageId: message.id })
      .then(({ sessionId: newId }) => {
        void queryClient.invalidateQueries({ queryKey: qk.sessions });
        ui.selectSession(newId);
        notify(t("已分叉到新会话", "Forked into a new session"));
      })
      .catch((error: unknown) => notify(error instanceof Error ? error.message : t("分叉失败", "Fork failed"), "error"));
  }, [sessionId, queryClient, notify, t]);

  // 托管工作区的镜像盘快照必须由用户显式触发；服务端仍会拒绝运行中或同步中的会话。
  const manualSnapshot = useMutation({
    mutationFn: (id: string) => api.createCheckpoint(id, t("手动虚拟磁盘快照", "Manual virtual disk snapshot")),
    onSuccess: (checkpoint, id) => {
      notify(t(`已创建虚拟磁盘快照「${checkpoint.label}」`, `Virtual disk snapshot “${checkpoint.label}” created`));
      void queryClient.invalidateQueries({ queryKey: qk.checkpoints(id) });
      void queryClient.invalidateQueries({ queryKey: qk.session(id) });
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t("未知错误", "unknown error");
      notify(t(`创建虚拟磁盘快照失败：${message}`, `Could not create virtual disk snapshot: ${message}`), "error");
    },
  });

  // shell 结果卡「发给 agent」：把 `!cmd` 与输出摘要作为普通用户消息送入 agent run
  const sendShellToAgent = useCallback((cmd: string, output: string): void => {
    const summary = output.length > 2000 ? t(`${output.slice(0, 2000)}\n…（输出已截断）`, `${output.slice(0, 2000)}\n…(output truncated)`) : output;
    api.sendMessage(sessionId, t(`刚才执行的 shell 命令：\n${cmd}\n\n输出：\n${summary}`, `Shell command just executed:\n${cmd}\n\nOutput:\n${summary}`))
      .then(() => queryClient.invalidateQueries({ queryKey: qk.session(sessionId) }))
      .catch((error: unknown) => notify(error instanceof Error ? error.message : t("发送失败", "Send failed"), "error"));
  }, [sessionId, queryClient, notify, t]);

  const onAbort = useCallback((): void => {
    api.abort(sessionId).catch((error: unknown) => notify(error instanceof Error ? error.message : t("无法中断", "Could not stop the job"), "error"));
  }, [sessionId, notify, t]);

  // 会话配置（模式/沙盒/Shell 等）：直写缓存合并 + 失效重取（返回 Promise 供调用方 pending 态）
  const onConfig = useCallback((body: Record<string, unknown>): Promise<void> => api.updateSession(sessionId, body)
    .then((updated) => {
      queryClient.setQueryData<SessionDetail>(qk.session(sessionId), (previous) => previous ? { ...previous, ...updated } : previous);
      void queryClient.invalidateQueries({ queryKey: qk.session(sessionId) });
      void queryClient.invalidateQueries({ queryKey: qk.sessions });
    })
    .catch((error: unknown) => {
      // 在途 shell 命令冲突（409 SHELL_PENDING）：不提示，原样上抛，由调用方确认后以 force 重发
      if (error instanceof Error && (error as { code?: string }).code === "SHELL_PENDING") throw error;
      notify(configErrorMessage(error, t), "error");
    }), [sessionId, queryClient, notify, t]);

  const chatActions = useMemo<ChatActions>(() => ({
    sessionId,
    running,
    ...(contentLens ? { contentLens } : {}),
    onNotice: (text, kind = "info") => notify(text, kind),
    // 统一 diff 视图（编辑器分栏互斥，由 aux-views 管理）
    onOpenDiff: (spec) => auxViews.openDiff(spec),
    // 产出文件行/工具卡文件路径 → 编辑器分栏打开
    onOpenFile: (path) => auxViews.openEditor(path),
    onOpenTimeline: openTimeline,
    onSendToAgent: sendShellToAgent,
    onEditMessage: startEditMessage,
    onRegenerate: regenerateMessage,
    onFork: forkMessage,
  }), [sessionId, running, contentLens, notify, openTimeline, sendShellToAgent, startEditMessage, regenerateMessage, forkMessage]);

  if (!current) {
    // 会话详情首次加载中：渲染对话骨架，避免欢迎页闪烁
    return detail.isPending ? <SessionSkeleton /> : <section className="workbench" ref={workbenchRef} />;
  }

  const editingForComposer: EditingMessage | undefined = editingMessage && editingMessage.sessionId === current.id
    ? { messageId: editingMessage.messageId, hadAttachments: editingMessage.hadAttachments }
    : undefined;

  return (
    <section className="workbench" ref={workbenchRef}>
      {/* 动作面覆盖整个会话区（含待回答区）：待回答卡里的权限卡经 useChatActions 取 sessionId，
          卡片一旦渲染在 Provider 之外就会抛错并卸载整棵树（白屏）。 */}
      <ChatActionsContext.Provider value={chatActions}>
      <SessionHeader
        session={current}
        {...(currentState ? { agentState: currentState } : {})}
        {...(costSummary ? { costSummary } : {})}
        {...(windowInfo ? { windowUsage: windowInfo } : {})}
        {...(latestUsage ? { latestUsage } : {})}
        {...(previousUsage ? { previousUsage } : {})}
        running={running}
        checkpointPending={manualSnapshot.isPending}
        onAbort={onAbort}
        onConfig={onConfig}
        onCreateCheckpoint={() => manualSnapshot.mutate(current.id)}
        {...(onOpenNavMenu ? { onOpenNavMenu } : {})}
      />
      {/* 标签条常驻：「主对话」标签一直都在，子代理 / 终端 / 任务清单只是追加其后的标签。
          此前三者皆无时整条隐藏，重启后任务清单（内存态）为空就会连「主对话」一起消失。 */}
      <SubagentTabStrip
        tabs={currentSubagentTabs}
        runs={subagentRuns}
        selected={selectedSubagentTab}
        {...(terminalOpen ? { terminal: { selected: terminalSelected } } : {})}
        {...(activeTimeline && timelineEnabled && openTimeline
          ? { timelineTree: activeTimeline, timelineDecimals, onOpenTimeline: openTimeline }
          : (!timelineEnabled || timelineAllowTodo) && todos.data && todos.data.length > 0
            ? { todoItems: todos.data }
            : {})}
        onSelect={onSelectTab}
        onClose={(toolCallId) => subagentTabs.closeTab(sessionId, toolCallId)}
        onSelectTerminal={onSelectTerminal}
        onCloseTerminal={() => terminalTabs.closeTerminal(sessionId)}
      />
        {/* 主对话/终端/子代理标签内容互换：MessageList 与终端保持挂载（hidden 隐藏），滚动与 PTY 状态不丢 */}
        <div className="main-tab-panel chat-panel" role="tabpanel" id="main-tab-panel" aria-labelledby="main-tab" aria-label={t("主对话", "Main")} hidden={!chatVisible}>
          <StreamingMessageList
            sessionId={current.id}
            session={displaySession ?? current}
            {...(contextView.data?.ledger.cleared ? { cleared: contextView.data.ledger.cleared } : {})}
            compactions={compactionMarkers}
            hasMoreMessages={hasMoreMessages}
            loadingMore={older.loading}
            onLoadMore={onLoadMore}
            {...(runError ? { runError } : {})}
            {...(liveActivity ? { liveActivity } : {})}
            liveSubagents={liveSubagents}
            running={running}
            visible={chatVisible}
            {...(lastUserMessageText && !running ? { onRetryRun: retryRun } : {})}
            retryPending={send.isPending}
            scrollToBottomSignal={scrollToBottomSignal}
          />
        </div>
      {terminalOpen && (
        <div className="main-tab-panel" role="tabpanel" id="terminal-tab-panel" aria-labelledby="terminal-tab" aria-label={t("终端", "Terminal")} hidden={!terminalSelected}>
          <TerminalView sessionId={current.id} />
        </div>
      )}
      {selectedSubagentTab !== undefined && (
        <div className="main-tab-panel" role="tabpanel" id={subagentTabPanelId(selectedSubagentTab)} aria-labelledby={subagentTabButtonId(selectedSubagentTab)} aria-label={t("子代理", "Subagent")}>
          <SubagentTabView sessionId={current.id} toolCallId={selectedSubagentTab} runs={subagentRuns} />
        </div>
      )}
      {/* 待回答区：四类待回答块共用同一容器与护栏（限高内滚 + 手风琴 + 收起记忆），
          Composer 与消息列表保底高度在此之下恒定保留，不会再被卡片挤出可视区 */}
      <div
        className="pending-zone"
        // 有待回答项时才成为 F6 区域：空容器零高度仍算可见，会让 F6 停在空处
        {...(mergedPermissions.length > 0 || pendingInteractions.length > 0 || queue.data?.some((item) => item.status === "queued")
          ? { "data-wb-zone": "pending", tabIndex: -1, role: "region", "aria-label": t("待回答", "Pending answers") }
          : {})}
      >
        <div className="sr-only" aria-live="assertive" aria-atomic="true">{pendingAnnouncement}</div>
        {mergedPermissions.map((permission) => (
          <PermissionCard
            key={permission.requestId}
            permission={permission}
            collapsed={!accordion.isExpanded(permission.requestId)}
            onToggleCollapse={() => accordion.toggle(permission.requestId)}
            onDone={(requestId) => {
              sessionMeta.removePermission(requestId);
              void queryClient.invalidateQueries({ queryKey: qk.permissions(current.id) });
            }}
            onError={(message) => notify(message, "error")}
          />
        ))}
        {pendingInteractions.map((item) => (
          item.kind === "plan_approval"
            ? <PlanApprovalCard key={item.id} item={item}
              collapsed={!accordion.isExpanded(item.id)}
              onToggleCollapse={() => accordion.toggle(item.id)}
              onRespond={(answer) => api.respondInteraction(current.id, item.id, answer)
                // 批准后 server 侧已切 build：除事件驱动的 detail 刷新外，本地立即失效会话配置查询
                .then(() => { void interactions.refetch(); void queryClient.invalidateQueries({ queryKey: qk.session(current.id) }); })
                .catch((error: unknown) => notify(error instanceof Error ? error.message : t("提交回答失败", "Could not submit answer"), "error"))} />
            : <InteractionCard key={item.id} item={item}
              collapsed={!accordion.isExpanded(item.id)}
              onToggleCollapse={() => accordion.toggle(item.id)}
              onRespond={(answer) => api.respondInteraction(current.id, item.id, answer)
                .then(async () => { await interactions.refetch(); })
                .catch((error: unknown) => {
                  notify(error instanceof Error ? error.message : t("提交回答失败", "Could not submit answer"), "error");
                  throw error;
                })} />
        ))}
        {queue.data?.some((item) => item.status === "queued") && (
          <SteeringQueue
            items={queue.data}
            onRemove={(itemId) => api.removeQueue(current.id, itemId)
              .then(() => queue.refetch())
              .catch((error: unknown) => notify(error instanceof Error ? error.message : t("撤销 Steering 失败", "Could not remove Steering item"), "error"))}
          />
        )}
      </div>
      <Composer
        session={current}
        running={running}
        onSend={(behavior) => submitDraft(behavior)}
        onConfig={onConfig}
        {...(editingForComposer ? { editingMessage: editingForComposer } : {})}
        onCancelEdit={() => cancelEdit()}
      />
      </ChatActionsContext.Provider>
    </section>
  );
}
