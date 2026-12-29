/**
 * 主区标签条 + 子代理标签内容（二者合一）：
 * - SubagentTabStrip：最左固定「主对话」标签 + 可选终端标签 + 每个 spawn 调用一个动态标签。
 *   标签状态由 App 装配层的 useSubagentTabs/useTerminalTabs 持有（按会话隔离），选中互斥在 ChatView 协调。
 * - SubagentTabView：按标签 toolCallId 过滤出该次 spawn 调用的运行组；组内可逐成员切换，
 *   当前成员以 SubagentThread 渲染与主对话同款的消息流（任务/正文/思考/工具调用/工具结果）。
 */
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from "react";
import type { LiveSubagentRun, TimelineTree, TodoItem } from "../lib/contracts";
import { snippet } from "../lib/subagent-runs";
import type { SubagentTab } from "../hooks/use-subagent-tabs";
import { groupSubagentRuns } from "../panels/SubagentsPanel";
import { SubagentRoleBadge, SubagentRunStats, SubagentStatusChip } from "./SubagentRunCard";
import { SubagentThread } from "./SubagentThread";
import { TimelineChip } from "./TimelineChip";
import { Icon } from "../components/Icon";
import { useI18n } from "../i18n";
import { shortModelName } from "../lib/model-name";

type SubagentTabStatus = "running" | "done" | "failed";

/** 标签按钮与内容面板的稳定 DOM id（toolCallId 可能含特殊字符，统一 encode）。 */
export const subagentTabButtonId = (toolCallId: string): string => `subagent-tab-${encodeURIComponent(toolCallId)}`;
export const subagentTabPanelId = (toolCallId: string): string => `subagent-tab-panel-${encodeURIComponent(toolCallId)}`;

/**
 * 标签名：#序号 · 代理名 · 任务摘要（swarm 为 「#n Swarm ×N 项 · 首项摘要」）。
 * 序号是本会话内该次 spawn 调用的发生顺序——同名代理（两个 explore）靠序号 + 摘要区分，
 * swarm 同样带摘要，否则同项数的两次 swarm 标签只差序号、看不出各自在做什么。
 * 模型名只显示在标签页内容里（标签保持短，窄屏才放得下）。
 */
export function subagentTabText(tab: SubagentTab, t: (chinese: string, english: string) => string): string {
  const summary = tab.prompt ? snippet(tab.prompt, 12) : undefined;
  if (tab.swarmTotal !== undefined) {
    const swarm = t(`Swarm ${tab.swarmTotal} 项`, `Swarm ×${tab.swarmTotal}`);
    return `#${tab.seq} ${swarm}${summary ? ` · ${summary}` : ""}`;
  }
  const parts = [tab.agent, summary].filter(Boolean);
  return `#${tab.seq}${parts.length > 0 ? ` ${parts.join(" · ")}` : ""}`;
}

/** 标签状态指示：组内有运行中 → running；否则有失败 → failed；全完成 → done；无运行记录 → undefined */
function subagentTabStatus(runs: Record<string, LiveSubagentRun>, toolCallId: string): SubagentTabStatus | undefined {
  let seen = false;
  let running = false;
  let failed = false;
  for (const run of Object.values(runs)) {
    if (run.toolCallId !== toolCallId) continue;
    seen = true;
    if (run.status === "running") running = true;
    else if (run.status === "failed") failed = true;
  }
  if (!seen) return undefined;
  if (running) return "running";
  if (failed) return "failed";
  return "done";
}

/**
 * 主区标签条：「主对话」+ 终端 + 子代理标签。
 * 运行中且未选中的标签用琥珀色吸引注意；关闭标签只影响视图，不影响子代理运行。
 */
export function SubagentTabStrip({ tabs, runs, selected, terminal, todoItems, timelineTree, timelineDecimals, onOpenTimeline, onSelect, onClose, onSelectTerminal, onCloseTerminal }: {
  /** 当前会话的子代理标签（toolCallId 键控，按创建顺序） */
  tabs: SubagentTab[];
  /** 当前会话合并后的子代理运行（状态指示用） */
  runs: Record<string, LiveSubagentRun>;
  /** 选中标签的 toolCallId；undefined 表示「主对话」（或终端选中时的终端） */
  selected: string | undefined;
  /** 终端标签：存在则渲染在「主对话」之后；selected 表示当前选中终端 */
  terminal?: { selected: boolean };
  /** 任务清单（标签栏右端折叠 chip；时间线有任务树时由时间线 chip 取代，不渲染） */
  todoItems?: TodoItem[];
  /** 时间线入口（主区标签条右端的可展开 chip；有任务树时显示，替代旧输入框上方进度条） */
  timelineTree?: TimelineTree;
  timelineDecimals?: number;
  onOpenTimeline?(): void;
  onSelect(toolCallId?: string): void;
  onClose(toolCallId: string): void;
  onSelectTerminal?(): void;
  onCloseTerminal?(): void;
}): ReactElement {
  const { t } = useI18n();
  const todoDone = todoItems?.filter((item) => item.status === "done").length ?? 0;
  const stripRef = useRef<HTMLDivElement>(null);
  // 选中/新增标签时把它滚入视野（横向溢出的标签条不会把当前标签留在视野外）
  useEffect(() => {
    const selectedTab = stripRef.current?.querySelector('[aria-selected="true"]');
    selectedTab?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selected, tabs.length]);
  const onTabListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const tabButtons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    if (tabButtons.length === 0) return;
    const index = tabButtons.indexOf(document.activeElement as HTMLButtonElement);
    let nextIndex: number;
    if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabButtons.length - 1;
    else if (event.key === "ArrowRight" || event.key === "ArrowDown") nextIndex = index < 0 ? 0 : (index + 1) % tabButtons.length;
    else nextIndex = index < 0 ? tabButtons.length - 1 : (index - 1 + tabButtons.length) % tabButtons.length;
    event.preventDefault();
    const next = tabButtons[nextIndex];
    next?.focus();
    next?.click();
  };
  return (
    <div className="subagent-tabs-row">
      <div className="subagent-tabs" role="tablist" aria-label={t("主区标签", "Main tabs")} ref={stripRef} onKeyDown={onTabListKeyDown}>
        <button
          type="button"
          role="tab"
          id="main-tab"
          aria-controls="main-tab-panel"
          aria-selected={selected === undefined && terminal?.selected !== true}
          className="subagent-tab-main"
          onClick={() => onSelect(undefined)}
        >
          {t("主对话", "Main")}
        </button>
        {terminal && (
          <div className="subagent-tab">
            <button
              type="button"
              role="tab"
              id="terminal-tab"
              aria-controls="terminal-tab-panel"
              aria-selected={terminal.selected}
              className="subagent-tab-main"
              onClick={() => onSelectTerminal?.()}
            >
              <Icon name="terminal" size={12} />
              <span className="subagent-tab-label">{t("终端", "Terminal")}</span>
            </button>
            <button
              type="button"
              className="subagent-tab-close"
              aria-label={t("关闭标签 终端", "Close tab Terminal")}
              onClick={() => onCloseTerminal?.()}
            >
              <Icon name="x" size={11} />
            </button>
          </div>
        )}
        {tabs.map((tab) => {
          const status = subagentTabStatus(runs, tab.toolCallId);
          const isActive = selected === tab.toolCallId;
          const label = subagentTabText(tab, t);
          return (
            <div
              key={tab.toolCallId}
              className={`subagent-tab${status === "running" && !isActive ? " attention" : ""}`}
              {...(status ? { "data-status": status } : {})}
            >
              <button
                type="button"
                role="tab"
                id={subagentTabButtonId(tab.toolCallId)}
                aria-controls={isActive ? subagentTabPanelId(tab.toolCallId) : undefined}
                aria-selected={isActive}
                className="subagent-tab-main"
                title={tab.prompt || label}
                onClick={() => onSelect(tab.toolCallId)}
              >
                {status === "running" && <span className="subagent-run-pulse subagent-tab-spinner" aria-hidden />}
                {status && status !== "running" && <span className="subagent-tab-dot" data-status={status} aria-hidden />}
                <span className="subagent-tab-label">{label}</span>
              </button>
              <button
                type="button"
                className="subagent-tab-close"
                aria-label={t(`关闭标签 ${label}`, `Close tab ${label}`)}
                onClick={() => onClose(tab.toolCallId)}
              >
                <Icon name="x" size={11} />
              </button>
            </div>
          );
        })}
      </div>
      {/* 溢出兜底：标签多时横向滚动容易把某个标签（含当前标签）推出视野，这里给一个
          「全部」下拉列全（含状态），点击即跳转 —— 下拉必须放在横向滚动容器之外，否则被裁 */}
      {tabs.length > 0 && (
        <details className="subagent-tab-all">
            <summary aria-label={t(`全部子代理标签（${tabs.length}）`, `All subagent tabs (${tabs.length})`)}>
              <Icon name="chevron-down" size={12} />
            </summary>
            <ul>
              {tabs.map((tab) => {
                const status = subagentTabStatus(runs, tab.toolCallId);
                return (
                  <li key={tab.toolCallId} data-status={status ?? "unknown"}>
                    <button
                      type="button"
                      className="subagent-tab-all-item"
                      aria-current={selected === tab.toolCallId}
                      onClick={(event) => {
                        onSelect(tab.toolCallId);
                        event.currentTarget.closest("details")?.removeAttribute("open");
                      }}
                    >
                      {status === "running" ? <span className="subagent-run-pulse subagent-tab-spinner" aria-hidden />
                        : status ? <span className="subagent-tab-dot" data-status={status} aria-hidden /> : null}
                      <span className="subagent-tab-label">{subagentTabText(tab, t)}</span>
                    </button>
                    <button
                      type="button"
                      className="subagent-tab-close"
                      aria-label={t(`关闭标签 ${subagentTabText(tab, t)}`, `Close tab ${subagentTabText(tab, t)}`)}
                      onClick={() => onClose(tab.toolCallId)}
                    >
                      <Icon name="x" size={11} />
                    </button>
                  </li>
                );
              })}
          </ul>
        </details>
      )}
      {timelineTree && onOpenTimeline ? (
        <TimelineChip tree={timelineTree} {...(timelineDecimals !== undefined ? { decimals: timelineDecimals } : {})} onOpen={onOpenTimeline} />
      ) : todoItems && todoItems.length > 0 && (
        <details className="todo-chip">
          <summary>
            {t("任务清单", "Task list")} · {todoDone}/{todoItems.length}
          </summary>
          <ul>
            {todoItems.map((item, index) => (
              <li key={`${item.content}-${index}`} data-status={item.status}>
                <span>{item.status === "done" ? <Icon name="check" size={12} /> : item.status === "in_progress" ? <Icon name="circle-filled" size={10} /> : <Icon name="circle" size={12} />}</span>
                {item.status === "in_progress" && item.activeForm ? item.activeForm : item.content}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/**
 * 主区子代理标签内容：左侧/顶部按运行切换，当前运行以主对话同款消息流展示
 * 「任务 → 子代理正文/思考 → 工具调用 → 工具结果」。
 *
 * 转录由 server 边跑边写（每轮 provider 调用与每批工具结束后原子刷新），
 * 运行中由 SubagentThread 轮询；终态停止轮询并显示结论摘要与复制入口。
 */
export function SubagentTabView({ sessionId, toolCallId, runs }: {
  sessionId: string;
  /** 该标签对应的 spawn 调用 */
  toolCallId: string;
  /** 当前会话合并后的子代理运行（taskId → run），ChatView 下发 */
  runs: Record<string, LiveSubagentRun>;
}): ReactElement {
  const { t } = useI18n();
  const group = useMemo(() => groupSubagentRuns(runs).find((entry) => entry.toolCallId === toolCallId), [runs, toolCallId]);
  const [selectedTaskId, setSelectedTaskId] = useState<string>();
  // 默认跟随正在运行的成员；没有运行中的则看第一项。用户手动选中后保持其选择。
  const fallbackRun = group?.runs.find((run) => run.status === "running") ?? group?.runs[0];
  const activeRun = group?.runs.find((run) => run.taskId === selectedTaskId) ?? fallbackRun;

  if (!group || !activeRun) {
    return (
      <p className="muted-empty panel-empty subagent-tab-empty">
        {t("该标签对应的子代理运行已不在记录中。", "The subagent runs for this tab are no longer recorded.")}
      </p>
    );
  }

  const done = group.runs.filter((run) => run.status === "done").length;
  const failed = group.runs.filter((run) => run.status === "failed").length;
  const running = group.runs.filter((run) => run.status === "running").length;
  // 本组实际生效模型（去重）：一眼看清这批子代理跑在哪个模型上
  const models = [...new Set(group.runs.map((run) => run.model).filter((model): model is string => Boolean(model)))];
  return (
    <div className="subagent-tab-view">
      <header className="subagents-group-header">
        <span className="subagents-group-title">
          {group.swarm
            ? t(`Swarm ${group.total} 项`, `Swarm · ${group.total} items`)
            : t(`子代理 ${group.runs.length} 项`, `Subagents · ${group.runs.length} items`)}
        </span>
        {/* 计数之间补仅读屏可见的分隔符：flex 布局里相邻文本节点会被读屏/复制连读成「完成 0运行中 1」 */}
        <span className="subagents-group-counts">
          {[
            { kind: "ok", text: t(`完成 ${done}`, `${done} done`) },
            ...(failed > 0 ? [{ kind: "danger", text: t(`失败 ${failed}`, `${failed} failed`) }] : []),
            ...(running > 0 ? [{ kind: "running", text: t(`运行中 ${running}`, `${running} running`) }] : []),
          ].map((count, index) => (
            <Fragment key={count.kind}>
              {index > 0 && <span className="sr-only">{t("，", ", ")}</span>}
              <span className={`subagent-count ${count.kind}`}>{count.text}</span>
            </Fragment>
          ))}
        </span>
        {models.map((model) => (
          <span key={model} className="subagent-run-model" title={model}>{shortModelName(model)}</span>
        ))}
      </header>
      {group.runs.length > 1 && (
        <div className="subagent-run-tabs" role="tablist" aria-label={t("子代理运行", "Subagent runs")}>
          {group.runs.map((run, index) => {
            const selected = run.taskId === activeRun.taskId;
            const indexLabel = run.swarm ? `${run.swarm.index}/${run.swarm.total}` : `#${index + 1}`;
            return (
              <button
                key={run.taskId}
                type="button"
                role="tab"
                aria-selected={selected}
                className="subagent-run-tab"
                data-status={run.status}
                title={run.prompt}
                onClick={() => setSelectedTaskId(run.taskId)}
              >
                <span className="subagent-run-index mono">{indexLabel}</span>
                {run.agent && <span className="subagent-run-agent mono">{run.agent}</span>}
                <SubagentStatusChip status={run.status} />
              </button>
            );
          })}
        </div>
      )}
      <section className="subagent-thread-panel">
        <header className="subagent-thread-header">
          <span className="subagent-run-index mono">
            {activeRun.swarm ? `${activeRun.swarm.index}/${activeRun.swarm.total}` : `#${group.runs.indexOf(activeRun) + 1}`}
          </span>
          {activeRun.agent && <span className="subagent-run-agent mono">{activeRun.agent}</span>}
          {activeRun.role && <SubagentRoleBadge role={activeRun.role} />}
          {activeRun.model && <span className="subagent-run-model" title={activeRun.model}>{shortModelName(activeRun.model)}</span>}
          <SubagentStatusChip status={activeRun.status} />
          <SubagentRunStats run={activeRun} />
        </header>
        <SubagentThread key={activeRun.taskId} sessionId={sessionId} run={activeRun} />
      </section>
    </div>
  );
}
