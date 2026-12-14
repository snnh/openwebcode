import { useEffect, useMemo, useState, type FormEvent, type ReactElement } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Icon } from "../components/Icon";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { api } from "../lib/api";
import type { TimelineAction, TimelineTask, TimelineTaskStatus, TimelineTree } from "../lib/contracts";
import { formatDateTime, formatRelativeTime } from "../lib/format";
import { measureTimelineTree, timelineTaskDepth } from "../lib/timeline";
import { qk, useTimelineStateQuery } from "../app/queries";
import { ui } from "../app/ui-store";
import { useI18n } from "../i18n";

const STATUS_LABEL: Record<TimelineTaskStatus, [string, string]> = {
  pending: ["待开始", "Pending"],
  active: ["进行中", "Active"],
  paused: ["已暂停", "Paused"],
  blocked: ["已阻塞", "Blocked"],
  done: ["已完成", "Done"],
  retired: ["已移除", "Retired"],
};

function statusIcon(status: TimelineTaskStatus): ReactElement {
  if (status === "done") return <Icon name="check" size={12} />;
  if (status === "active") return <span className="timeline-status-dot status-active" aria-hidden />;
  if (status === "blocked") return <Icon name="alert" size={12} />;
  if (status === "paused") return <Icon name="clock" size={12} />;
  if (status === "retired") return <Icon name="x" size={12} />;
  return <Icon name="circle" size={12} />;
}

function ProgressBar({ tree }: { tree: TimelineTree }): ReactElement {
  const progress = measureTimelineTree(tree.tasks);
  return (
    <span className="plan-timeline-bar" aria-hidden>
      <i className="timeline-seg-done" style={{ width: `${progress.parts.done * 100}%` }} />
      <i className="timeline-seg-active" style={{ width: `${progress.parts.active * 100}%` }} />
      <i className="timeline-seg-pending" style={{ width: `${progress.parts.pending * 100}%` }} />
      <i className="timeline-seg-blocked" style={{ width: `${progress.parts.blocked * 100}%` }} />
    </span>
  );
}

/**
 * 底部面板「时间线」：任务树、加权进度、任务详情与历史。
 *
 * Agent 通过 timeline_* 工具写任务；面板只提供建树、选树、删树与查看。
 * 用户的优先级/讨论动作在后续阶段接入。
 */
export function TimelinePanel({ sessionId, running }: {
  sessionId?: string | undefined;
  running: boolean;
}): ReactElement {
  const { t, locale } = useI18n();
  const confirm = useConfirmDialog();
  const queryClient = useQueryClient();
  const timeline = useTimelineStateQuery(sessionId);
  const [selectedTask, setSelectedTask] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);

  const activeTree = useMemo(
    () => timeline.data?.trees.find((tree) => tree.id === timeline.data?.activeTreeId),
    [timeline.data],
  );
  const progress = useMemo(() => activeTree ? measureTimelineTree(activeTree.tasks) : undefined, [activeTree]);

  useEffect(() => { setSelectedTask(undefined); }, [activeTree?.id]);

  const action = async (body: TimelineAction): Promise<boolean> => {
    if (!sessionId) return false;
    setBusy(true);
    try {
      const response = await api.timelineAction(sessionId, body);
      queryClient.setQueryData(qk.timelineState(sessionId), response.view);
      return true;
    } catch (error) {
      ui.notify(error instanceof Error ? error.message : t("时间线操作失败", "Timeline action failed"), "error");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const create = (event: FormEvent): void => {
    event.preventDefault();
    const value = title.trim();
    if (!value) return;
    void action({ action: "create", title: value }).then((ok) => {
      if (!ok) return;
      setTitle("");
      setCreating(false);
    });
  };

  const remove = (): void => {
    if (!activeTree) return;
    confirm.ask({
      title: t("删除任务树", "Delete task tree"),
      body: t(`删除「${activeTree.title}」及其全部任务与历史？此操作不可撤销。`, `Delete “${activeTree.title}” with all tasks and history? This cannot be undone.`),
      confirmLabel: t("删除", "Delete"),
      onConfirm: () => { void action({ action: "remove", treeId: activeTree.id }); },
    });
  };

  if (!sessionId) {
    return <div className="inspector-body"><p className="muted-empty panel-empty">{t("选择会话以查看时间线。", "Select a session to view Timeline.")}</p></div>;
  }

  const tasks = activeTree?.tasks ?? [];
  const byParent = new Map<string | null, TimelineTask[]>();
  for (const item of tasks) {
    const siblings = byParent.get(item.parent);
    if (siblings) siblings.push(item);
    else byParent.set(item.parent, [item]);
  }

  const renderTasks = (parent: string | null): ReactElement[] => {
    const rows = byParent.get(parent) ?? [];
    return rows.flatMap((item) => {
      const depth = timelineTaskDepth(item, tasks);
      const selected = selectedTask === item.id;
      const children = renderTasks(item.id);
      const leaf = !byParent.has(item.id);
      const detailId = `timeline-task-${item.id}`;
      return [
        <li key={item.id} className={`plan-timeline-task${selected ? " selected" : ""}${item.status === "retired" ? " retired" : ""}`}>
          <button
            type="button"
            className="plan-timeline-task-row"
            style={{ paddingLeft: `${8 + depth * 16}px` }}
            aria-expanded={selected}
            aria-controls={detailId}
            onClick={() => setSelectedTask(selected ? undefined : item.id)}
          >
            <span className={`plan-timeline-task-status status-${item.status}`} title={t(...STATUS_LABEL[item.status])} aria-label={t(...STATUS_LABEL[item.status])}>
              {statusIcon(item.status)}
            </span>
            <span className="plan-timeline-task-title">{item.title}</span>
            {leaf && item.done[1] > 1 && <span className="plan-timeline-task-count">{item.done[0]}/{item.done[1]}</span>}
            {item.note && <span className="plan-timeline-task-note" title={item.note}>{item.note}</span>}
            <Icon name={selected ? "chevron-down" : "chevron-right"} size={11} />
          </button>
          {selected && (
            <div className="plan-timeline-task-detail" id={detailId}>
              <div className="plan-timeline-task-meta">
                <span className={`pill small${item.status === "active" ? " accent" : item.status === "blocked" ? " danger" : ""}`}>{t(...STATUS_LABEL[item.status])}</span>
                <span>{t("权重", "Weight")} {item.weight}</span>
                <span>{t("更新于", "Updated")} <time dateTime={item.updatedAt} title={formatDateTime(item.updatedAt, locale)}>{formatRelativeTime(item.updatedAt, locale)}</time></span>
              </div>
              {item.description && <p>{item.description}</p>}
              {item.details && <p className="plan-timeline-details">{item.details}</p>}
              {item.note && <p className="plan-timeline-note">{item.note}</p>}
              {item.history.length > 0 && (
                <details className="plan-timeline-history">
                  <summary>{t(`更新历史（${item.history.length}）`, `History (${item.history.length})`)}</summary>
                  <ul>
                    {item.history.slice(-8).reverse().map((revision, index) => (
                      <li key={`${revision.at}-${index}`}>
                        <time dateTime={revision.at} title={formatDateTime(revision.at, locale)}>{formatRelativeTime(revision.at, locale)}</time>
                        <span>{t(...STATUS_LABEL[revision.status])}</span>
                        <span>{(revision.progress * 100).toFixed(0)}%</span>
                        {revision.note && <span className="plan-timeline-history-note">{revision.note}</span>}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
        </li>,
        ...children,
      ];
    });
  };

  return (
    <div className="inspector-body plan-timeline-panel">
      <div className="panel-head">
        <h2>{t("时间线", "Timeline")}{running && <span className="pill small accent">{t("运行中", "Running")}</span>}</h2>
        <div className="plan-timeline-head-actions">
          <button type="button" className="btn small" onClick={() => setCreating((value) => !value)} disabled={busy}>
            <Icon name="plus" size={12} /> {t("新建", "New")}
          </button>
          {activeTree && (
            <button type="button" className="btn small danger-outline" onClick={remove} disabled={busy} title={t("删除当前任务树", "Delete the current task tree")}>
              <Icon name="trash" size={12} />
            </button>
          )}
        </div>
      </div>

      {creating && (
        <form className="plan-timeline-create" onSubmit={create}>
          <input
            className="input"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={t("任务树标题，例如：修复缓存统计", "Tree title, e.g. Fix cache stats")}
            aria-label={t("任务树标题", "Task tree title")}
            autoFocus
          />
          <button type="submit" className="btn small primary" disabled={busy || !title.trim()}>{t("创建", "Create")}</button>
          <button type="button" className="btn small" onClick={() => { setCreating(false); setTitle(""); }} disabled={busy}>{t("取消", "Cancel")}</button>
        </form>
      )}

      {timeline.data && timeline.data.trees.length > 0 && (
        <div className="plan-timeline-toolbar">
          <label>
            <span>{t("任务树", "Task tree")}</span>
            <select
              className="input"
              value={activeTree?.id ?? ""}
              disabled={busy}
              onChange={(event) => { if (event.target.value) void action({ action: "select", treeId: event.target.value }); }}
            >
              {timeline.data.trees.map((tree) => <option key={tree.id} value={tree.id}>{tree.title}</option>)}
            </select>
          </label>
          {activeTree?.lastTaskUpdate && (
            <span className="plan-timeline-updated" title={formatDateTime(activeTree.lastTaskUpdate, locale)}>
              {t("更新于", "Updated")} {formatRelativeTime(activeTree.lastTaskUpdate, locale)}
            </span>
          )}
        </div>
      )}

      {timeline.isPending && <p className="muted-empty panel-empty">{t("加载中…", "Loading…")}</p>}
      {timeline.isError && <p className="panel-error">{t("无法加载时间线。", "Could not load Timeline.")}</p>}

      {activeTree ? (
        <>
          <section className="plan-timeline-summary" aria-label={t("任务树进度", "Task tree progress")}>
            <div className="plan-timeline-summary-title">
              <b>{activeTree.title}</b>
              <span>{((progress?.progress ?? 0) * 100).toFixed(2)}%</span>
            </div>
            {activeTree.description && <p>{activeTree.description}</p>}
            <ProgressBar tree={activeTree} />
            <div className="plan-timeline-legend">
              <span><i className="timeline-seg-done" />{t("已完成", "Done")}</span>
              <span><i className="timeline-seg-active" />{t("进行中", "Active")}</span>
              <span><i className="timeline-seg-pending" />{t("待开始", "Pending")}</span>
              <span><i className="timeline-seg-blocked" />{t("已阻塞", "Blocked")}</span>
            </div>
          </section>
          {tasks.length === 0 ? (
            <p className="muted-empty panel-empty">{t("任务树为空。让 Agent 继续时记录任务，或先发送一个多步任务。", "This tree is empty. Ask the agent to record tasks while working, or send a multi-step task first.")}</p>
          ) : (
            <ul className="plan-timeline-tree">{renderTasks(null)}</ul>
          )}
        </>
      ) : timeline.data && (
        <div className="plan-timeline-empty">
          <Icon name="list" size={20} />
          <p>{t("还没有任务树。开始一个多步骤任务，或手动创建一棵树。", "No task tree yet. Start a multi-step task, or create a tree manually.")}</p>
          <button type="button" className="btn small primary" onClick={() => setCreating(true)}>{t("新建任务树", "New task tree")}</button>
        </div>
      )}
      {confirm.dialogElement}
    </div>
  );
}
