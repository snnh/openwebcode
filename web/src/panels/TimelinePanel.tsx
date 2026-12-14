import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type ReactElement } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Icon } from "../components/Icon";
import { Markdown } from "../components/Markdown";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { api } from "../lib/api";
import type { TimelineAction, TimelineActionResponse, TimelineAnnotation, TimelinePriority, TimelineReport, TimelineTask, TimelineTaskStatus, TimelineTree, TimelineView } from "../lib/contracts";
import { formatDateTime, formatRelativeTime } from "../lib/format";
import { measureTimelineTree, timelineTaskDepth } from "../lib/timeline";
import { qk, useTimelineStateQuery } from "../app/queries";
import { ui } from "../app/ui-store";
import { useI18n } from "../i18n";

const PRIORITIES: TimelinePriority[] = ["P0", "P1", "P2", "P3"];
const EDITABLE_STATUSES: TimelineTaskStatus[] = ["pending", "active", "paused", "blocked", "done"];
const MAX_TIMELINE_IMPORT_BYTES = 16 * 1024 * 1024;

function downloadTimeline(view: TimelineView, sessionId: string): void {
  const blob = new Blob([`${JSON.stringify(view, null, 2)}\n`], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `timeline-${sessionId.slice(0, 8)}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function importSummary(value: unknown): { trees: number; tasks: number } | undefined {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  if (!record || record.version !== 1 || !Array.isArray(record.trees)) return undefined;
  let tasks = 0;
  for (const entry of record.trees) {
    const tree = entry && typeof entry === "object" && !Array.isArray(entry) ? entry as Record<string, unknown> : undefined;
    if (!tree || !Array.isArray(tree.tasks)) return undefined;
    tasks += tree.tasks.length;
  }
  return { trees: record.trees.length, tasks };
}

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

function AnnotationThread({ annotations, onSubmit, onResolve, busy, emptyLabel }: {
  annotations: TimelineAnnotation[];
  onSubmit(body: string): Promise<boolean>;
  onResolve(id: string, resolved: boolean): void;
  busy: boolean;
  emptyLabel: string;
}): ReactElement {
  const { t, locale } = useI18n();
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const value = body.trim();
    if (!value || sending) return;
    setSending(true);
    void onSubmit(value).then((ok) => {
      if (ok) setBody("");
    }).finally(() => setSending(false));
  };

  return (
    <div className="plan-timeline-annotations">
      {annotations.length === 0 ? <p className="muted">{emptyLabel}</p> : annotations.map((annotation) => (
        <article key={annotation.id} className={`plan-timeline-annotation${annotation.resolved ? " resolved" : ""}`}>
          <header>
            <b>{annotation.author === "agent" ? t("Agent", "Agent") : t("你", "You")}</b>
            <time dateTime={annotation.createdAt} title={formatDateTime(annotation.createdAt, locale)}>{formatRelativeTime(annotation.createdAt, locale)}</time>
            {annotation.resolved ? <span className="pill small">{t("已解决", "Resolved")}</span> : (
              <button type="button" className="copy-btn" disabled={busy} onClick={() => onResolve(annotation.id, true)}>{t("标记解决", "Resolve")}</button>
            )}
          </header>
          <p>{annotation.body}</p>
        </article>
      ))}
      <form className="plan-timeline-annotation-form" onSubmit={submit}>
        <textarea
          className="input"
          rows={2}
          maxLength={2000}
          value={body}
          onChange={(event) => setBody(event.target.value)}
          placeholder={t("留一条评论给 Agent…", "Leave a comment for the agent…")}
          disabled={busy || sending}
        />
        <button type="submit" className="btn small" disabled={busy || sending || !body.trim()}>{t("评论", "Comment")}</button>
      </form>
    </div>
  );
}

interface TaskUpdate {
  title?: string;
  status?: TimelineTaskStatus;
  priority?: TimelinePriority | null;
  weight?: number;
  note?: string;
}

function TaskCreateForm({ tasks, busy, onCreate, onCancel }: {
  tasks: TimelineTask[];
  busy: boolean;
  onCreate(input: { title: string; parent: string | null; priority: TimelinePriority | null; weight?: number }): Promise<boolean>;
  onCancel(): void;
}): ReactElement {
  const { t } = useI18n();
  const [title, setTitle] = useState("");
  const [parent, setParent] = useState("");
  const [priority, setPriority] = useState<TimelinePriority | "">("");
  const [weight, setWeight] = useState("1");
  const [sending, setSending] = useState(false);
  const parsedWeight = Number(weight);
  const valid = Boolean(title.trim()) && Number.isFinite(parsedWeight) && parsedWeight > 0;

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!valid || sending) return;
    setSending(true);
    void onCreate({
      title: title.trim(),
      parent: parent || null,
      priority: priority || null,
      ...(parsedWeight !== 1 ? { weight: parsedWeight } : {}),
    }).finally(() => setSending(false));
  };

  return (
    <form className="plan-timeline-task-create" onSubmit={submit}>
      <input
        className="input"
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        placeholder={t("任务标题", "Task title")}
        aria-label={t("新任务标题", "New task title")}
        maxLength={120}
        autoFocus
      />
      <select className="input" value={parent} onChange={(event) => setParent(event.target.value)} aria-label={t("父任务", "Parent task")}>
        <option value="">{t("根任务", "Root task")}</option>
        {tasks.filter((task) => task.status !== "retired").map((task) => (
          <option key={task.id} value={task.id}>{"  ".repeat(timelineTaskDepth(task, tasks))}{task.title}</option>
        ))}
      </select>
      <select className="input" value={priority} onChange={(event) => setPriority(event.target.value as TimelinePriority | "")} aria-label={t("优先级", "Priority")}>
        <option value="">{t("无优先级", "No priority")}</option>
        {PRIORITIES.map((value) => <option key={value} value={value}>{value}</option>)}
      </select>
      <input
        className="input plan-timeline-weight-input"
        type="number"
        min="0.1"
        step="0.1"
        value={weight}
        onChange={(event) => setWeight(event.target.value)}
        aria-label={t("权重", "Weight")}
      />
      <button type="submit" className="btn small primary" disabled={busy || sending || !valid}>{t("添加", "Add")}</button>
      <button type="button" className="btn small" onClick={onCancel} disabled={sending}>{t("取消", "Cancel")}</button>
    </form>
  );
}

function TaskEditor({ task, leaf, busy, onSave, onRemove }: {
  task: TimelineTask;
  leaf: boolean;
  busy: boolean;
  onSave(patch: TaskUpdate): Promise<boolean>;
  onRemove(): void;
}): ReactElement {
  const { t } = useI18n();
  const [title, setTitle] = useState(task.title);
  const [status, setStatus] = useState<TimelineTaskStatus>(task.status);
  const [priority, setPriority] = useState<TimelinePriority | "">(task.priority ?? "");
  const [weight, setWeight] = useState(String(task.weight));
  const parsedWeight = Number(weight);
  const valid = Boolean(title.trim()) && Number.isFinite(parsedWeight) && parsedWeight > 0;
  const statusChanged = status !== task.status;
  const weightChanged = parsedWeight !== task.weight;
  const priorityValue = priority || null;
  const dirty = title.trim() !== task.title || statusChanged || priorityValue !== task.priority || weightChanged;
  const statusLabel = t(...STATUS_LABEL[status]);

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!valid || !dirty || busy) return;
    const note = statusChanged
      ? t(`从时间线面板标记为「${statusLabel}」`, `Marked ${statusLabel} from the Timeline panel`)
      : weightChanged
        ? t("从时间线面板调整权重", "Weight adjusted from the Timeline panel")
        : undefined;
    void onSave({
      ...(title.trim() !== task.title ? { title: title.trim() } : {}),
      ...(statusChanged ? { status } : {}),
      ...(priorityValue !== task.priority ? { priority: priorityValue } : {}),
      ...(weightChanged ? { weight: parsedWeight } : {}),
      ...(note ? { note } : {}),
    });
  };

  return (
    <form className="plan-timeline-task-editor" onSubmit={submit}>
      <label className="plan-timeline-task-editor-title">
        <span>{t("标题", "Title")}</span>
        <input className="input" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={120} aria-label={t("任务标题", "Task title")} />
      </label>
      <label>
        <span>{t("状态", "Status")}</span>
        <select
          className="input"
          value={status}
          onChange={(event) => setStatus(event.target.value as TimelineTaskStatus)}
          disabled={!leaf}
          title={leaf ? undefined : t("组任务状态由子任务推导", "Group status derives from its children")}
          aria-label={t("状态", "Status")}
        >
          {EDITABLE_STATUSES.map((value) => <option key={value} value={value}>{t(...STATUS_LABEL[value])}</option>)}
        </select>
      </label>
      <label>
        <span>{t("优先级", "Priority")}</span>
        <select className="input" value={priority} onChange={(event) => setPriority(event.target.value as TimelinePriority | "")} aria-label={t("优先级", "Priority")}>
          <option value="">{t("无", "None")}</option>
          {PRIORITIES.map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
      </label>
      <label>
        <span>{t("权重", "Weight")}</span>
        <input className="input plan-timeline-weight-input" type="number" min="0.1" step="0.1" value={weight} onChange={(event) => setWeight(event.target.value)} aria-label={t("权重", "Weight")} />
      </label>
      <button type="submit" className="btn small primary" disabled={busy || !valid || !dirty}>{t("保存", "Save")}</button>
      <button type="button" className="btn small danger-outline" disabled={busy} onClick={onRemove}>{t("移除", "Retire")}</button>
      {!leaf && <span className="plan-timeline-task-editor-hint">{t("状态由子任务推导", "Status follows children")}</span>}
    </form>
  );
}

function ReportEntry({ report }: { report: TimelineReport }): ReactElement {
  const { t, locale } = useI18n();
  return (
    <details className="plan-timeline-report">
      <summary>
        <time dateTime={report.createdAt} title={formatDateTime(report.createdAt, locale)}>{formatRelativeTime(report.createdAt, locale)}</time>
        <span className="pill small">{report.trigger === "timer" ? t("自动", "Auto") : t("手动", "Manual")}</span>
        <span>{(report.stats.progress * 100).toFixed(0)}%</span>
        <span className="plan-timeline-report-title">{report.treeTitle}</span>
      </summary>
      <div className="plan-timeline-report-body">
        <Markdown>{report.summary}</Markdown>
        <span className="muted">{t("由快速模型根据任务树生成，仅供回顾。", "Generated by the fast model from the task tree; for review only.")}</span>
      </div>
    </details>
  );
}

/**
 * 底部面板「时间线」：任务树、加权进度、任务详情与历史。
 *
 * Agent 通过 timeline_* 工具写任务；面板提供建树/选树/删树、任务增改移除、
 * 树元数据、评论、报告以及完整时间线的导入导出。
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
  const [addingTask, setAddingTask] = useState(false);
  const [showRetired, setShowRetired] = useState(false);
  const [editingTree, setEditingTree] = useState(false);
  const [treeTitle, setTreeTitle] = useState("");
  const [treeDescription, setTreeDescription] = useState("");
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const activeTree = useMemo(
    () => timeline.data?.trees.find((tree) => tree.id === timeline.data?.activeTreeId),
    [timeline.data],
  );
  const progress = useMemo(() => activeTree ? measureTimelineTree(activeTree.tasks) : undefined, [activeTree]);
  const reports = useMemo(
    () => (timeline.data?.reports ?? []).filter((report) => !activeTree || report.treeId === activeTree.id).slice(-20).reverse(),
    [timeline.data?.reports, activeTree],
  );
  const annotations = useMemo(
    () => (timeline.data?.annotations ?? []).filter((annotation) => !activeTree || annotation.treeId === activeTree.id),
    [timeline.data?.annotations, activeTree],
  );

  useEffect(() => {
    setSelectedTask(undefined);
    setAddingTask(false);
    setShowRetired(false);
    setEditingTree(false);
  }, [activeTree?.id]);

  const send = async (body: TimelineAction): Promise<TimelineActionResponse | undefined> => {
    if (!sessionId) return undefined;
    setBusy(true);
    try {
      const response = await api.timelineAction(sessionId, body);
      queryClient.setQueryData(qk.timelineState(sessionId), response.view);
      return response;
    } catch (error) {
      ui.notify(error instanceof Error ? error.message : t("时间线操作失败", "Timeline action failed"), "error");
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  const action = async (body: TimelineAction): Promise<boolean> => (await send(body)) !== undefined;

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

  const generateReport = (): void => {
    if (!activeTree) return;
    void action({ action: "report", treeId: activeTree.id });
  };

  const startTreeEdit = (): void => {
    if (!activeTree) return;
    setTreeTitle(activeTree.title);
    setTreeDescription(activeTree.description);
    setEditingTree(true);
  };

  const saveTree = (event: FormEvent): void => {
    event.preventDefault();
    if (!activeTree) return;
    const value = treeTitle.trim();
    if (!value) return;
    void send({
      action: "updateTree",
      treeId: activeTree.id,
      title: value,
      description: treeDescription.trim(),
    }).then((response) => {
      if (response) setEditingTree(false);
    });
  };

  const exportTimeline = async (): Promise<void> => {
    if (!sessionId) return;
    setBusy(true);
    try {
      const view = await api.timelineExport(sessionId);
      downloadTimeline(view, sessionId);
      ui.notify(t("时间线已导出", "Timeline exported"));
    } catch (error) {
      ui.notify(error instanceof Error ? error.message : t("时间线导出失败", "Timeline export failed"), "error");
    } finally {
      setBusy(false);
    }
  };

  const importTimeline = async (value: unknown): Promise<void> => {
    if (!sessionId) return;
    setBusy(true);
    try {
      const response = await api.timelineImport(sessionId, value);
      queryClient.setQueryData(qk.timelineState(sessionId), response.view);
      setSelectedTask(undefined);
      setEditingTree(false);
      setAddingTask(false);
      setShowRetired(false);
      ui.notify(t("时间线已导入", "Timeline imported"));
    } catch (error) {
      ui.notify(error instanceof Error ? error.message : t("时间线导入失败", "Timeline import failed"), "error");
    } finally {
      setBusy(false);
    }
  };

  const onImportFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    if (file.size > MAX_TIMELINE_IMPORT_BYTES) {
      ui.notify(t("文件超过 16 MB 上限", "File exceeds the 16 MB limit"), "error");
      return;
    }
    try {
      const value = JSON.parse(await file.text()) as unknown;
      const summary = importSummary(value);
      if (!summary) {
        ui.notify(t("不是有效的 Timeline 导出文件", "Not a valid Timeline export"), "error");
        return;
      }
      confirm.ask({
        title: t("导入时间线", "Import Timeline"),
        body: t(
          `将用所选文件覆盖当前时间线：${summary.trees} 棵树、${summary.tasks} 个任务，包含评论与报告。`,
          `Replace the current Timeline with the selected file: ${summary.trees} tree(s), ${summary.tasks} task(s), including comments and reports.`,
        ),
        warning: t("当前会话的时间线数据会被替换。", "The current Timeline data will be replaced."),
        confirmLabel: t("导入", "Import"),
        onConfirm: () => { void importTimeline(value); },
      });
    } catch {
      ui.notify(t("无法解析 Timeline 文件", "Could not parse the Timeline file"), "error");
    }
  };

  const annotate = (body: string, taskId?: string): Promise<boolean> => {
    if (!activeTree) return Promise.resolve(false);
    return action({ action: "annotate", treeId: activeTree.id, ...(taskId ? { taskId } : {}), body });
  };

  const resolveAnnotation = (id: string, resolved: boolean): void => {
    if (!activeTree) return;
    void action({ action: "resolve", annotationId: id, resolved });
  };

  const addTask = async (input: { title: string; parent: string | null; priority: TimelinePriority | null; weight?: number }): Promise<boolean> => {
    if (!activeTree) return false;
    const response = await send({
      action: "addTask",
      treeId: activeTree.id,
      title: input.title,
      parent: input.parent,
      priority: input.priority,
      ...(input.weight !== undefined ? { weight: input.weight } : {}),
    });
    if (!response) return false;
    if (response.taskId) setSelectedTask(response.taskId);
    setAddingTask(false);
    return true;
  };

  const updateTask = (taskId: string, patch: TaskUpdate): Promise<boolean> => {
    if (!activeTree) return Promise.resolve(false);
    return action({
      action: "updateTask",
      treeId: activeTree.id,
      taskId,
      ...patch,
    });
  };

  const removeTask = (task: TimelineTask): void => {
    if (!activeTree) return;
    confirm.ask({
      title: t("移除任务", "Retire task"),
      body: t(`从当前视图移除「${task.title}」及其所有子任务？修订历史仍保留。`, `Hide “${task.title}” and all its children from the current view? Revision history is preserved.`),
      confirmLabel: t("移除", "Retire"),
      onConfirm: () => {
        void send({
          action: "retireTask",
          treeId: activeTree.id,
          taskId: task.id,
          note: t("从时间线面板移除", "Retired from the Timeline panel"),
        }).then((response) => {
          if (response) setSelectedTask(undefined);
        });
      },
    });
  };

  if (!sessionId) {
    return <div className="inspector-body"><p className="muted-empty panel-empty">{t("选择会话以查看时间线。", "Select a session to view Timeline.")}</p></div>;
  }

  const tasks = activeTree?.tasks ?? [];
  const retiredCount = tasks.filter((item) => item.status === "retired").length;
  const visibleTasks = showRetired ? tasks : tasks.filter((item) => item.status !== "retired");
  const activeParents = new Set(tasks.filter((item) => item.parent !== null && item.status !== "retired").map((item) => item.parent!));
  const byParent = new Map<string | null, TimelineTask[]>();
  for (const item of visibleTasks) {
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
      const leaf = !activeParents.has(item.id);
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
            {item.priority && <span className={`plan-timeline-task-priority priority-${item.priority.toLowerCase()}`}>{item.priority}</span>}
            {leaf && item.done[1] > 1 && <span className="plan-timeline-task-count">{item.done[0]}/{item.done[1]}</span>}
            {item.note && <span className="plan-timeline-task-note" title={item.note}>{item.note}</span>}
            <Icon name={selected ? "chevron-down" : "chevron-right"} size={11} />
          </button>
          {selected && (
            <div className="plan-timeline-task-detail" id={detailId}>
              <div className="plan-timeline-task-meta">
                <span className={`pill small${item.status === "active" ? " accent" : item.status === "blocked" ? " danger" : ""}`}>{t(...STATUS_LABEL[item.status])}</span>
                {item.priority && <span className={`plan-timeline-task-priority priority-${item.priority.toLowerCase()}`}>{item.priority}</span>}
                <span>{t("权重", "Weight")} {item.weight}</span>
                <span>{t("更新于", "Updated")} <time dateTime={item.updatedAt} title={formatDateTime(item.updatedAt, locale)}>{formatRelativeTime(item.updatedAt, locale)}</time></span>
              </div>
              {item.status !== "retired" && (
                <TaskEditor
                  key={`${item.id}:${item.updatedAt}`}
                  task={item}
                  leaf={leaf}
                  busy={busy}
                  onSave={(patch) => updateTask(item.id, patch)}
                  onRemove={() => removeTask(item)}
                />
              )}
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
                        {revision.priority && <span className={`plan-timeline-task-priority priority-${revision.priority.toLowerCase()}`}>{revision.priority}</span>}
                        {revision.note && <span className="plan-timeline-history-note">{revision.note}</span>}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              <div className="plan-timeline-thread">
                <b className="plan-timeline-thread-title">{t("任务讨论", "Task discussion")}</b>
                <AnnotationThread
                  annotations={annotations.filter((annotation) => annotation.taskId === item.id)}
                  onSubmit={(body) => annotate(body, item.id)}
                  onResolve={resolveAnnotation}
                  busy={busy}
                  emptyLabel={t("暂无评论。", "No comments yet.")}
                />
              </div>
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
            <button type="button" className="btn small" onClick={() => setAddingTask((value) => !value)} disabled={busy}>
              <Icon name="plus" size={12} /> {t("任务", "Task")}
            </button>
          )}
          {activeTree && activeTree.tasks.some((task) => task.status !== "retired") && (
            <button type="button" className="btn small" onClick={generateReport} disabled={busy} title={t("用快速模型生成进度报告", "Generate a progress report with the fast model")}>
              <Icon name="file" size={12} /> {t("报告", "Report")}
            </button>
          )}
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

      <div className="plan-timeline-data-actions">
        <button type="button" className="btn small" onClick={() => { void exportTimeline(); }} disabled={busy || !timeline.data} title={t("导出完整时间线 JSON", "Export full Timeline JSON")}>
          <Icon name="download" size={12} /> {t("导出", "Export")}
        </button>
        <button type="button" className="btn small" onClick={() => fileInputRef.current?.click()} disabled={busy || running || !timeline.data} title={running ? t("运行结束后才能导入", "Stop the run before importing") : t("导入时间线 JSON", "Import Timeline JSON")}>
          <Icon name="upload" size={12} /> {t("导入", "Import")}
        </button>
        <input ref={fileInputRef} className="sr-only" type="file" accept=".json,application/json" onChange={(event) => { void onImportFile(event); }} />
      </div>

      {retiredCount > 0 && (
        <button type="button" className="btn small plan-timeline-retired-toggle" onClick={() => setShowRetired((value) => !value)}>
          <Icon name={showRetired ? "x" : "history"} size={12} /> {showRetired ? t("隐藏已移除", "Hide retired") : t(`显示已移除（${retiredCount}）`, `Show retired (${retiredCount})`)}
        </button>
      )}

      {addingTask && activeTree && (
        <TaskCreateForm
          key={activeTree.id}
          tasks={tasks}
          busy={busy}
          onCreate={addTask}
          onCancel={() => setAddingTask(false)}
        />
      )}

      {timeline.isPending && <p className="muted-empty panel-empty">{t("加载中…", "Loading…")}</p>}
      {timeline.isError && <p className="panel-error">{t("无法加载时间线。", "Could not load Timeline.")}</p>}

      {activeTree ? (
        <>
          <section className="plan-timeline-summary" aria-label={t("任务树进度", "Task tree progress")}>
            {editingTree ? (
              <form className="plan-timeline-tree-edit" onSubmit={saveTree}>
                <input
                  className="input"
                  value={treeTitle}
                  onChange={(event) => setTreeTitle(event.target.value)}
                  maxLength={120}
                  aria-label={t("任务树标题", "Task tree title")}
                  placeholder={t("任务树标题", "Task tree title")}
                  autoFocus
                />
                <input
                  className="input"
                  value={treeDescription}
                  onChange={(event) => setTreeDescription(event.target.value)}
                  maxLength={320}
                  aria-label={t("任务树描述", "Task tree description")}
                  placeholder={t("任务树描述（可选）", "Task tree description (optional)")}
                />
                <button type="submit" className="btn small primary" disabled={busy || !treeTitle.trim()}>{t("保存", "Save")}</button>
                <button type="button" className="btn small" onClick={() => setEditingTree(false)} disabled={busy}>{t("取消", "Cancel")}</button>
              </form>
            ) : (
              <>
                <div className="plan-timeline-summary-title">
                  <b>{activeTree.title}</b>
                  <span>{((progress?.progress ?? 0) * 100).toFixed(2)}%</span>
                  <button type="button" className="copy-btn" onClick={startTreeEdit} disabled={busy} title={t("编辑任务树标题与描述", "Edit tree title and description")} aria-label={t("编辑任务树", "Edit task tree")}>
                    <Icon name="edit" size={12} />
                  </button>
                </div>
                {activeTree.description && <p>{activeTree.description}</p>}
              </>
            )}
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
          <section className="plan-timeline-discussion" aria-label={t("任务树讨论", "Task tree discussion")}>
            <h3>{t("讨论", "Discussion")}{annotations.some((annotation) => !annotation.resolved) && <span className="pill small accent">{annotations.filter((annotation) => !annotation.resolved).length}</span>}</h3>
            <AnnotationThread
              annotations={annotations.filter((annotation) => annotation.taskId === null)}
              onSubmit={(body) => annotate(body)}
              onResolve={resolveAnnotation}
              busy={busy}
              emptyLabel={t("还没有整体讨论。", "No tree-level comments yet.")}
            />
          </section>
          <section className="plan-timeline-reports" aria-label={t("时间线报告", "Timeline reports")}>
            <h3>{t("报告", "Reports")}{reports.length > 0 && <span className="pill small">{reports.length}</span>}</h3>
            {reports.length === 0 ? (
              <p className="muted">{t("还没有报告。点击「报告」生成，或配置快速模型后自动生成。", "No reports yet. Use Report to generate one, or configure a fast model for automatic reports.")}</p>
            ) : reports.map((report) => (
              <ReportEntry key={report.id} report={report} />
            ))}
          </section>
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
