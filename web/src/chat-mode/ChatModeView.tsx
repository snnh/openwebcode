// 聊天模式主视图：ChatGPT 风格 [侧边栏会话列表 | 头部 + 消息流 + 输入区]。
// 数据统一走 lib/api.ts 的 chat 封装（REST）+ SSE 事件流。
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { useI18n } from "../i18n";
import { Icon, type IconName } from "../components/Icon";
import { Overlay } from "../components/Overlay";
import { ui } from "../app/ui-store";
import { router } from "../app/router";
import { chatMode } from "../app/chat-mode-store";
import { api } from "../lib/api";
import { streamBuffer } from "../chat/stream-buffer";
import { MOBILE_BREAKPOINT, useMediaQuery } from "../hooks/use-media-query";
import { ChatSessionList } from "./ChatSessionList";
import { ChatMessageList } from "./ChatMessageList";
import { ChatComposer, type ChatComposerApi } from "./ChatComposer";
import { ChatModelSelect, ChatSettings } from "./ChatSettings";
import { PythonStatusBadge } from "./PythonStatusBadge";
import { discardChatComposer, migrateChatComposer } from "./composer-store";
import type { ChatModelEntry, ChatSessionMeta } from "./types";

export function ChatModeView(): ReactElement {
  const { t } = useI18n();
  // 手机（≤768px）侧栏是覆盖式抽屉：初始收起、选中会话后自动收起；平板/桌面为常驻双栏
  const isNarrow = useMediaQuery(MOBILE_BREAKPOINT);
  const [sessions, setSessions] = useState<ChatSessionMeta[]>([]);
  const [models, setModels] = useState<ChatModelEntry[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>();
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(isNarrow);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [modelSaving, setModelSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  /** 模型/会话列表加载失败的可见错误与重试入口（避免把网络/401 故障显示成「未配置模型」）。 */
  const [dataError, setDataError] = useState<string>();
  /** 发送成功后递增，驱动 ChatMessageList 重拉历史（自己的消息立即可见）。 */
  const [messagesVersion, setMessagesVersion] = useState(0);
  /** 首页空态（居中问候 + 居中输入框）：无会话或新建会话尚未发消息时为 true。 */
  const [fresh, setFresh] = useState(false);
  /** ChatComposer 建议行注入接口。 */
  const composerApi = useRef<ChatComposerApi | undefined>(undefined);
  /** 手机抽屉元素（焦点管理用）。 */
  const sidebarRef = useRef<HTMLDivElement>(null);
  // 空态建议按 SUGGESTION_PAGE 步长轮转（换一批）
  const [suggestionOffset, setSuggestionOffset] = useState(0);
  const visibleSuggestions = SUGGESTIONS.slice(suggestionOffset, suggestionOffset + SUGGESTION_PAGE);

  // 进入窄视口自动收起侧栏（桌面缩窗到手机宽度时抽屉不抢占主区）
  useEffect(() => {
    if (isNarrow) setSidebarCollapsed(true);
  }, [isNarrow]);
  // 手机抽屉：打开时焦点进抽屉、Esc 关闭、Tab 焦点在抽屉内循环、关闭后焦点归还。
  // 与 Rail.tsx MobileNavMenu 同款交互，统一移动端抽屉的 a11y 行为。
  useEffect(() => {
    if (!isNarrow || sidebarCollapsed) return undefined;
    const drawer = sidebarRef.current;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    drawer?.focus();
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setSidebarCollapsed(true);
        return;
      }
      if (event.key === "Tab" && drawer) {
        const focusables = drawer.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !drawer.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !drawer.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      previouslyFocused?.focus();
    };
  }, [isNarrow, sidebarCollapsed]);

  // 无可用 provider（未配置任何模型）时禁用新建会话
  const canCreate = models.some((entry) => entry.models.length > 0);

  const loadModels = useCallback(async (): Promise<void> => {
    try {
      setModels(await api.chatModels());
    } catch {
      setDataError(t("模型列表加载失败，请检查网络或访问令牌后重试", "Failed to load models. Check your network or access token and retry."));
    }
  }, [t]);

  const loadSessions = useCallback(async (): Promise<void> => {
    try {
      const data = await api.chatSessions();
      setSessions(data);
      setActiveSessionId((current) => current ?? data[0]?.id);
      setDataError(undefined);
    } catch {
      setDataError(t("对话列表加载失败，请检查网络或访问令牌后重试", "Failed to load chat list. Check your network or access token and retry."));
    }
    setLoading(false);
  }, [t]);

  useEffect(() => {
    // 仅挂载时加载一次会话列表与可用模型
    void loadSessions();
    void loadModels();
  }, [loadSessions, loadModels]);

  function retryLoad(): void {
    setDataError(undefined);
    setLoading(true);
    void Promise.all([loadSessions(), loadModels()]);
  }

  /** 新建会话并选中；成功返回会话 id（首页直发时由 ChatComposer ensureSession 调用）。 */
  async function createSession(): Promise<string | undefined> {
    // provider/model 取全局 chat 配置默认，默认取可用模型列表首项；无可用 provider 时不创建
    try {
      const config = await api.chatConfig().catch(() => ({} as { defaultProvider?: string; defaultModel?: string }));
      const provider = config.defaultProvider ?? models.find((entry) => entry.models.length > 0)?.provider;
      const model = config.defaultModel ?? models.find((entry) => entry.models.length > 0)?.models[0]?.id;
      if (!provider || !model) {
        ui.notify(t("尚未配置可用模型，请先在设置中配置服务商", "No model available; configure a provider in Settings first"), "error");
        return undefined;
      }

      const session = await api.chatCreateSession({ provider, model });
      // 首页未建会话时输入的草稿随新建会话迁移，避免点「新对话」后草稿看起来丢了
      migrateChatComposer("new", session.id);
      setSessions((previous) => [session, ...previous]);
      setActiveSessionId(session.id);
      setFresh(true);
      return session.id;
    } catch {
      ui.notify(t("创建对话失败", "Failed to create chat"), "error");
    }
    return undefined;
  }

  async function handleDeleted(id: string): Promise<void> {
    discardChatComposer(id);
    // 删除会话同步清理按会话键控的临时状态，避免侧栏已消失但运行态/
    // Python 徽标/流式缓冲仍占着该 id。
    chatMode.removeSession(id);
    streamBuffer.discard(id);
    if (activeSessionId === id) {
      setActiveSessionId(undefined);
      setFresh(false);
    }
    await loadSessions();
  }

  function handleSelect(id: string): void {
    setFresh(false);
    setActiveSessionId(id);
    // 手机抽屉：选中会话后自动收起（桌面双栏行为不变）
    if (isNarrow) setSidebarCollapsed(true);
  }

  async function handleModelChange(provider: string, model: string): Promise<void> {
    const current = sessions.find((session) => session.id === activeSessionId);
    if (!current || modelSaving || (current.provider === provider && current.model === model)) return;
    const id = current.id;
    setModelSaving(true);
    setSessions((previous) => previous.map((session) => (session.id === id ? { ...session, provider, model } : session)));
    try {
      const updated = await api.chatPatch(id, { provider, model });
      setSessions((previous) => previous.map((session) => (session.id === id ? updated : session)));
    } catch {
      setSessions((previous) => previous.map((session) => (
        session.id === id && session.provider === provider && session.model === model ? current : session
      )));
      ui.notify(t("模型切换失败，请重试", "Failed to switch model; please try again"), "error");
    } finally {
      setModelSaving(false);
    }
  }

  /** 首页空态发送成功后切回常规布局并刷新。 */
  function handleSent(): void {
    setFresh(false);
    setMessagesVersion((version) => version + 1);
    void loadSessions();
  }

  if (loading) {
    return <div className="chat-empty"><p>{t("加载中…", "Loading…")}</p></div>;
  }

  const activeSession = sessions.find((session) => session.id === activeSessionId);
  const activeTitle = activeSession?.title;

  return (
    <div className={`chat-mode-shell${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
      <div className="chat-sidebar" ref={sidebarRef} tabIndex={-1} aria-label={t("对话列表", "Chat list")}>
        <div className="chat-sidebar-header">
          <button
            className="chat-new-chat-btn"
            disabled={!canCreate}
            title={canCreate ? undefined : t("尚未配置可用模型，请先在设置中配置服务商", "No model available; configure a provider in Settings first")}
            onClick={() => void createSession()}
          >
            <span className="chat-new-chat-icon"><Icon name="edit" size={15} /></span>
            <span>{t("新对话", "New chat")}</span>
          </button>
          <button
            className="icon-btn"
            aria-label={t("收起侧边栏", "Collapse sidebar")}
            title={t("收起侧边栏", "Collapse sidebar")}
            onClick={() => setSidebarCollapsed(true)}
          >
            <Icon name="chevrons-left" />
          </button>
        </div>
        <ChatSessionList
          sessions={sessions}
          activeId={activeSessionId}
          onSelect={handleSelect}
          onRefresh={() => void loadSessions()}
          onDeleted={(id) => void handleDeleted(id)}
        />
        <div className="chat-sidebar-footer">
          <button
            className="chat-sidebar-row"
            title={t("切换到编码工作台", "Switch to Workbench")}
            onClick={() => {
              ui.setMode("workbench");
              router.navigate("/workbench");
            }}
          >
            <Icon name="terminal" size={15} /> {t("工作台", "Workbench")}
            <Icon name="chevrons-right" size={13} />
          </button>
        </div>
      </div>
      {/* 手机抽屉遮罩：点击关闭（z-index 低于抽屉一档，仅 ≤768px 由 CSS 显示） */}
      {isNarrow && !sidebarCollapsed && (
        <div className="chat-sidebar-backdrop" aria-hidden onClick={() => setSidebarCollapsed(true)} />
      )}
      <div className="chat-main">
        {dataError && (
          <div className="chat-load-error" role="alert">
            <span>{dataError}</span>
            <button type="button" className="btn small" onClick={retryLoad}>{t("重试", "Retry")}</button>
          </div>
        )}
        <div className="chat-main-header">
          {sidebarCollapsed && (
            <>
              <button
                className="icon-btn"
                aria-label={t("展开侧边栏", "Expand sidebar")}
                onClick={() => setSidebarCollapsed(false)}
              >
                <Icon name="panel-left" />
              </button>
              <button
                className="icon-btn"
                aria-label={t("新对话", "New chat")}
                disabled={!canCreate}
                onClick={() => void createSession()}
              >
                <Icon name="edit" />
              </button>
              <button
                className="icon-btn chat-header-workbench"
                aria-label={t("工作台", "Workbench")}
                title={t("工作台", "Workbench")}
                onClick={() => {
                  ui.setMode("workbench");
                  router.navigate("/workbench");
                }}
              >
                <Icon name="terminal" />
              </button>
            </>
          )}
          <div className="chat-main-heading">
            {activeSession ? (
              <ChatModelSelect
                provider={activeSession.provider}
                model={activeSession.model}
                models={models}
                disabled={modelSaving}
                onChange={(provider, model) => void handleModelChange(provider, model)}
              />
            ) : (
              <span className="title">{t("新对话", "New Chat")}</span>
            )}
            {activeTitle && activeSession && <span className="chat-main-subtitle">{activeTitle}</span>}
          </div>
          <div className="chat-main-actions">
            {activeSessionId && <PythonStatusBadge sessionId={activeSessionId} />}
            {activeSessionId && (
              <button
                className="icon-btn"
                aria-label={t("对话设置", "Chat settings")}
                title={t("对话设置", "Chat settings")}
                onClick={() => setSettingsOpen(true)}
              >
                <Icon name="settings" />
              </button>
            )}
          </div>
        </div>
        {activeSessionId && !fresh ? (
          <>
            <ChatMessageList sessionId={activeSessionId} reloadToken={messagesVersion} />
            <ChatComposer sessionId={activeSessionId} onSent={handleSent} />
          </>
        ) : (
          <div className="chat-home">
            <div className="chat-home-hero">
              <h1 className="chat-home-greeting">{t("有什么可以帮忙的？", "What can I help with?")}</h1>
            </div>
            <ChatComposer
              sessionId={activeSessionId}
              ensureSession={createSession}
              onSent={handleSent}
              apiRef={composerApi}
            />
            <div className="chat-suggestions">
              {visibleSuggestions.map((suggestion) => (
                <button
                  key={suggestion.icon}
                  type="button"
                  className="chat-suggestion"
                  onClick={() => void composerApi.current?.send(t(suggestion.zh, suggestion.en))}
                >
                  <span className="chat-suggestion-icon"><Icon name={suggestion.icon} size={15} /></span>
                  <span className="chat-suggestion-label">{t(suggestion.labelZh, suggestion.labelEn)}</span>
                </button>
              ))}
              {SUGGESTIONS.length > SUGGESTION_PAGE && (
                <button
                  type="button"
                  className="chat-suggestion chat-suggestion-more"
                  aria-label={t("换一批建议", "More suggestions")}
                  onClick={() => setSuggestionOffset((value) => (value + SUGGESTION_PAGE) % SUGGESTIONS.length)}
                >
                  <span className="chat-suggestion-icon"><Icon name="undo" size={15} /></span>
                  <span className="chat-suggestion-label">{t("换一批", "More")}</span>
                </button>
              )}
            </div>
            {!canCreate && (
              <p className="chat-muted-hint">
                {t("尚未配置可用模型，请先在设置中配置服务商", "No model available; configure a provider in Settings first")}
                <button
                  type="button"
                  className="btn small"
                  onClick={() => { ui.setMode("workbench"); ui.openSettings("models"); router.navigate("/workbench"); }}
                >
                  {t("打开设置", "Open settings")}
                </button>
              </p>
            )}
          </div>
        )}
      </div>
      <Overlay
        open={settingsOpen && activeSessionId !== undefined}
        label={t("对话设置", "Chat settings")}
        onClose={() => setSettingsOpen(false)}
      >
        {activeSessionId && (
          <ChatSettings
            sessionId={activeSessionId}
            onClose={() => setSettingsOpen(false)}
            onSaved={() => void loadSessions()}
          />
        )}
      </Overlay>
    </div>
  );
}

/** 首页空态建议行（ChatGPT 风格）：点击注入引导文本并聚焦输入框。 */
const SUGGESTIONS: Array<{ icon: IconName; labelZh: string; labelEn: string; zh: string; en: string }> = [
  { icon: "image", labelZh: "生成图片", labelEn: "Generate an image", zh: "帮我生成一张图片：", en: "Generate an image of " },
  { icon: "edit", labelZh: "撰写或编辑", labelEn: "Write or edit", zh: "帮我写", en: "Help me write " },
  { icon: "search", labelZh: "搜索网页", labelEn: "Search the web", zh: "搜索一下：", en: "Search the web for " },
  { icon: "terminal", labelZh: "写点代码", labelEn: "Write some code", zh: "帮我写一段代码：", en: "Write some code for me: " },
  { icon: "file", labelZh: "总结要点", labelEn: "Summarize", zh: "帮我总结以下内容：", en: "Summarize the following: " },
  { icon: "clock", labelZh: "制定计划", labelEn: "Make a plan", zh: "帮我制定一个计划：", en: "Make a plan for " },
];

/** 每屏展示的建议条数；「换一批」按该步长轮转（确定性循环，不随机） */
const SUGGESTION_PAGE = 3;
