import { lazy, Suspense, useEffect, useMemo, useState, type PointerEvent as ReactPointerEvent, type ReactElement } from "react";
import { Icon, type IconName } from "../components/Icon";
import { INACTIVE_STATES, stateLabel } from "../lib/agent-state";
import { deriveWindowInfo, windowUtilization } from "../lib/context-window";
import { buildCostSummary, selectContextStatusMetrics } from "../lib/context-metrics";
import { formatCurrency, formatTokensShort } from "../lib/format";
import { useStore } from "../app/store";
import { sessionStore } from "../app/session-store";
import { useContextViewQuery, useExtensionsQuery, useModelsQuery, useSessionsQuery } from "../app/queries";
import { layout, layoutStore, type BottomTab } from "./layout";
import { useI18n } from "../i18n";
import { useMediaQuery } from "../hooks/use-media-query";
import { ErrorBoundary } from "../components/ErrorBoundary";

// 底部面板标签各自独立 chunk，仅在打开对应标签页时加载
const ContextPanel = lazy(() => import("../panels/ContextPanel").then((m) => ({ default: m.ContextPanel })));
const CheckpointsPanel = lazy(() => import("../panels/CheckpointsPanel").then((m) => ({ default: m.CheckpointsPanel })));
const TimelinePanel = lazy(() => import("../panels/TimelinePanel").then((m) => ({ default: m.TimelinePanel })));
const SubagentsPanel = lazy(() => import("../panels/SubagentsPanel").then((m) => ({ default: m.SubagentsPanel })));
const SandboxPanel = lazy(() => import("../panels/SandboxPanel").then((m) => ({ default: m.SandboxPanel })));
const CostPanel = lazy(() => import("../panels/CostPanel").then((m) => ({ default: m.CostPanel })));
const PerfPanel = lazy(() => import("../panels/PerfPanel").then((m) => ({ default: m.PerfPanel })));
const EvalPanel = lazy(() => import("../panels/EvalPanel").then((m) => ({ default: m.EvalPanel })));
const DshSyncPanel = lazy(() => import("../panels/DshSyncPanel").then((m) => ({ default: m.DshSyncPanel })));

/** 移动端常驻标签（其余折叠进第二行，默认收起） */
const PRIMARY_TABS: BottomTab[] = ["context", "taskTimeline", "cost"];

const TAB_META: Record<BottomTab, { zh: string; en: string; icon: IconName }> = {
  context: { zh: "上下文", en: "Context", icon: "layers" },
  taskTimeline: { zh: "时间线", en: "Timeline", icon: "timeline" },
  timeline: { zh: "检查点", en: "Checkpoints", icon: "history" },
  cost: { zh: "成本", en: "Cost", icon: "chart" },
  subagents: { zh: "子代理", en: "Subagents", icon: "git" },
  sandbox: { zh: "沙盒", en: "Sandbox", icon: "shield" },
  perf: { zh: "性能", en: "Perf", icon: "clock" },
  eval: { zh: "评测", en: "Eval", icon: "chart" },
  // 同步语义最接近的现有图标：undo 的回环箭头（Icon.tsx 无专用 sync 图标）
  dshSync: { zh: "dsh 同步", en: "dsh Sync", icon: "undo" },
};

/** 标签条右侧的会话状态项：状态点+文案（移动端仅此项），桌面加 tokens·成本与窗口占用 %（语义沿用旧状态行） */
function PanelStatus({ sessionId, agentState, mobile }: { sessionId: string; agentState?: string | undefined; mobile: boolean }): ReactElement {
  const { t } = useI18n();
  const sessions = useSessionsQuery();
  const contextView = useContextViewQuery(sessionId, selectContextStatusMetrics);
  const models = useModelsQuery();
  const watermark = useStore(sessionStore, (state) => state.watermarks[sessionId]);
  const liveStatus = agentState && !INACTIVE_STATES.has(agentState) ? agentState : "idle";

  const session = sessions.data?.find((item) => item.id === sessionId);
  const costSummary = useMemo(
    () => contextView.data ? buildCostSummary(contextView.data, formatCurrency) : undefined,
    [contextView.data],
  );
  const model = useMemo(
    () => models.data?.find((item) => item.id === session?.model && item.provider === session?.provider),
    [models.data, session?.model, session?.provider],
  );
  const windowInfo = useMemo(() => deriveWindowInfo(watermark, contextView.data?.stats, model), [watermark, contextView.data?.stats, model]);
  const windowShare = windowUtilization(windowInfo);
  const windowPercent = windowShare !== undefined ? Math.round(windowShare * 100) : undefined;

  return (
    <div className="panel-status" aria-label={t("会话状态", "Session status")}>
      <span className={`status-live status-${liveStatus}`}>
        <i aria-hidden /> <span className="status-live-text">{liveStatus === "idle" ? t("空闲", "Idle") : t(...stateLabel(liveStatus))}</span>
      </span>
      {session && (
        <>
          <span className="status-optional">
            {session.agentMode === "plan" ? t("计划", "Plan") : session.agentMode === "goal" ? t("目标", "Goal") : t("代码", "Code")}
          </span>
          <span className="panel-status-model" title={`${session.provider}/${session.model}`}>{session.model}</span>
        </>
      )}
      {!mobile && costSummary && (
        <span className="status-optional" title={t("本会话 tokens 与成本", "Tokens and cost for this session")}>
          {formatTokensShort(costSummary.tokens)} tok · {costSummary.costLabel}{costSummary.unpricedTokens > 0 ? " *" : ""}
        </span>
      )}
      {!mobile && windowPercent !== undefined && (
        <span className="status-optional" title={t("上下文窗口占用", "Context window usage")}>{t("窗口", "ctx")} {windowPercent}%</span>
      )}
    </div>
  );
}

interface BottomPanelProps {
  sessionId?: string | undefined;
  agentState?: string | undefined;
  mobile: boolean;
}

/**
 * 底部面板：context/timeline/subagents/sandbox/cost/perf/eval 页签（eval 仅 owc-eval 扩展启用时显示，
 * dshSync 仅 dsh-sync 扩展启用时显示）
 * + 开合/高度拖拽（layout store，localStorage 旧键名持久化）+ 会话状态项。
 * 各面板自取数（qk/store），行为对等旧 components/BottomPanel。
 */
export function BottomPanel({ sessionId, agentState, mobile = false }: BottomPanelProps): ReactElement {
  const { t } = useI18n();
  const bottomOpen = useStore(layoutStore, (state) => state.bottomOpen);
  const tab = useStore(layoutStore, (state) => state.bottomTab);
  const height = useStore(layoutStore, (state) => state.bottomHeight);
  // 移动端第二行标签折叠：默认收起、不持久化；面板展开时自动展开，「收起」按钮始终可收回
  const [tabsExpanded, setTabsExpanded] = useState(false);
  // ≤560px 时标签条换行：第二行标签必须排在状态行之前，避免状态行把两行标签隔开
  const narrowTabs = useMediaQuery("(max-width: 560px)");
  const extensions = useExtensionsQuery();
  const evalEnabled = extensions.data?.some((extension) => extension.id === "owc-eval" && extension.enabled) === true;
  const dshSyncEnabled = extensions.data?.some((extension) => extension.id === "dsh-sync" && extension.enabled) === true;
  const timelineExtension = extensions.data?.find((extension) => extension.id === "timeline");
  const timelineEnabled = timelineExtension?.enabled === true;
  const timelineDecimals = typeof timelineExtension?.config.progressDecimals === "number"
    ? Math.max(0, Math.min(3, timelineExtension.config.progressDecimals))
    : 2;

  // 扩展未启用时对应页签不出现（allTabs 过滤 + 下方兜底复位当前页签）
  const allTabs = (Object.keys(TAB_META) as BottomTab[]).filter((item) =>
    (item !== "eval" || evalEnabled) && (item !== "dshSync" || dshSyncEnabled) && (item !== "taskTimeline" || timelineEnabled));
  const primaryTabs = mobile ? allTabs.filter((item) => PRIMARY_TABS.includes(item)) : allTabs;
  const secondaryTabs = mobile ? allTabs.filter((item) => !PRIMARY_TABS.includes(item)) : [];
  // 第二行显隐只看 tabsExpanded：当前标签在折叠区也不强制展开，保证「收起」永远可用
  const showSecondary = secondaryTabs.length > 0 && tabsExpanded;

  // 面板展开时自动展开第二行标签（移动端），收起面板时恢复紧凑标签条
  useEffect(() => { setTabsExpanded(bottomOpen); }, [bottomOpen]);
  useEffect(() => {
    // 只在扩展清单查询成功后复位：查询未回时 enabled 为 false 属「未知」而非「未启用」，
    // 提前复位会把持久化的 dshSync 页签在刷新首帧写回 context（页面刷新后页签丢失）。
    if (!extensions.isSuccess) return;
    if (!evalEnabled && tab === "eval") layout.setBottomTab("context");
    if (!dshSyncEnabled && tab === "dshSync") layout.setBottomTab("context");
    if (!timelineEnabled && tab === "taskTimeline") layout.setBottomTab("context");
  }, [extensions.isSuccess, evalEnabled, dshSyncEnabled, timelineEnabled, tab]);

  // 顶部拖拽调高：向上拖增大高度（pointer 事件兼容鼠标/触控）；键盘 ArrowUp/Down 每次 40px。
  // 拖拽期 rAF 更新内存态，pointerup 时落盘一次 localStorage。
  const startDrag = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = height;
    let latestY = startY;
    let frame = 0;
    const apply = (): void => {
      frame = 0;
      layout.setBottomHeight(startHeight + (startY - latestY), false);
    };
    const onMove = (move: PointerEvent): void => {
      latestY = move.clientY;
      if (!frame) frame = requestAnimationFrame(apply);
    };
    const onUp = (): void => {
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      layout.setBottomHeight(startHeight + (startY - latestY), false);
      layout.persistBottomHeight();
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const selectTab = (item: BottomTab): void => {
    if (item === tab) layout.setBottomOpen(!bottomOpen);
    else {
      layout.setBottomTab(item);
      layout.setBottomOpen(true);
    }
  };

  const running = agentState !== undefined && !INACTIVE_STATES.has(agentState);

  const secondaryTabButtons = secondaryTabs.map((item) => (
    <button
      key={item}
      className={tab === item && bottomOpen ? "active" : ""}
      aria-pressed={tab === item && bottomOpen}
      onClick={() => selectTab(item)}
    >
      <Icon name={TAB_META[item].icon} size={14} />
      {t(TAB_META[item].zh, TAB_META[item].en)}
    </button>
  ));

  return (
    <section className={`bottom-panel${bottomOpen ? " open" : ""}`} aria-label={t("面板", "Panel")}>
      {bottomOpen && !mobile && (
        <button
          className="panel-resize"
          aria-label={t("调整面板高度（方向键上下）", "Resize panel (use arrow keys)")}
          title={t("拖拽或用方向键调整面板高度", "Drag or use arrow keys to resize the panel")}
          onPointerDown={startDrag}
          onKeyDown={(event) => {
            if (event.key === "ArrowUp") layout.setBottomHeight(height + 40);
            if (event.key === "ArrowDown") layout.setBottomHeight(height - 40);
          }}
        />
      )}
      <div className="panel-tabs">
        <div className="panel-tabs-scroll">
        {primaryTabs.map((item) => (
          <button
            key={item}
            className={tab === item && bottomOpen ? "active" : ""}
            aria-pressed={tab === item && bottomOpen}
            aria-label={t(TAB_META[item].zh, TAB_META[item].en)}
            title={t(TAB_META[item].zh, TAB_META[item].en)}
            onClick={() => selectTab(item)}
          >
            <Icon name={TAB_META[item].icon} size={14} />
            <span className="panel-tab-label">{t(TAB_META[item].zh, TAB_META[item].en)}</span>
          </button>
        ))}
        {secondaryTabs.length > 0 && (
          <button
            className={`panel-tabs-more${showSecondary ? " open" : ""}`}
            aria-expanded={showSecondary}
            aria-label={showSecondary ? t("收起更多面板标签", "Collapse more panel tabs") : t("更多面板标签", "More panel tabs")}
            title={showSecondary ? t("收起更多面板标签", "Collapse more panel tabs") : t("更多面板标签（子代理 / 沙盒 / 性能）", "More panel tabs (Subagents / Sandbox / Perf)")}
            onClick={() => setTabsExpanded((value) => !value)}
          >
            <Icon name="more" size={14} />
          </button>
        )}
        </div>
        {showSecondary && narrowTabs && (
          <div className="panel-tabs-secondary-inline" role="group" aria-label={t("更多面板标签", "More panel tabs")}>
            {secondaryTabButtons}
          </div>
        )}
        {sessionId && <PanelStatus sessionId={sessionId} agentState={agentState} mobile={mobile} />}
        <button
          className="panel-fold"
          aria-label={bottomOpen ? t("收起面板", "Collapse panel") : t("展开面板", "Expand panel")}
          onClick={() => layout.setBottomOpen(!bottomOpen)}
        >
          <Icon name={bottomOpen ? "chevron-down" : "chevron-up"} size={14} />
        </button>
      </div>
      {/* ≤560px 的第二行标签已内联到 .panel-tabs（排在状态行之前）；更宽屏保持独立一行 */}
      {showSecondary && !narrowTabs && (
        <div className="panel-tabs panel-tabs-secondary">
          {secondaryTabButtons}
        </div>
      )}
      {bottomOpen && (
        <div className="panel-content" style={{ height }}>
          {/* 面板分块加载失败或面板内部抛错只影响面板区，不牵动整个工作台（切标签自动复位） */}
          <ErrorBoundary label={t("面板", "Panel")} resetKey={tab}>
          <Suspense fallback={<div className="panel-loading">{t("加载中…", "Loading…")}</div>}>
          {tab === "context" && <ContextPanel sessionId={sessionId} running={running} />}
          {tab === "timeline" && <CheckpointsPanel sessionId={sessionId} running={running} />}
          {tab === "taskTimeline" && timelineEnabled && <TimelinePanel sessionId={sessionId} running={running} decimals={timelineDecimals} />}
          {tab === "subagents" && <SubagentsPanel sessionId={sessionId} />}
          {tab === "sandbox" && <SandboxPanel sessionId={sessionId} />}
          {tab === "cost" && <CostPanel />}
          {tab === "perf" && <PerfPanel sessionId={sessionId} />}
          {tab === "eval" && evalEnabled && <EvalPanel />}
          {tab === "dshSync" && dshSyncEnabled && <DshSyncPanel />}
          </Suspense>
          </ErrorBoundary>
        </div>
      )}
    </section>
  );
}
