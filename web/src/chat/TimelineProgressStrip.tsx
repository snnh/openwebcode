import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { useI18n } from "../i18n";
import type { TimelineTree } from "../lib/contracts";
import { measureTimelineTree, timelineOpenLeaves } from "../lib/timeline";

/** 输入框上方的轻量进度条：点击打开底部「时间线」面板。 */
export function TimelineProgressStrip({ tree, decimals = 2, onOpen }: {
  tree: TimelineTree;
  decimals?: number;
  onOpen(): void;
}): ReactElement {
  const { t } = useI18n();
  const progress = measureTimelineTree(tree.tasks);
  const current = timelineOpenLeaves(tree)[0];
  const percent = (progress.progress * 100).toFixed(Math.max(0, Math.min(3, decimals)));
  return (
    <button
      type="button"
      className="timeline-strip"
      onClick={onOpen}
      aria-label={t(`打开时间线：${tree.title}，完成 ${percent}%`, `Open Timeline: ${tree.title}, ${percent}% complete`)}
      title={t("打开任务树与进度", "Open task tree and progress")}
    >
      <span className="timeline-strip-head">
        <Icon name="list" size={12} />
        <b>{tree.title}</b>
        <span className="timeline-strip-percent">{percent}%</span>
        <Icon name="chevron-up" size={12} />
      </span>
      <span className="timeline-strip-bar" aria-hidden>
        <i className="timeline-seg-done" style={{ width: `${progress.parts.done * 100}%` }} />
        <i className="timeline-seg-active" style={{ width: `${progress.parts.active * 100}%` }} />
        <i className="timeline-seg-pending" style={{ width: `${progress.parts.pending * 100}%` }} />
        <i className="timeline-seg-blocked" style={{ width: `${progress.parts.blocked * 100}%` }} />
      </span>
      {current && (
        <span className="timeline-strip-current">
          <span className={`timeline-status-dot status-${current.status}`} aria-hidden />
          {current.title}
        </span>
      )}
    </button>
  );
}
