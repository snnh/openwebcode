import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import type { TimelineReceipt, TimelineTaskStatus } from "../lib/contracts";
import { useI18n } from "../i18n";
import { useTimelineProgressDecimals } from "../hooks/use-timeline-decimals";
import { formatTimelinePercent } from "../lib/timeline";
import { useChatActions } from "./types";

const STATUS_LABEL: Record<TimelineTaskStatus, [string, string]> = {
  pending: ["待开始", "Pending"],
  active: ["进行中", "Active"],
  paused: ["已暂停", "Paused"],
  blocked: ["已阻塞", "Blocked"],
  done: ["已完成", "Done"],
  retired: ["已移除", "Retired"],
};

/** 对话内 Timeline 任务更新卡：工具结果回执驱动，刷新后仍能从消息历史还原。 */
export function TimelineUpdateCard({ receipt }: { receipt: TimelineReceipt }): ReactElement {
  const { t } = useI18n();
  const { onOpenTimeline } = useChatActions();
  const decimals = useTimelineProgressDecimals();
  const before = formatTimelinePercent(receipt.before, decimals);
  const after = formatTimelinePercent(receipt.after, decimals);
  return (
    <section className="timeline-update-card" aria-label={t("时间线任务进度", "Timeline task progress")}>
      <div className="timeline-update-head">
        <span className="timeline-update-icon" aria-hidden><Icon name="list" size={13} /></span>
        <b>{receipt.title}</b>
        <span className="timeline-update-delta">{before} → {after}</span>
        {onOpenTimeline && (
          <button type="button" className="copy-btn" onClick={onOpenTimeline} title={t("打开任务树", "Open task tree")}>
            {t("查看", "Open")}
          </button>
        )}
      </div>
      <div className="timeline-update-bar" aria-hidden>
        <i style={{ width: `${Math.min(100, Math.max(0, receipt.after * 100))}%` }} />
      </div>
      {receipt.tasks.length > 0 && (
        <ul className="timeline-update-tasks">
          {receipt.tasks.map((item) => (
            <li key={item.id} data-status={item.status}>
              <span className={`timeline-status-dot status-${item.status}`} aria-hidden />
              <span>{item.title}</span>
              <span className="timeline-update-task-status">{t(...STATUS_LABEL[item.status])}</span>
              {item.note && <span className="timeline-update-note" title={item.note}>{item.note}</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
