import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Icon } from "../components/Icon";
import { Markdown } from "../components/Markdown";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { api } from "../lib/api";
import type { TimelineAction, TimelineActionResponse, TimelineAnnotation, TimelinePriority, TimelineReport, TimelineTask, TimelineTaskStatus, TimelineTree, TimelineView } from "../lib/contracts";
import { formatDateTime, formatRelativeTime } from "../lib/format";
import { formatTimelinePercent, isUnknownTimelineTime, measureTimelineTree, timelineTaskDepth } from "../lib/timeline";
import { qk, useServerSettingsQuery, useTimelineStateQuery } from "../app/queries";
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

type Translate = (zh: string, en: string) => string;

function timelineErrorMessage(error: unknown, t: Translate): string {
  const message = error instanceof Error ? error.message.trim() : "";
  if (/^Timeline reports require a configured fast model$/i.test(message)) {
    return t("尚未配置快速模型，无法生成进度报告", "Configure a fast model before generating progress reports");
  }
  if (/^Timeline report model returned an empty summary$/i.test(message)) {
    return t("快速模型返回了空报告，请重试", "The fast model returned an empty report; try again");
  }
  if (/^Timeline extension is disabled$/i.test(message)) return t("时间线扩展已停用", "Timeline extension is disabled");
  if (/^Timeline import is disabled while a run is active$/i.test(message)) return t("运行结束后才能导入时间线", "Timeline cannot be imported while a run is active");
  return message || t("时间线操作失败", "Timeline action failed");
}

function timelineRelativeTime(value: string | undefined, locale: "zh-CN" | "en-US", t: Translate): string {
  return isUnknownTimelineTime(value) ? t("未知", "Unknown") : formatRelativeTime(value!, locale);
}

function timelineDateTime(value: string | undefined, locale: "zh-CN" | "en-US", t: Translate): string {
  return isUnknownTimelineTime(value) ? t("未知", "Unknown") : formatDateTime(value!, locale);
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
      <i className="timeline-seg-paused" style={{ width: `${progress.parts.paused * 100}%` }} />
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
            <time dateTime={annotation.createdAt} title={timelineDateTime(annotation.createdAt, locale, t)}>{timelineRelativeTime(annotation.createdAt, locale, t)}</time>
            {annotation.resolved ? (
              <>
                <span className="pill small">{t("已解决", "Resolved")}</span>
                <button type="button" className="copy-btn" disabled={busy} onClick={() => onResolve(annotation.id, false)}>{t("重新打开", "Reopen")}</button>
              </>
            ) : (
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
          aria-label={t("评论内容", "Comment")}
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
  const weightInvalid = !Number.isFinite(parsedWeight) || parsedWeight <= 0;
  const valid = Boolean(title.trim()) && !weightInvalid;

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

  const onKeyDown = (event: ReactKeyboardEvent<HTMLFormElement>): void => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  };

  return (
    <form className="plan-timeline-task-create" onSubmit={submit} onKeyDown={onKeyDown}>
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
        {tasks.filter((task) => task.status !== "retired").map((task) => {
          const depth = timelineTaskDepth(task, tasks);
          return (
            <option key={task.id} value={task.id}>{depth > 0 ? `${"↳ ".repeat(depth)}${task.title}` : task.title}</option>
          );
        })}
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
        aria-invalid={weightInvalid || undefined}
        aria-describedby={weightInvalid ? "timeline-create-weight-error" : undefined}
      />
      <button type="submit" className="btn small primary" disabled={busy || sending || !valid}>{t("添加", "Add")}</button>
      <button type="button" className="btn small" onClick={onCancel} disabled={sending}>{t("取消", "Cancel")}</button>
      {weightInvalid && <span id="timeline-create-weight-error" className="plan-timeline-form-error">{t("权重必须是大于 0 的数字", "Weight must be a number greater than 0")}</span>}
    </form>
  );
}

function TaskEditor({ task, leaf, busy, onSave, onRemove, onCancel }: {
  task: TimelineTask;
  leaf: boolean;
  busy: boolean;
  onSave(patch: TaskUpdate): Promise<boolean>;
  onRemove(): void;
  onCancel(): void;
}): ReactElement {
  const { t } = useI18n();
  const [title, setTitle] = useState(task.title);
  const [status, setStatus] = useState<TimelineTaskStatus>(task.status);
  const [priority, setPriority] = useState<TimelinePriority | "">(task.priority ?? "");
  const [weight, setWeight] = useState(String(task.weight));
  const parsedWeight = Number(weight);
  const weightInvalid = !Number.isFinite(parsedWeight) || parsedWeight <= 0;
  const valid = Boolean(title.trim()) && !weightInvalid;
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

  const onKeyDown = (event: ReactKeyboardEvent<HTMLFormElement>): void => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  };

  return (
    <form className="plan-timeline-task-editor" onSubmit={submit} onKeyDown={onKeyDown}>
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
        <input
          className="input plan-timeline-weight-input"
          type="number"
          min="0.1"
          step="0.1"
          value={weight}
          onChange={(event) => setWeight(event.target.value)}
          aria-label={t("权重", "Weight")}
          aria-invalid={weightInvalid || undefined}
          aria-describedby={weightInvalid ? `timeline-weight-error-${task.id}` : undefined}
        />
      </label>
      <button type="submit" className="btn small primary" disabled={busy || !valid || !dirty}>{t("保存", "Save")}</button>
      <button type="button" className="btn small danger-outline" disabled={busy} onClick={onRemove}>{t("移除", "Retire")}</button>
      {!leaf && <span className="plan-timeline-task-editor-hint">{t("状态由子任务推导", "Status follows children")}</span>}
      {weightInvalid && <span id={`timeline-weight-error-${task.id}`} className="plan-timeline-form-error">{t("权重必须是大于 0 的数字", "Weight must be a number greater than 0")}</span>}
    </form>
  );
}

function ReportEntry({ report, initiallyOpen = false, decimals = 2 }: { report: TimelineReport; initiallyOpen?: boolean; decimals?: number }): ReactElement {
  const { t, locale } = useI18n();
  const detailsRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (initiallyOpen && detailsRef.current) detailsRef.current.open = true;
  }, [initiallyOpen]);
  return (
    <details className="plan-timeline-report" ref={detailsRef}>
      <summary>
        <time dateTime={report.createdAt} title={timelineDateTime(report.createdAt, locale, t)}>{timelineRelativeTime(report.createdAt, locale, t)}</time>
        <span className="pill small">{report.trigger === "timer" ? t("自动", "Auto") : t("手动", "Manual")}</span>
        <span>{formatTimelinePercent(report.stats.progress, decimals)}</span>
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
export function TimelinePanel({ sessionId, running, decimals = 2 }: {
  sessionId?: string | undefined;
  running: boolean;
  decimals?: number;
}): ReactElement {
  const { t, locale } = useI18n();
  const confirm = useConfirmDialog();
  const queryClient = useQueryClient();
  const timeline = useTimelineStateQuery(sessionId);
  const serverSettings = useServerSettingsQuery();
  const [selectedTask, setSelectedTask] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [addingTask, setAddingTask] = useState(false);
  const [showRetired, setShowRetired] = useState(false);
  const [editingTree, setEditingTree] = useState(false);
  const [treeTitle, setTreeTitle] = useState("");
  const [treeDescription, setTreeDescription] = useState("");
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [highlightReportId, setHighlightReportId] = useState<string>();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const moreRef = useRef<HTMLDetailsElement>(null);
  const reportsRef = useRef<HTMLElement>(null);
  const newTreeBtnRef = useRef<HTMLButtonElement>(null);
  const addTaskBtnRef = useRef<HTMLButtonElement>(null);
  const editTreeBtnRef = useRef<HTMLButtonElement>(null);
  const fastModelField = useMemo(
    () => (Array.isArray(serverSettings.data?.groups) ? serverSettings.data.groups.flatMap((group) => group.fields).find((field) => field.key === "fastModel") : undefined),
    [serverSettings.data],
  );
  const fastModelConfigured = fastModelField
    ? fastModelField.hasValue && String(fastModelField.value ?? "").trim() !== ""
    : undefined;
  const reportBlocked = fastModelConfigured === false;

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
    setHighlightReportId(undefined);
  }, [activeTree?.id]);

  useEffect(() => {
    const details = moreRef.current;
    if (!details) return;
    const close = (): void => { details.open = false; };
    const onPointer = (event: PointerEvent): void => {
      if (details.open && event.target instanceof Node && !details.contains(event.target)) close();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || !details.open) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey, true);
    };
  }, []);

  const closeCreating = (): void => {
    setCreating(false);
    setTitle("");
    requestAnimationFrame(() => newTreeBtnRef.current?.focus());
  };

  const closeTreeEdit = (): void => {
    setEditingTree(false);
    requestAnimationFrame(() => editTreeBtnRef.current?.focus());
  };

  const cancelAddTask = (): void => {
    setAddingTask(false);
    requestAnimationFrame(() => addTaskBtnRef.current?.focus());
  };

  const formEscape = (event: ReactKeyboardEvent<HTMLFormElement>, cancel: () => void): void => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  };

  const send = async (body: TimelineAction): Promise<TimelineActionResponse | undefined> => {
    if (!sessionId) return undefined;
    setBusy(true);
    try {
      const response = await api.timelineAction(sessionId, body);
      queryClient.setQueryData(qk.timelineState(sessionId), response.view);
      return response;
    } catch (error) {
      ui.notify(timelineErrorMessage(error, t), "error");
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

  const generateReport = async (): Promise<void> => {
    if (!activeTree || !sessionId || reporting || reportBlocked) return;
    setReporting(true);
    try {
      const response = await api.timelineAction(sessionId, { action: "report", treeId: activeTree.id });
      queryClient.setQueryData(qk.timelineState(sessionId), response.view);
      if (response.report?.id) setHighlightReportId(response.report.id);
      ui.notify(t("进度报告已生成", "Progress report generated"));
      requestAnimationFrame(() => reportsRef.current?.scrollIntoView({ block: "nearest" }));
    } catch (error) {
      ui.notify(timelineErrorMessage(error, t), "error");
    } finally {
      setReporting(false);
    }
  };

  const startTreeEdit = (): void => {
    if (!activeTree) return;
    setTreeTitle(activeTree.title);
    setTreeDescription(activeTree.description);
    setEditingTree(true);
  };

  const cancelTreeEdit = (): void => closeTreeEdit();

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
      ui.notify(timelineErrorMessage(error, t), "error");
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
      ui.notify(timelineErrorMessage(error, t), "error");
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
      const currentTrees = timeline.data?.trees.length ?? 0;
      const currentTasks = (timeline.data?.trees ?? []).reduce((sum, tree) => sum + tree.tasks.length, 0);
      confirm.ask({
        title: t("覆盖导入时间线", "Overwrite Timeline"),
        body: t(
          `当前时间线将被替换：当前 ${currentTrees} 棵树、${currentTasks} 个任务 → 导入文件 ${summary.trees} 棵树、${summary.tasks} 个任务（包含评论与报告）。`,
          `Replace the current Timeline: currently ${currentTrees} tree(s), ${currentTasks} task(s) → ${summary.trees} tree(s), ${summary.tasks} task(s) from the file (including comments and reports).`,
        ),
        warning: t("当前会话的时间线数据将被替换，此操作不可撤销。", "The current Timeline data will be replaced. This cannot be undone."),
        confirmLabel: t("覆盖导入", "Overwrite import"),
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
                <span>{t("更新于", "Updated")} <time dateTime={item.updatedAt} title={timelineDateTime(item.updatedAt, locale, t)}>{timelineRelativeTime(item.updatedAt, locale, t)}</time></span>
              </div>
              {item.status !== "retired" && (
                <TaskEditor
                  key={`${item.id}:${item.updatedAt}`}
                  task={item}
                  leaf={leaf}
                  busy={busy}
                  onSave={(patch) => updateTask(item.id, patch)}
                  onRemove={() => removeTask(item)}
                  onCancel={() => {
                    setSelectedTask(undefined);
                    requestAnimationFrame(() => {
                      document.querySelector<HTMLElement>(`.plan-timeline-task-row[aria-controls="${detailId}"]`)?.focus();
                    });
                  }}
                />
              )}
              {item.description && <p>{item.description}</p>}
              {item.details && <p className="plan-timeline-details">{item.details}</p>}
              {item.note && <p className="plan-timeline-note">{item.note}</p>}
              {item.history.length > 0 && (() => {
                const shownHistory = item.history.slice(-8).reverse();
                return (
                  <details className="plan-timeline-history">
                    <summary>
                      {item.history.length > shownHistory.length
                        ? t(`更新历史（最近 ${shownHistory.length} / 共 ${item.history.length}）`, `History (latest ${shownHistory.length} of ${item.history.length})`)
                        : t(`更新历史（${item.history.length}）`, `History (${item.history.length})`)}
                    </summary>
                    <ul>
                      {shownHistory.map((revision, index) => (
                        <li key={`${revision.at}-${index}`}>
                          <time dateTime={revision.at} title={timelineDateTime(revision.at, locale, t)}>{timelineRelativeTime(revision.at, locale, t)}</time>
                          <span>{t(...STATUS_LABEL[revision.status])}</span>
                          <span>{formatTimelinePercent(revision.progress, decimals)}</span>
                          {revision.priority && <span className={`plan-timeline-task-priority priority-${revision.priority.toLowerCase()}`}>{revision.priority}</span>}
                          {revision.note && <span className="plan-timeline-history-note">{revision.note}</span>}
                        </li>
                      ))}
                    </ul>
                  </details>
                );
              })()}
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
      {timeline.data && timeline.data.trees.length > 0 && (
        <div className="panel-head plan-timeline-head">
          <h2 className="sr-only">{t("时间线", "Timeline")}</h2>
          <div className="plan-timeline-toolbar">
            <label className="plan-timeline-tree-select">
              <span className="sr-only">{t("任务树", "Task tree")}</span>
              <select
                className="input"
                value={activeTree?.id ?? ""}
                disabled={busy}
                onChange={(event) => { if (event.target.value) void action({ action: "select", treeId: event.target.value }); }}
              >
                {timeline.data.trees.map((tree) => <option key={tree.id} value={tree.id}>{tree.title}</option>)}
              </select>
            </label>
            {running && <span className="pill small accent">{t("运行中", "Running")}</span>}
            {activeTree?.lastTaskUpdate && (
              <span className="plan-timeline-updated" title={timelineDateTime(activeTree.lastTaskUpdate, locale, t)}>
                {t("更新于", "Updated")} {timelineRelativeTime(activeTree.lastTaskUpdate, locale, t)}
              </span>
            )}
            {retiredCount > 0 && (
              <button type="button" className="btn small ghost plan-timeline-retired-toggle" onClick={() => setShowRetired((value) => !value)}>
                <Icon name={showRetired ? "x" : "history"} size={12} /> {showRetired ? t("隐藏已移除", "Hide retired") : t(`显示已移除（${retiredCount}）`, `Show retired (${retiredCount})`)}
              </button>
            )}
          </div>
          <div className="plan-timeline-head-actions">
            <button ref={newTreeBtnRef} type="button" className="btn small ghost" onClick={() => { if (creating) closeCreating(); else setCreating(true); }} disabled={busy} aria-label={t("新建任务树", "New task tree")} title={t("新建任务树", "New task tree")}>
              <Icon name="plus" size={12} /> {t("新建", "New")}
            </button>
            {activeTree && (
              <button ref={addTaskBtnRef} type="button" className="btn small ghost" onClick={() => { if (addingTask) cancelAddTask(); else setAddingTask(true); }} disabled={busy} title={t("新建任务", "New task")}>
                <Icon name="plus" size={12} /> {t("任务", "Task")}
              </button>
            )}
            {activeTree && activeTree.tasks.some((task) => task.status !== "retired") && (
              <button
                type="button"
                className="btn small ghost"
                onClick={() => void generateReport()}
                disabled={busy || reporting || reportBlocked}
                title={reportBlocked
                  ? t("请先在「模型选择」中配置快速模型", "Configure a fast model in Model selection first")
                  : t("用快速模型生成进度报告", "Generate a progress report with the fast model")}
                aria-busy={reporting || undefined}
              >
                {reporting ? <span className="plan-timeline-spinner" aria-hidden /> : <Icon name="file" size={12} />} {reporting ? t("生成中…", "Generating…") : t("报告", "Report")}
              </button>
            )}
            {activeTree && (
              <details className="plan-timeline-more" ref={moreRef}>
                <summary className="btn small ghost plan-timeline-more-trigger" aria-label={t("更多时间线操作", "More timeline actions")} title={t("导出、导入或删除任务树", "Export, import, or delete the task tree")}>
                  <Icon name="more" size={14} />
                </summary>
                <div className="plan-timeline-more-menu">
                  <button type="button" className="plan-timeline-menu-item" onClick={() => { if (moreRef.current) moreRef.current.open = false; void exportTimeline(); }} disabled={busy || !timeline.data}>
                    <Icon name="download" size={13} /> {t("导出完整时间线", "Export Timeline JSON")}
                  </button>
                  <button type="button" className="plan-timeline-menu-item" onClick={() => { if (moreRef.current) moreRef.current.open = false; fileInputRef.current?.click(); }} disabled={busy || running || !timeline.data} title={running ? t("运行结束后才能导入", "Stop the run before importing") : t("导入时间线 JSON", "Import Timeline JSON")} aria-describedby={running ? "timeline-import-hint" : undefined}>
                    <Icon name="upload" size={13} /> {t("导入时间线", "Import Timeline JSON")}
                  </button>
                  {running && <span id="timeline-import-hint" className="plan-timeline-import-hint">{t("运行结束后才能导入", "Stop the run before importing")}</span>}
                  <span className="plan-timeline-menu-sep" aria-hidden />
                  <button type="button" className="plan-timeline-menu-item danger" onClick={() => { if (moreRef.current) moreRef.current.open = false; remove(); }} disabled={busy} aria-label={t("删除当前任务树", "Delete the current task tree")}>
                    <Icon name="trash" size={13} /> {t("删除任务树", "Delete task tree")}
                  </button>
                </div>
              </details>
            )}
          </div>
          <input ref={fileInputRef} className="sr-only" type="file" accept=".json,application/json" onChange={(event) => { void onImportFile(event); }} />
        </div>
      )}

      {creating && (
        <form className="plan-timeline-create" onSubmit={create} onKeyDown={(event) => formEscape(event, closeCreating)}>
          <input
            className="input"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={t("任务树标题，例如：修复缓存统计", "Tree title, e.g. Fix cache stats")}
            aria-label={t("任务树标题", "Task tree title")}
            autoFocus
          />
          <button type="submit" className="btn small primary" disabled={busy || !title.trim()}>{t("创建", "Create")}</button>
          <button type="button" className="btn small ghost" onClick={closeCreating} disabled={busy}>{t("取消", "Cancel")}</button>
        </form>
      )}

      {addingTask && activeTree && (
        <TaskCreateForm
          key={activeTree.id}
          tasks={tasks}
          busy={busy}
          onCreate={addTask}
          onCancel={cancelAddTask}
        />
      )}

      {timeline.isPending && (
        <div className="panel-state" role="status">
          <span className="panel-state-loading"><span className="panel-state-spinner" aria-hidden />{t("加载中…", "Loading…")}</span>
        </div>
      )}
      {timeline.isError && (
        <div className="panel-state" role="alert">
          <span className="panel-state-icon danger"><Icon name="alert" size={18} /></span>
          <p className="panel-state-title">{t("无法加载时间线", "Could not load Timeline")}</p>
          <div className="panel-state-actions">
            <button type="button" className="btn small" onClick={() => { void timeline.refetch(); }}>{t("重试", "Retry")}</button>
          </div>
        </div>
      )}

      {activeTree ? (
        <>
          <section className="plan-timeline-summary" aria-label={t("任务树进度", "Task tree progress")}>
            {editingTree ? (
              <form className="plan-timeline-tree-edit" onSubmit={saveTree} onKeyDown={(event) => formEscape(event, cancelTreeEdit)}>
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
                <button type="button" className="btn small" onClick={cancelTreeEdit} disabled={busy}>{t("取消", "Cancel")}</button>
              </form>
            ) : (
              <>
                <div className="plan-timeline-summary-title">
                  <b>{activeTree.title}</b>
                  <span>{formatTimelinePercent(progress?.progress ?? 0, decimals)}</span>
                  <button ref={editTreeBtnRef} type="button" className="copy-btn" onClick={startTreeEdit} disabled={busy} title={t("编辑任务树标题与描述", "Edit tree title and description")} aria-label={t("编辑任务树", "Edit task tree")}>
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
              <span><i className="timeline-seg-paused" />{t("已暂停", "Paused")}</span>
              <span><i className="timeline-seg-blocked" />{t("已阻塞", "Blocked")}</span>
            </div>
          </section>
          {tasks.length === 0 ? (
            <p className="muted-empty panel-empty">{t("任务树为空。让 Agent 继续时记录任务，或先发送一个多步任务。", "This tree is empty. Ask the agent to record tasks while working, or send a multi-step task first.")}</p>
          ) : (
            <ul className="plan-timeline-tree">{renderTasks(null)}</ul>
          )}
          <section className="plan-timeline-discussion" aria-label={t("任务树讨论", "Task tree discussion")}>
            <h3>{t("讨论", "Discussion")}{(() => {
              const unresolved = annotations.filter((annotation) => annotation.taskId === null && !annotation.resolved).length;
              return unresolved > 0 ? <span className="pill small accent">{unresolved}</span> : null;
            })()}</h3>
            <AnnotationThread
              annotations={annotations.filter((annotation) => annotation.taskId === null)}
              onSubmit={(body) => annotate(body)}
              onResolve={resolveAnnotation}
              busy={busy}
              emptyLabel={t("还没有整体讨论。", "No tree-level comments yet.")}
            />
          </section>
          <section className="plan-timeline-reports" aria-label={t("时间线报告", "Timeline reports")} ref={reportsRef}>
            <h3>{t("报告", "Reports")}{reports.length > 0 && <span className="pill small">{reports.length}</span>}</h3>
            {reportBlocked && (
              <div className="plan-timeline-report-blocked" role="note">
                <span>{t("尚未配置快速模型，无法生成进度报告。", "Configure a fast model to generate progress reports.")}</span>
                <button type="button" className="btn small" onClick={() => ui.openSettings("modelSelection")}>{t("配置快速模型", "Configure fast model")}</button>
              </div>
            )}
            {reports.length === 0 ? (
              <p className="muted">{t("还没有报告。点击「报告」生成，或配置快速模型后自动生成。", "No reports yet. Use Report to generate one, or configure a fast model for automatic reports.")}</p>
            ) : reports.map((report) => (
              <ReportEntry key={report.id} report={report} decimals={decimals} initiallyOpen={report.id === highlightReportId} />
            ))}
          </section>
        </>
      ) : timeline.data && !creating && (
        <div className="panel-state plan-timeline-empty">
          <span className="panel-state-icon"><Icon name="list" size={20} /></span>
          <h3 className="panel-state-title">{t("还没有任务树", "No task tree yet")}</h3>
          <p className="panel-state-desc">{t("开始一个多步骤任务，或手动创建一棵树来跟踪进度。", "Start a multi-step task, or create a tree manually to track progress.")}</p>
          <div className="panel-state-actions">
            <button type="button" className="btn primary" onClick={() => setCreating(true)}>{t("新建任务树", "New task tree")}</button>
          </div>
        </div>
      )}
      {confirm.dialogElement}
    </div>
  );
}
