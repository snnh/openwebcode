/**
 * 新根组件（webui-rewrite 装配层）：主题、查询、WS 接线（wiring）、会话 CRUD、全局对话框与提示。
 * 会话区细节在 chat/ChatView.tsx；外壳在 workbench/Workbench.tsx。
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, type ReactElement } from "react";
import { AnimatePresence } from "motion/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { SessionDetail } from "../lib/contracts";
import { qk, useModelsQuery, useProvidersQuery, useServerSettingsQuery, useSessionQuery, useSessionsQuery, useUpdateCheckQuery, useSubagentRunsQuery } from "./queries";
import { useStore } from "./store";
import { ui, uiStore } from "./ui-store";
import { router, useRoute } from "./router";
import { readChatModeEnabled } from "./chat-mode-sync";
import { sessionMeta, sessionStore } from "./session-store";
import { chatMode } from "./chat-mode-store";
import { useAppWiring } from "./wiring";
import { isBusyState } from "../lib/agent-state";
import { pruneDrafts } from "../lib/drafts";
import { writeClipboard } from "../lib/clipboard";
import { deriveSubagentRunsFromMessages, filterHiddenSubagentRuns, mergeSubagentRuns } from "../lib/subagent-runs";
import { useSessionDefaults, useKeybindingOverrides } from "./prefs-store";
import { useTheme } from "../theme";
import { useI18n } from "../i18n";
import { useAgentRun } from "../hooks/use-agent-run";
import { useSubagentTabs } from "../hooks/use-subagent-tabs";
import { useTerminalTabs } from "../hooks/use-terminal-tabs";
// iOS 软键盘适配：键盘弹出时把真实可视高度写入 --vvh，移动端外壳随键盘压缩
import { installVisualViewportHeight } from "./visual-viewport";
import { COMPACT_SIDEBAR_BREAKPOINT, MOBILE_BREAKPOINT, useMediaQuery } from "../hooks/use-media-query";
import { live, liveStore } from "./live-store";
import { layout, layoutStore, type SidebarView } from "../workbench/layout";
import { auxViews, auxViewsStore, diffActions, editorActions, useAuxViews } from "../workbench/aux-views";
import { tabActions } from "../workbench/tab-actions";
import { ChatView } from "../chat/ChatView";
import { CONVERSATION_SEARCH_EVENT } from "../chat/types";
import { streamBuffer } from "../chat/stream-buffer";
import { clearOlderMessages, trimPaginationCaches } from "../chat/pagination-store";
import { readRuntimeMode, setWebRuntimeMode, webRuntimeProfile } from "../lib/runtime-mode";
import { pruneSessionQueries } from "./query-budget";
import { clearComposerState, useComposerSendable } from "../composer/drafts";
import { cancelSessionUploads } from "../composer/file-uploads";
import { chatBridge } from "./chat-bridge";
import { registerBuiltinCommands, useGlobalKeybindings, buildWhenContext, mergeKeybindings, DEFAULT_KEYBINDINGS, cycleZone, type CommandActions, type WhenContext } from "./commands";
import { CommandPalette } from "../dialogs/CommandPalette";
import { EmptyState } from "../components/EmptyState";
import { NewSessionDialog, type NewSessionValues } from "../components/NewSessionDialog";
import { ConfirmDeleteDialog } from "../components/ConfirmDeleteDialog";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { IconSprite } from "../components/Icon";
import { LoadingFallback } from "../components/LoadingFallback";
import { Toast } from "../components/Toast";

// 辅助视图各自独立 chunk，仅打开时加载，不占入口体积
const CodeOverlay = lazy(() => import("../components/CodeOverlay").then((m) => ({ default: m.CodeOverlay })));
const EditorPane = lazy(() => import("../components/editor/EditorPane").then((m) => ({ default: m.EditorPane })));
const DiffPane = lazy(() => import("../components/editor/DiffPane").then((m) => ({ default: m.DiffPane })));
const QuickOpen = lazy(() => import("../dialogs/QuickOpen").then((m) => ({ default: m.QuickOpen })));
const SettingsDialog = lazy(() => import("../settings/SettingsDialog").then((m) => ({ default: m.SettingsDialog })));
// 两种模式的外壳各自独立 chunk：chat 模式不背工作台（侧栏/面板/终端），工作台不背 chat 模式
const ChatModeView = lazy(() => import("../chat-mode/ChatModeView").then((m) => ({ default: m.ChatModeView })));
const Workbench = lazy(() => import("../workbench/Workbench").then((m) => ({ default: m.Workbench })));

export function App(): ReactElement {
  const { t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const queryClient = useQueryClient();
  const sessionId = useStore(uiStore, (state) => state.sessionId);
  const notice = useStore(uiStore, (state) => state.notice);
  const newSessionOpen = useStore(uiStore, (state) => state.newSessionOpen);
  const deleteTarget = useStore(uiStore, (state) => state.deleteTarget);
  // 收窄订阅：整份 agentStates 任一会话的状态事件（每 turn 多次）都会让 App 整树重渲；
  // App 实际只消费「当前会话状态」与「待删除会话是否在忙」两个原始值切片。
  const currentAgentState = useStore(sessionStore, (state) => sessionId ? state.agentStates[sessionId] : undefined);
  const deleteTargetRunning = useStore(sessionStore, (state) => deleteTarget !== undefined && isBusyState(state.agentStates[deleteTarget]));
  const settingsOpen = useStore(uiStore, (state) => state.settingsOpen);
  const paletteOpen = useStore(uiStore, (state) => state.paletteOpen);
  const quickOpenOpen = useStore(uiStore, (state) => state.quickOpen);
  const mode = useStore(uiStore, (state) => state.mode);
  const chatModeEnabled = useStore(uiStore, (state) => state.chatModeEnabled);
  const sessions = useSessionsQuery();
  const models = useModelsQuery();
  const providers = useProvidersQuery();
  const serverSettings = useServerSettingsQuery();
  const updateCheck = useUpdateCheckQuery();
  const sessionDefaults = useSessionDefaults();
  // 运行模式决定 Web 分页/常驻窗口预算；设置查询与设置对话框共享缓存。
  useEffect(() => {
    if (!serverSettings.data) return;
    setWebRuntimeMode(readRuntimeMode(serverSettings.data));
    trimPaginationCaches();
    pruneSessionQueries(queryClient, sessionId, webRuntimeProfile().webQuerySessions);
  }, [serverSettings.data, queryClient, sessionId]);
  // 会话切换/页面首次到达：只保留最近使用的 N 个会话详情/上下文/转录，释放其余大 payload。
  useEffect(() => {
    if (!sessionId) return;
    pruneSessionQueries(queryClient, sessionId, webRuntimeProfile().webQuerySessions);
  }, [queryClient, sessionId]);
  // 会话列表刷新后收敛按会话键控的实时状态（归档/远端删除的会话不再常驻 Map）。
  useEffect(() => {
    if (!sessions.data) return;
    const ids = new Set(sessions.data.map((session) => session.id));
    live.retainSessions(ids);
    sessionMeta.retainSessions(ids);
  }, [sessions.data]);
  const agentRun = useAgentRun(sessionId);
  const subagentTabs = useSubagentTabs();
  const terminalTabs = useTerminalTabs();
  // 编辑器/diff 的 plan 只读门禁需要当前会话 agentMode（与 ChatView 共享同一查询缓存，不额外发请求）
  const currentDetail = useSessionQuery(sessionId);
  // 子代理运行快照水合：刷新/重连/resync 后恢复运行中条目并补建主区标签（不抢焦点）
  const subagentRunsQuery = useSubagentRunsQuery(sessionId);
  const openSubagentTabFromStarted = subagentTabs.openFromStarted;
  useEffect(() => {
    if (!sessionId || !subagentRunsQuery.data) return;
    const runs = subagentRunsQuery.data.runs;
    live.hydrateSubagentRuns(sessionId, runs);
    for (const run of runs) {
      if (run.status !== "running") continue;
      openSubagentTabFromStarted(sessionId, {
        toolCallId: run.toolCallId,
        taskId: run.taskId,
        prompt: run.prompt,
        ...(run.agent ? { agent: run.agent } : {}),
        ...(run.role ? { role: run.role } : {}),
        ...(run.model ? { model: run.model } : {}),
        ...(run.swarm ? { swarm: run.swarm } : {}),
      });
    }
  }, [sessionId, subagentRunsQuery.data, openSubagentTabFromStarted]);
  // 主区辅助视图（编辑器分栏 / diff / 代码浮层，三者互斥）
  const aux = useAuxViews();
  // EditorPane/DiffPane 的 actionsRef 形状为 { current }：包一层指向 aux-views 的动作面单例
  const editorActionsRef = useMemo(() => ({ current: editorActions }), []);
  const diffActionsRef = useMemo(() => ({ current: diffActions }), []);

  // ===== 命令体系（Phase 3）：when 上下文 + 动作面 + 全局键位 =====
  // 只需「可发送」布尔（草稿或附件任一非空）：逐键订阅完整草稿会让 App 整树随每次击键重渲染
  const composerSendable = useComposerSendable(sessionId);
  const isMobile = useMediaQuery(MOBILE_BREAKPOINT);
  const isCompact = useMediaQuery(COMPACT_SIDEBAR_BREAKPOINT);
  const importInput = useRef<HTMLInputElement>(null);

  // when 上下文按需求值：快捷键分发与命令面板打开时各读一次实时 store。
  // 渲染期固化快照会在会话选中、运行态变化、对话框开合后过期（Ctrl+P / Ctrl+F / Esc 中断静默失效）。
  const whenExtrasRef = useRef({ composerSendable, multipleSessions: (sessions.data?.length ?? 0) > 1 });
  whenExtrasRef.current = { composerSendable, multipleSessions: (sessions.data?.length ?? 0) > 1 };
  const whenContext = useCallback((): WhenContext => buildWhenContext(whenExtrasRef.current), []);

  const stepSession = useCallback((delta: number): void => {
    const list = sessions.data ?? [];
    if (list.length < 2) return;
    const current = uiStore.get().sessionId;
    const index = list.findIndex((session) => session.id === current);
    const next = list[(Math.max(index, 0) + delta + list.length) % list.length];
    if (next) ui.selectSession(next.id);
  }, [sessions.data]);

  const showWorkbenchView = useCallback((view: SidebarView): void => {
    const state = layoutStore.get();
    if (isCompact) {
      if (state.compactSidebarOpen && state.sidebarView === view) {
        layout.setCompactSidebarOpen(false);
        return;
      }
      layout.selectView(view);
      layout.setCompactSidebarOpen(true);
      return;
    }
    if (!isMobile) {
      layout.showView(view);
      return;
    }
    if (state.mobileSidebarOpen && state.sidebarView === view) {
      layout.setMobileSidebarOpen(false);
      return;
    }
    layout.selectView(view);
    layout.setMobileSidebarOpen(true);
  }, [isMobile, isCompact]);

  const importSessionFile = useCallback((file: File): void => {
    file.text()
      .then((text) => api.importSession(text))
      .then((session) => {
        ui.notify(t(`已导入会话「${session.title}」`, `Imported session “${session.title}”`));
        ui.selectSession(session.id);
        void queryClient.invalidateQueries({ queryKey: qk.sessions });
      })
      .catch((error: unknown) => ui.notify(error instanceof Error ? error.message : t("导入失败", "Import failed"), "error"));
  }, [queryClient, t]);

  // 命令动作面存 ref：注册表只挂一次，handler 每次取最新动作（闭包不捕获过期状态）
  const actionsRef = useRef<CommandActions>(null as unknown as CommandActions);
  actionsRef.current = {
    showCommands: () => ui.setPaletteOpen(true),
    quickOpen: () => ui.setQuickOpen(true),
    toggleSidebar: () => {
      if (isMobile) layout.setMobileSidebarOpen(!layoutStore.get().mobileSidebarOpen);
      else if (isCompact) layout.toggleCompactSidebar();
      else layout.toggleSidebar();
    },
    toggleBottomPanel: () => layout.toggleBottomPanel(),
    showView: showWorkbenchView,
    openSettings: () => ui.openSettings(),
    newSession: () => ui.setNewSessionOpen(true),
    importSession: () => importInput.current?.click(),
    deleteCurrentSession: () => {
      const id = uiStore.get().sessionId;
      if (id) ui.setDeleteTarget(id);
    },
    sendDraft: () => chatBridge.submitDraft?.(),
    abortRun: () => {
      const id = uiStore.get().sessionId;
      if (!id) return;
      api.abort(id).catch((error: unknown) => ui.notify(error instanceof Error ? error.message : t("无法中断", "Could not stop the job"), "error"));
    },
    toggleTheme,
    focusComposer: () => document.getElementById("composer-input")?.focus(),
    nextSession: () => stepSession(1),
    previousSession: () => stepSession(-1),
    showKeyboardShortcuts: () => ui.openSettings("shortcuts"),
    cycleZone,
    showNotifications: () => ui.openSettings("notifications"),
    saveEditorFile: () => editorActions.save?.(),
    toggleEditorSplit: () => {
      const inEditor = document.activeElement instanceof HTMLElement && Boolean(document.activeElement.closest(".editor-pane"));
      if (inEditor) document.getElementById("composer-input")?.focus();
      else editorActions.focus?.();
    },
    // 统一 diff 视图：接受/拒绝当前（首个待处理）hunk，写回走权限链
    diffAcceptHunk: () => diffActions.accept?.(),
    diffRejectHunk: () => diffActions.reject?.(),
    findInConversation: () => window.dispatchEvent(new CustomEvent(CONVERSATION_SEARCH_EVENT)),
  };
  useEffect(() => registerBuiltinCommands(() => actionsRef.current), []);
  // iOS 软键盘适配（幂等）：键盘弹出只缩 visualViewport 不改布局视口，外壳高度跟随 --vvh
  useEffect(() => { installVisualViewportHeight(); }, []);
  const keybindingOverrides = useKeybindingOverrides();
  // 分发注册表 = 默认 + 自定义覆盖（keybindingsStore 订阅，变更即热生效）
  const keybindings = useMemo(() => mergeKeybindings(DEFAULT_KEYBINDINGS, keybindingOverrides), [keybindingOverrides]);
  useGlobalKeybindings(whenContext, keybindings);

  // 新会话永远回到纯对话：切换会话即关闭全部辅助视图（布局回归约束）
  useEffect(() => {
    auxViews.closeAll();
  }, [sessionId]);

  // 标签动作桥：深层组件（子代理面板「在标签中打开」、活动栏终端入口）经 tabActions 触达本装配层
  useEffect(() => {
    tabActions.openSubagentTab = (toolCallId) => {
      const id = uiStore.get().sessionId;
      if (!id) return;
      // 从合并运行记录取标签字段（实时优先 + 消息推导补齐历史），创建并聚焦；关闭标记由 openTab 清除
      const detail = queryClient.getQueryData<SessionDetail>(qk.session(id));
      const live = liveStore.get();
      const runs = filterHiddenSubagentRuns(
        mergeSubagentRuns(live.subagents[id] ?? {}, deriveSubagentRunsFromMessages(detail?.messages ?? [])),
        live.hiddenSubagents[id],
      );
      const run = Object.values(runs).find((entry) => entry.toolCallId === toolCallId);
      if (!run) return;
      subagentTabs.openTab(id, {
        toolCallId,
        prompt: run.prompt,
        ...(run.agent ? { agent: run.agent } : {}),
        ...(run.swarm ? { swarmTotal: run.swarm.total } : {}),
      });
      terminalTabs.setTerminalSelected(id, false);
    };
    tabActions.openTerminal = () => {
      const id = uiStore.get().sessionId;
      if (!id) return;
      terminalTabs.openTerminal(id);
      subagentTabs.selectTab(id, undefined);
    };
    return () => {
      tabActions.openSubagentTab = undefined;
      tabActions.openTerminal = undefined;
    };
  }, [queryClient, subagentTabs, terminalTabs]);

  // 编辑器/diff 的 Esc 兜底：EditorPane/DiffPane 挂载后自行在 capture 阶段处理 Esc（含未保存确认）
  // 并 stopPropagation，本监听只在面板尚未挂上自己的监听（如懒加载途中）时生效。
  // mod+s / mod+\ 已统一由命令体系（commands.ts）分发，避免同一次按键重复触发保存/焦点切换。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        const state = auxViewsStore.get();
        if (state.editor) {
          auxViews.closeEditor();
          document.getElementById("composer-input")?.focus();
        } else if (state.diff) {
          auxViews.closeDiff();
          document.getElementById("composer-input")?.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // diff/编辑器关闭后焦点回 Composer（对话为主约束）
  const focusComposer = useCallback((): void => {
    document.getElementById("composer-input")?.focus();
  }, []);
  const closeEditor = useCallback((): void => {
    auxViews.closeEditor();
    focusComposer();
  }, [focusComposer]);
  const closeDiff = useCallback((): void => {
    auxViews.closeDiff();
    focusComposer();
  }, [focusComposer]);

  const sessionsRef = useRef(sessions.data);
  sessionsRef.current = sessions.data;

  // 会话删除清理：本客户端主动删除与其他客户端 session.deleted 事件共用。
  // 全部状态存储按会话键控，删除后必须同步释放，避免切回已删会话时读到残留。
  const cleanupSessionState = useCallback((id: string): void => {
    if (uiStore.get().sessionId === id) {
      ui.selectSession(sessionsRef.current?.find((session) => session.id !== id)?.id);
    }
    sessionMeta.removeSession(id);
    live.removeSession(id);
    queryClient.removeQueries({ queryKey: qk.subagentRuns(id) });
    subagentTabs.removeSession(id);
    terminalTabs.removeSession(id);
    chatMode.removeSession(id);
    cancelSessionUploads(id);
    clearComposerState(id);
    streamBuffer.discard(id);
    clearOlderMessages(id);
  }, [queryClient, subagentTabs, terminalTabs]);
  const dismissNotice = useCallback((): void => ui.setNotice(undefined), []);
  const deletedSessionHandlerRef = useRef<(id: string) => void>(() => undefined);

  // WS 事件流 + 路由接线（t 经 ref 取最新，语言切换后通知文案跟随）
  const tRef = useRef(t);
  tRef.current = t;
  const { reconnecting, routerRef } = useAppWiring({
    queryClient,
    getT: () => tRef.current,
    getSessions: () => sessionsRef.current,
    applyRunEvent: agentRun.applyEvent,
    onSubagentStarted: subagentTabs.openFromStarted,
    onSessionDeleted: (id) => deletedSessionHandlerRef.current(id),
  });
  deletedSessionHandlerRef.current = (id) => {
    cleanupSessionState(id);
    routerRef.current?.forgetSession(id);
  };

  // 启动后自动选中首个会话
  useEffect(() => {
    if (!sessionId && sessions.data?.[0]) ui.selectSession(sessions.data[0].id);
  }, [sessionId, sessions.data]);
  // 会话列表加载后修剪已删除会话残留的草稿键
  useEffect(() => {
    if (sessions.data) pruneDrafts(new Set(sessions.data.map((session) => session.id)));
  }, [sessions.data]);

  // 路由 ↔ 模式同步：浏览器前进/后退经 popstate 更新路由，此处把路由落到 mode
  // （mode → 路由方向由切换按钮处 navigate 负责）；chat 路由未启用时保持 workbench
  const route = useRoute();
  useEffect(() => {
    if (route.name === "chat") {
      ui.setMode(chatModeEnabled ? "chat" : "workbench");
    } else if (route.name === "workbench") {
      ui.setMode("workbench");
    }
  }, [route, chatModeEnabled]);

  // 服务端设置到达后同步 chat 模式开关（未加载/无该字段时不动本地状态，避免闪烁）；
  // 设置页保存后 queryClient.setQueryData(["settings"]) 会让本 effect 重跑，热生效无需刷新
  useEffect(() => {
    const enabled = readChatModeEnabled(serverSettings.data);
    if (enabled !== undefined) ui.setChatModeEnabled(enabled);
  }, [serverSettings.data]);

  // 新版本提示：更新检查启用且发现更新版本时通知中心提示一次（按版本去重，点击跳转 设置 → 服务信息）
  const notifiedUpdateVersionsRef = useRef(new Set<string>());
  useEffect(() => {
    const enabled = serverSettings.data?.groups.some((group) =>
      group.fields.some((field) => field.key === "updateCheckEnabled" && field.value === true)) === true;
    const snapshot = updateCheck.data?.snapshot;
    if (!enabled || !snapshot?.isNewer || notifiedUpdateVersionsRef.current.has(snapshot.latestVersion)) return;
    notifiedUpdateVersionsRef.current.add(snapshot.latestVersion);
    ui.pushEventNotification(t(`发现新版本 v${snapshot.latestVersion}，前往 设置 → 服务信息 更新`, `New version v${snapshot.latestVersion} available — go to Settings → Server info to update`), "info", { settingsTab: "info" });
  }, [serverSettings.data, updateCheck.data, t]);

  const fail = (chinese: string, english: string) => (error: unknown): void =>
    ui.notify(error instanceof Error ? error.message : t(chinese, english), "error");

  const create = useMutation({
    mutationFn: (values: NewSessionValues) => api.createSession(values),
    onSuccess: (session, _values) => {
      ui.setNewSessionOpen(false);
      ui.selectSession(session.id);
      void queryClient.invalidateQueries({ queryKey: qk.sessions });
    },
    onError: fail("创建会话失败", "Could not create session"),
  });

  // 删除确认对话框：点删除只打开确认，确认后才真正 DELETE
  const confirmDelete = (): void => {
    const id = deleteTarget;
    ui.setDeleteTarget(undefined);
    if (!id) return;
    api.deleteSession(id)
      .then(() => {
        cleanupSessionState(id);
        routerRef.current?.forgetSession(id);
        void queryClient.invalidateQueries({ queryKey: qk.sessions });
      })
      .catch(fail("删除会话失败", "Could not delete session"));
  };

  const currentState = agentRun.data?.state ?? currentAgentState;
  const openNavMenu = (): void => layout.setMobileNavOpen(true);
  const onExample = (text: string): void => {
    const copied = t("已复制到剪贴板，粘贴进会话输入框发送", "Copied to clipboard — paste into the composer to send");
    void writeClipboard(text).then((ok) => ui.notify(ok ? copied : t("复制失败", "Copy failed"), ok ? "info" : "error"));
  };
  const mainBody = sessionId ? (
    <div className="wb-main-split">
      <ChatView sessionId={sessionId} currentRun={agentRun.data ?? undefined} subagentTabs={subagentTabs} terminalTabs={terminalTabs} onOpenNavMenu={openNavMenu} />
      {aux.editor && (
        <Suspense fallback={null}>
          <EditorPane
            sessionId={sessionId}
            path={aux.editor.path}
            {...(aux.editor.line !== undefined ? { line: aux.editor.line } : {})}
            {...(aux.editor.column !== undefined ? { column: aux.editor.column } : {})}
            readOnly={currentDetail.data?.agentMode === "plan"}
            dark={theme === "dark"}
            actionsRef={editorActionsRef}
            onClose={closeEditor}
            onNotice={ui.notify}
          />
        </Suspense>
      )}
      {aux.diff && (
        <Suspense fallback={null}>
          <DiffPane
            sessionId={sessionId}
            spec={aux.diff}
            readOnly={currentDetail.data?.agentMode === "plan"}
            dark={theme === "dark"}
            actionsRef={diffActionsRef}
            onClose={closeDiff}
            onNotice={ui.notify}
          />
        </Suspense>
      )}
    </div>
  ) : (
    <section className="workbench">
      <EmptyState sessions={sessions.data ?? []} providers={providers.data} onSelect={(id) => ui.selectSession(id)}
        onCreate={() => ui.setNewSessionOpen(true)} onOpenSettings={(tab) => ui.openSettings(tab)}
        onOpenNavMenu={openNavMenu} onExample={onExample} />
    </section>
  );
  // 会话区边界：对话/编辑器/diff 任一出错只降级这一区域，侧栏、面板与输入框仍在
  const main = <ErrorBoundary label={t("会话区", "Conversation")} resetKey={sessionId}>{mainBody}</ErrorBoundary>;

  // 聊天模式（Phase 5）：整页替换工作台外壳
  if (mode === "chat" && chatModeEnabled) {
    return (
      <>
        <IconSprite />
        <ErrorBoundary label={t("对话模式", "Chat mode")} resetKey="chat">
          <Suspense fallback={<LoadingFallback />}>
            <ChatModeView />
          </Suspense>
        </ErrorBoundary>
      </>
    );
  }

  return (
    <>
      <IconSprite />
      <ErrorBoundary label={t("工作台", "Workbench")} resetKey="workbench">
      <Suspense fallback={<LoadingFallback />}>
        <Workbench
          sessions={sessions.data}
          agentState={currentState}
          onShowChat={chatModeEnabled
            ? () => {
                ui.setMode("chat");
                router.navigate("/");
              }
            : undefined}
          main={main}
        />
      </Suspense>
      </ErrorBoundary>
      <NewSessionDialog
        open={newSessionOpen}
        providers={providers.data ?? []}
        models={models.data ?? []}
        defaults={sessionDefaults}
        busy={create.isPending}
        onClose={() => ui.setNewSessionOpen(false)}
        onCreate={(values) => create.mutate(values)}
        onOpenSettings={(tab) => { ui.setNewSessionOpen(false); ui.openSettings(tab); }}
      />
      <CommandPalette open={paletteOpen} context={whenContext} onClose={() => ui.setPaletteOpen(false)} />
      {quickOpenOpen && sessionId && (
        <Suspense fallback={null}>
          <QuickOpen
            open={quickOpenOpen}
            sessionId={sessionId}
            onOpenFile={(path) => auxViews.openCodeOverlay(path)}
            onOpenInEditor={(path) => auxViews.openEditor(path)}
            onClose={() => ui.setQuickOpen(false)}
          />
        </Suspense>
      )}
      {settingsOpen && (
        <Suspense fallback={null}>
          {/* 门控渲染：设置弹窗 chunk 含全部分区，App 挂载即无条件渲染会让首屏白下整包 */}
          <SettingsDialog />
        </Suspense>
      )}
      <input
        ref={importInput}
        type="file"
        accept=".jsonl,application/x-ndjson"
        hidden
        aria-hidden
        tabIndex={-1}
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) importSessionFile(file);
          event.target.value = "";
        }}
      />
      <ConfirmDeleteDialog
        open={deleteTarget !== undefined}
        title={sessions.data?.find((session) => session.id === deleteTarget)?.title ?? deleteTarget ?? ""}
        running={deleteTargetRunning}
        onCancel={() => ui.setDeleteTarget(undefined)}
        onConfirm={confirmDelete}
      />
      <AnimatePresence>
        {notice && <Toast key="notice" notice={notice} onDismiss={dismissNotice} />}
      </AnimatePresence>
      {/* 只读代码浮层（Quick Open 打开；与编辑器/diff 互斥由 aux-views 保证） */}
      {aux.codeOverlay && sessionId && (
        <Suspense fallback={null}>
          <CodeOverlay
            sessionId={sessionId}
            path={aux.codeOverlay}
            onEdit={(path) => auxViews.openEditor(path)}
            onClose={() => auxViews.closeCodeOverlay()}
          />
        </Suspense>
      )}
      {/* 事件流断线重连提示：仅展示不阻塞交互，恢复后自动消失 */}
      {reconnecting && <div className="connection-banner" role="status">{t("连接中断，正在重连…", "Connection lost, reconnecting…")}</div>}
    </>
  );
}
