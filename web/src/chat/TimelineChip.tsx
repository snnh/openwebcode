import { useEffect, useRef, useState, type ReactElement } from "react";
import { Icon } from "../components/Icon";
import { useI18n } from "../i18n";
import type { TimelineTree } from "../lib/contracts";
import { formatTimelinePercent, measureTimelineTree, timelineOpenLeaves } from "../lib/timeline";

/**
 * 主区标签条右端的时间线入口（原 Todo chip 位）：一行显示「时间线 · 22.38%」+ 迷你分段进度条；
 * 展开下拉显示树标题、进度图例、当前/待办任务（最多 6 条）与「打开时间线面板」。
 * 替代输入框上方的 68px 进度条，不再与待回答卡抢垂直空间。
 */
export function TimelineChip({ tree, decimals = 2, onOpen }: {
  tree: TimelineTree;
  decimals?: number;
  onOpen(): void;
}): ReactElement {
  const { t } = useI18n();
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const summaryRef = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState(false);
  const progress = measureTimelineTree(tree.tasks);
  const leaves = timelineOpenLeaves(tree);
  const visibleLeaves = leaves.slice(0, 6);
  const remaining = leaves.length - visibleLeaves.length;
  const percent = formatTimelinePercent(progress.progress, decimals);

  const close = (): void => {
    if (detailsRef.current) detailsRef.current.open = false;
    setExpanded(false);
  };

  useEffect(() => {
    if (!expanded) return undefined;
    const onPointer = (event: PointerEvent): void => {
      if (!detailsRef.current?.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
      summaryRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [expanded]);

  const openPanel = (): void => {
    close();
    onOpen();
  };

  return (
    <details
      ref={detailsRef}
      className="todo-chip timeline-chip"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary
        ref={summaryRef}
        aria-label={t(`时间线：${tree.title}，完成 ${percent}`, `Timeline: ${tree.title}, ${percent} complete`)}
        title={t("查看任务树进度摘要", "View task tree progress summary")}
      >
        <Icon name="timeline" size={13} />
        <span className="timeline-chip-label">{t("时间线", "Timeline")} · {percent}</span>
        <span className="timeline-chip-bar" aria-hidden>
          <i className="timeline-seg-done" style={{ width: `${progress.parts.done * 100}%` }} />
          <i className="timeline-seg-active" style={{ width: `${progress.parts.active * 100}%` }} />
          <i className="timeline-seg-pending" style={{ width: `${progress.parts.pending * 100}%` }} />
          <i className="timeline-seg-paused" style={{ width: `${progress.parts.paused * 100}%` }} />
          <i className="timeline-seg-blocked" style={{ width: `${progress.parts.blocked * 100}%` }} />
        </span>
      </summary>
      <div className="timeline-chip-panel">
        <div className="timeline-chip-head">
          <b>{tree.title}</b>
          <span className="timeline-chip-percent">{percent}</span>
        </div>
        <div className="plan-timeline-legend timeline-chip-legend">
          <span><i className="timeline-seg-done" />{t("已完成", "Done")}</span>
          <span><i className="timeline-seg-active" />{t("进行中", "Active")}</span>
          <span><i className="timeline-seg-pending" />{t("待开始", "Pending")}</span>
          <span><i className="timeline-seg-paused" />{t("已暂停", "Paused")}</span>
          <span><i className="timeline-seg-blocked" />{t("已阻塞", "Blocked")}</span>
        </div>
        {visibleLeaves.length > 0 ? (
          <ol className="timeline-chip-tasks">
            {visibleLeaves.map((task) => (
              <li key={task.id} data-status={task.status}>
                <span className={`timeline-status-dot status-${task.status}`} aria-hidden />
                <span className="timeline-chip-task-title">{task.title}</span>
                {task.priority && <span className={`plan-timeline-task-priority priority-${task.priority.toLowerCase()}`}>{task.priority}</span>}
              </li>
            ))}
          </ol>
        ) : (
          <p className="muted timeline-chip-empty">
            {tree.tasks.length > 0 ? t("所有任务已完成", "All tasks are done") : t("任务树为空", "This tree is empty")}
          </p>
        )}
        {remaining > 0 && <p className="timeline-chip-more">{t(`还有 ${remaining} 项待办`, `${remaining} more open tasks`)}</p>}
        <button type="button" className="btn small primary timeline-chip-open" onClick={openPanel}>
          {t("打开时间线面板", "Open Timeline panel")}
        </button>
      </div>
    </details>
  );
}
