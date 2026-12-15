/**
 * 工作台外壳：桌面 grid [活动栏 | 侧栏 | 主区] + 底部状态条；
 * 移动端（手机 ≤768px）单列 + 侧栏 fixed 抽屉 + 遮罩 + Esc 关闭 + 选中会话自动收起。
 * 769–1100px 保留活动栏、侧栏改为覆盖式抽屉（避免主区被 280px 常驻栏挤到 441px）。
 * 布局偏好持久化在 layout.ts（旧 localStorage 键名沿用）。
 * BottomPanel（底部面板区）Phase 2 接入；F6 区域轮换随命令体系 Phase 3 接入。
 */
import { useCallback, useEffect, useRef, type ReactElement, type ReactNode } from "react";
import type { Session } from "../lib/contracts";
import { unreadCount } from "../lib/notifications";
import { useStore } from "../app/store";
import { ui, uiStore } from "../app/ui-store";
import { sessionMeta, sessionStore } from "../app/session-store";
import { COMPACT_SIDEBAR_BREAKPOINT, MOBILE_BREAKPOINT, useMediaQuery } from "../hooks/use-media-query";
import { useI18n } from "../i18n";
import { Icon } from "../components/Icon";
import { layout, layoutStore, type SidebarView } from "./layout";
import { ActivityBar, MobileNavMenu, type RailActions } from "./Rail";
import { SidebarViews } from "./SidebarViews";
import { AnimatePresence } from "motion/react";
import { BottomPanel } from "./BottomPanel";

interface WorkbenchProps {
  /** 会话列表（undefined = 加载中） */
  sessions?: Session[] | undefined;
  /** 当前会话 agent 运行态（App 由 useAgentRun/sessionStore 推导） */
  agentState?: string | undefined;
  /** 切到聊天模式（仅聊天模式启用时传入；活动栏底部入口） */
  onShowChat?: (() => void) | undefined;
  main: ReactNode;
}

export function Workbench({ sessions, agentState, onShowChat, main }: WorkbenchProps): ReactElement {
  const { t } = useI18n();
  const isMobile = useMediaQuery(MOBILE_BREAKPOINT);
  const isCompact = useMediaQuery(COMPACT_SIDEBAR_BREAKPOINT);
  const layoutState = useStore(layoutStore, (state) => state);
  const currentId = useStore(uiStore, (state) => state.sessionId);
  // 运行态/待回答计数下沉到 SessionsView：避免任意会话的 agent.state 事件
  // 重渲整个工作台外壳与主区。problemsBadges 仍需要在这里驱动活动栏角标。
  const problemsBadges = useStore(sessionStore, (state) => state.problemsBadges);
  const notifications = useStore(uiStore, (state) => state.notifications);

  // 窄窗口抽屉只在当前视口内开合，不污染桌面侧栏的持久化展开状态。
  // 769–1100px 使用 compactSidebarOpen：默认收起，活动栏仍保留，点击图标覆盖式展开。
  const sidebarOverlay = isMobile || isCompact;
  const sidebarVisible = isMobile
    ? layoutState.mobileSidebarOpen
    : isCompact ? layoutState.compactSidebarOpen : layoutState.sidebarVisible;
  const closeSidebar = useCallback((): void => {
    if (isMobile) layout.setMobileSidebarOpen(false);
    else if (isCompact) layout.setCompactSidebarOpen(false);
  }, [isMobile, isCompact]);
  const sidebarRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isMobile) layout.setMobileSidebarOpen(false);
  }, [isMobile]);
  useEffect(() => {
    if (!isCompact) layout.setCompactSidebarOpen(false);
  }, [isCompact]);
  // 覆盖式抽屉：Esc 关闭、打开时焦点进入抽屉、Tab 在抽屉内循环、关闭后归还焦点
  // （点击遮罩关闭由 backdrop 的 onClick 承担）。
  useEffect(() => {
    if (!sidebarOverlay || !sidebarVisible) return undefined;
    const drawer = sidebarRef.current;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    drawer?.focus();
    const focusables = (): HTMLElement[] => Array.from(drawer?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ) ?? []);
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        // 抽屉的 Esc 只负责关闭抽屉：阻止冒泡到 window 的命令分发，
        // 否则运行中会同时命中 session.abort 中断会话。
        event.preventDefault();
        event.stopPropagation();
        if (isMobile) layout.setMobileSidebarOpen(false);
        else if (isCompact) layout.setCompactSidebarOpen(false);
        return;
      }
      if (event.key !== "Tab" || !drawer) return;
      const list = focusables();
      if (list.length === 0) { event.preventDefault(); drawer.focus(); return; }
      const first = list[0]!;
      const last = list[list.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !drawer.contains(active)) { event.preventDefault(); last.focus(); }
      } else if (active === last || !drawer.contains(active)) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      previouslyFocused?.focus();
    };
  }, [sidebarOverlay, sidebarVisible, isMobile, isCompact]);
  // 打开 Problems 侧栏视图即视为已查看，清除角标
  const problemsBadge = currentId ? problemsBadges[currentId] ?? 0 : 0;
  useEffect(() => {
    if (layoutState.sidebarView === "problems" && sidebarVisible && currentId) {
      sessionMeta.clearProblemsBadge(currentId);
    }
  }, [layoutState.sidebarView, sidebarVisible, currentId]);

  const showView = (view: SidebarView): void => {
    if (!sidebarOverlay) {
      layout.showView(view);
      return;
    }
    // 覆盖式抽屉：点当前视图图标收起，否则切换视图并展开
    if (sidebarVisible && layoutState.sidebarView === view) {
      closeSidebar();
      return;
    }
    layout.selectView(view);
    if (isMobile) layout.setMobileSidebarOpen(true);
    else layout.setCompactSidebarOpen(true);
  };

  // 覆盖式抽屉：选中会话后收起侧栏（桌面常驻侧栏行为不变）
  const selectSession = useCallback((id: string): void => {
    ui.selectSession(id);
    if (sidebarOverlay) closeSidebar();
  }, [sidebarOverlay, closeSidebar]);

  const railActions: RailActions = {
    activeView: layoutState.sidebarView,
    problemsBadge,
    notificationsBadge: unreadCount(notifications),
    onShowView: showView,
    onShowHelp: () => ui.openSettings("shortcuts"),
    onShowNotifications: () => ui.openSettings("notifications"),
    onOpenSettings: () => ui.openSettings(),
    onShowChat,
  };

  const sidebarContent = (
    <SidebarViews sessions={sessions} currentId={currentId} onSelectSession={selectSession} />
  );


  return (
    <div
      className="console-shell wb-shell"
      style={isMobile || isCompact ? undefined : { gridTemplateColumns: sidebarVisible ? `48px ${layoutState.sidebarWidth}px minmax(0, 1fr)` : "48px minmax(0, 1fr)" }}
    >
      {/* 窄屏不渲染桌面活动栏：导航入口由左上角 logo 触发的左侧滑出菜单承担 */}
      {!isMobile && (
        <div className="wb-zone wb-activity" data-wb-zone="activity" tabIndex={-1} role="navigation" aria-label={t("活动栏", "Activity Bar")}>
          <ActivityBar {...railActions} sidebarVisible={sidebarVisible} onToggleSidebar={() => { if (isCompact) layout.toggleCompactSidebar(); else layout.toggleSidebar(); }} />
        </div>
      )}
      {isMobile && (
        <AnimatePresence>
          {layoutState.mobileNavOpen && (
            <MobileNavMenu key="mobile-nav" onClose={() => layout.setMobileNavOpen(false)} {...railActions} />
          )}
        </AnimatePresence>
      )}
      {sidebarOverlay && sidebarVisible && (
        <div className="wb-sidebar-backdrop" aria-hidden onClick={closeSidebar} />
      )}
      {sidebarVisible && (
        <div ref={sidebarRef} className="wb-zone wb-sidebar" data-wb-zone="sidebar" tabIndex={-1} role="complementary" aria-label={t("侧边栏", "Sidebar")}>
          {sidebarOverlay && (
            <div className="wb-sidebar-mobile-bar">
              <span>{t("导航", "Navigation")}</span>
              <button
                type="button"
                className="icon-btn"
                aria-label={t("关闭侧边栏", "Close sidebar")}
                title={t("关闭侧边栏", "Close sidebar")}
                onClick={closeSidebar}
              >
                <Icon name="x" size={17} />
              </button>
            </div>
          )}
          {sidebarContent}
        </div>
      )}
      <div className="wb-zone wb-main" data-wb-zone="main" tabIndex={-1} role="main" aria-label={t("对话", "Conversation")}>
        {main}
      </div>
      <BottomPanel sessionId={currentId} agentState={agentState} mobile={isMobile} />
    </div>
  );
}
