/**
 * 完整会话轨（侧栏 sessions 视图）：搜索过滤、手工标签组、归档分区、多选批量、
 * 置顶排序、运行点、待回答角标、选中态、内联重命名、置顶/删除/导出/导入、
 * 主题切换、设置入口、新建会话。
 *
 * 组织规则（分组/归档/排序）在 workbench/session-groups.ts（纯函数），这里只做交互与渲染；
 * 分组与归档状态存服务端会话 meta（PATCH /api/sessions/:id），跨浏览器一致。
 */
import { memo, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Session } from "../lib/contracts";
import { api } from "../lib/api";
import { isBusyState } from "../lib/agent-state";
import { qk } from "../app/queries";
import { ui } from "../app/ui-store";
import { useStore } from "../app/store";
import { sessionStore } from "../app/session-store";
import {
  filterSessions, groupNames, groupSessions, readCollapsedGroups,
  SESSION_GROUPS_COLLAPSED_KEY, splitArchived, splitPinned,
} from "./session-groups";
import type { AttentionCounts } from "../app/session-store";
import { useSessionDefaults } from "../app/prefs-store";
import { useTheme } from "../theme";
import { Icon } from "../components/Icon";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { useI18n } from "../i18n";
import { formatRelativeTime } from "../lib/format";
import { shortModelName } from "../lib/model-name";

interface SessionsViewProps {
  /** undefined 表示仍在加载 */
  sessions?: Session[] | undefined;
  currentId?: string | undefined;
  /** 测试/嵌入可显式注入；生产缺省订阅 session-store，避免工作台外壳随运行态重渲。 */
  agentStates?: Record<string, string>;
  /** 按会话键控的待回答计数（session-store.attention）：别的会话在等你回答时也给提示 */
  attention?: Record<string, AttentionCounts>;
  onSelect(id: string): void;
}

/** 待回答角标文案：权限与提问分别计数（如「等你回答 2」「待批准 1」），hover 给完整说明 */
function attentionLabel(counts: AttentionCounts, t: (chinese: string, english: string) => string): string {
  const parts: string[] = [];
  if (counts.permissions > 0) parts.push(t(`待批准 ${counts.permissions}`, `${counts.permissions} to approve`));
  if (counts.interactions > 0) parts.push(t(`待回答 ${counts.interactions}`, `${counts.interactions} to answer`));
  return parts.join(" · ");
}

/** 批量操作（多选模式下生效） */
type BulkAction = "delete" | "archive" | "unarchive" | "pin" | "unpin";

/**
 * 单个会话的运行/待回答状态：独立订阅，避免任一 agent.state 重渲整张会话列表。
 * 用一条原始值快照合并 attention + agentState，避免每行两个 useStore 订阅；
 * 原始值比较稳定，store 其它字段变化不会触发该行重渲。
 */
function useLiveSessionStatus(sessionId: string): { counts?: AttentionCounts; state?: string } {
  const snapshot = useStore(sessionStore, (store) => {
    const counts = store.attention[sessionId];
    return `${counts?.permissions ?? 0}\u0000${counts?.interactions ?? 0}\u0000${store.agentStates[sessionId] ?? ""}`;
  });
  const [permissions, interactions, state] = snapshot.split("\u0000");
  const counts = permissions !== "0" || interactions !== "0"
    ? { permissions: Number(permissions), interactions: Number(interactions) }
    : undefined;
  return { counts, state: state || undefined };
}

const SessionStatus = memo(function SessionStatus({ sessionId, counts, state }: {
  sessionId: string;
  counts?: AttentionCounts;
  state?: string;
}): ReactElement {
  const { t } = useI18n();
  const live = useLiveSessionStatus(sessionId);
  const effectiveCounts = counts ?? live.counts;
  const effectiveState = state ?? live.state;
  if (!effectiveCounts) {
    return isBusyState(effectiveState)
      ? <span className="running-dot" role="status" aria-label={t("运行中", "Running")} title={t("运行中", "Running")} />
      : <></>;
  }
  const label = attentionLabel(effectiveCounts, t);
  return (
    <>
      <span className="attention-badge" role="status" title={t(`等待你操作：${label}`, `Waiting for you: ${label}`)}>
        <Icon name="circle-filled" size={9} />
        {effectiveCounts.permissions + effectiveCounts.interactions}
      </span>
      {isBusyState(effectiveState) && (
        <span className="running-dot" role="status" aria-label={t("运行中", "Running")} title={t("运行中", "Running")} />
      )}
    </>
  );
});

export function SessionsView({ sessions, currentId, agentStates: agentStatesProp, attention: attentionProp, onSelect }: SessionsViewProps): ReactElement {
  const { language, locale, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const queryClient = useQueryClient();
  const defaults = useSessionDefaults();
  const [filter, setFilter] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const restoreSearchFocus = useRef(false);
  const [renamingId, setRenamingId] = useState<string | undefined>();
  const [renameDraft, setRenameDraft] = useState("");
  // 用户是否真正编辑过草稿：区分「清空以清除标题覆盖」与「未改动直接提交」
  const renameEdited = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  // 折叠记忆：组名 / "archived"（已归档区）/ "ungrouped"（未分组区）；默认只收起已归档
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(readCollapsedGroups()));
  const [renamingGroup, setRenamingGroup] = useState<string | undefined>();
  const [groupDraft, setGroupDraft] = useState("");
  // 多选批量：selection 只存 id，退出多选即清空
  const [multiSelect, setMultiSelect] = useState(false);
  const [selection, setSelection] = useState<Set<string>>(new Set());
  // 会话项只常驻置顶与「更多」；低频操作收进同一个菜单，避免触屏/窄侧栏挤满图标
  const [sessionMenuId, setSessionMenuId] = useState<string | undefined>();
  // 靠近视口底部时向上展开，避免菜单被列表滚动容器裁掉
  const [sessionMenuAbove, setSessionMenuAbove] = useState(false);
  const sessionMenuRefs = useRef(new Map<string, HTMLSpanElement>());
  const sessionMenuTriggerRefs = useRef(new Map<string, HTMLButtonElement>());
  // 「移动到组」下拉当前打开的会话，以及新建组输入
  const [moveMenuId, setMoveMenuId] = useState<string | undefined>();
  const [newGroupDraft, setNewGroupDraft] = useState("");
  const [newGroupFor, setNewGroupFor] = useState<string | undefined>();
  const [bulkConfirm, setBulkConfirm] = useState<{ action: BulkAction; ids: string[] } | undefined>();
  const [bulkMoveOpen, setBulkMoveOpen] = useState(false);
  const [groupConfirm, setGroupConfirm] = useState<string | undefined>();

  useEffect(() => {
    try {
      window.localStorage.setItem(SESSION_GROUPS_COLLAPSED_KEY, JSON.stringify([...collapsed]));
    } catch {
      // 隐私模式：折叠记忆失效不影响使用
    }
  }, [collapsed]);

  // 搜索就地展开后聚焦；无输入时失焦/关闭即收起，保留输入则维持展开。
  // 显式关闭（按钮/Esc）把焦点还给搜索触发钮；失焦收起不抢焦点。
  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
    else if (restoreSearchFocus.current) {
      restoreSearchFocus.current = false;
      searchTriggerRef.current?.focus();
    }
  }, [searchOpen]);

  const closeSearch = (): void => {
    restoreSearchFocus.current = true;
    setFilter("");
    setSearchOpen(false);
  };

  // 会话「更多」菜单：外部点击关闭；Esc 关闭并还焦触发钮，避免焦点随菜单卸载丢失。
  useEffect(() => {
    if (!sessionMenuId) return undefined;
    // 打开菜单时把焦点移到首个菜单项；方向键/Home/End 在菜单项间移动（Escape 还焦触发钮）
    sessionMenuRefs.current.get(sessionMenuId)?.querySelector<HTMLElement>('[role="menu"] [role="menuitem"]:not([disabled])')?.focus({ preventScroll: true });
    const onPointer = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && sessionMenuRefs.current.get(sessionMenuId)?.contains(target)) return;
      setSessionMenuId(undefined);
      setMoveMenuId(undefined);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setSessionMenuId(undefined);
      setMoveMenuId(undefined);
      sessionMenuTriggerRefs.current.get(sessionMenuId)?.focus();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [sessionMenuId]);

  const matched = useMemo(() => filterSessions(sessions ?? [], filter), [sessions, filter]);
  const { active, archived } = useMemo(() => splitArchived(matched), [matched]);
  // 置顶会话单独成区（恒在最前），其余按手工分组规则
  const { pinned, rest } = useMemo(() => splitPinned(active), [active]);
  const { groups, ungrouped } = useMemo(() => groupSessions(rest), [rest]);
  const knownGroups = useMemo(() => groupNames(sessions ?? []), [sessions]);
  const allVisibleIds = useMemo(() => active.map((session) => session.id), [active]);

  // 一键本机会话：cwd=HOME、sandboxMode=off（命令直跑宿主机、env 跟随 server），
  // HOME 外的文件工具路径由服务端审批门拦下，需用户允许。provider/model 用会话默认。
  const createLocalSession = (): void => {
    if (!defaults.provider || !defaults.model) {
      ui.notify(t("请先在设置中配置默认模型（或使用新建会话对话框）", "Configure a default model in settings first (or use the new-session dialog)"), "error");
      ui.setNewSessionOpen(true);
      return;
    }
    api.createSession({ kind: "local", provider: defaults.provider, model: defaults.model })
      .then((session) => {
        ui.notify(t("已创建本机会话", "Local session created"));
        ui.selectSession(session.id);
        void queryClient.invalidateQueries({ queryKey: qk.sessions });
      })
      .catch((error: unknown) => {
        ui.notify(error instanceof Error ? error.message : t("创建会话失败", "Could not create session"), "error");
      });
  };

  // 显示属性变更（重命名/置顶/分组/归档）：PATCH 后刷新会话列表（与当前详情，若是当前会话）
  const patchSession = (id: string, body: { title?: string; pinned?: boolean; group?: string; archived?: boolean }): Promise<unknown> => {
    return api.patchSession(id, body)
      .then(() => {
        void queryClient.invalidateQueries({ queryKey: qk.sessions });
        if (id === currentId) void queryClient.invalidateQueries({ queryKey: qk.session(id) });
      })
      .catch((error: unknown) => {
        // 归档遇到「有活动」等服务端拒绝：提示原文（如「请先停止运行再归档」）。
        // 不再向上抛：调用点多为 fire-and-forget（onClick 里的 void），重抛只会变成
        // 浏览器 unhandledrejection，而用户侧提示已经给出。
        ui.notify(error instanceof Error ? error.message : t("更新会话失败", "Could not update session"), "error");
      });
  };

  const startRename = (session: Session): void => {
    setRenamingId(session.id);
    setRenameDraft(session.title);
    renameEdited.current = false;
  };
  const commitRename = (session: Session): void => {
    const title = renameDraft.trim();
    const edited = renameEdited.current;
    setRenamingId(undefined);
    renameEdited.current = false;
    if (!edited || title === session.title) return;
    // 清空提交发送空串：服务端清除标题覆盖并回落到派生标题
    void patchSession(session.id, { title });
  };

  const toggleCollapsed = (key: string): void => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelected = (id: string): void => {
    setSelection((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  /** 批量 PATCH：逐个提交（服务端按会话串行），最后统一刷新一次列表 */
  const bulkPatch = (ids: string[], body: { pinned?: boolean; archived?: boolean; group?: string }): void => {
    Promise.allSettled(ids.map((id) => api.patchSession(id, body)))
      .then((results) => {
        const failed = results.filter((result) => result.status === "rejected");
        void queryClient.invalidateQueries({ queryKey: qk.sessions });
        if (failed.length > 0) {
          const first = failed[0] as PromiseRejectedResult;
          ui.notify(first.reason instanceof Error ? first.reason.message : t("部分会话更新失败", "Some sessions could not be updated"), "error");
        }
        setSelection(new Set());
        setMoveMenuId(undefined);
      });
  };

  const bulkDelete = (ids: string[]): void => {
    Promise.allSettled(ids.map((id) => api.deleteSession(id)))
      .then((results) => {
        const deleted = results.filter((result) => result.status === "fulfilled").length;
        const failed = results.length - deleted;
        void queryClient.invalidateQueries({ queryKey: qk.sessions });
        if (failed > 0) {
          ui.notify(t(`已删除 ${deleted} 个会话，${failed} 个删除失败`, `Deleted ${deleted} session(s); ${failed} failed`), "error");
        } else {
          ui.notify(t(`已删除 ${deleted} 个会话`, `Deleted ${deleted} session(s)`));
        }
        setSelection(new Set());
      });
  };

  const runBulk = (action: BulkAction, ids: string[]): void => {
    if (action === "delete") { setBulkConfirm({ action, ids }); return; }
    if (action === "archive") {
      // 归档只对「已停下」的会话生效：运行中的会被服务端 409 拒绝，这里先在客户端跳过并说明，
      // 免得选中一整批（含正在跑的）时弹出一串同样的错误
      const states = agentStatesProp ?? sessionStore.get().agentStates;
      const running = ids.filter((id) => isBusyState(states[id]));
      const rest = ids.filter((id) => !isBusyState(states[id]));
      if (running.length > 0) {
        ui.notify(t(`已跳过 ${running.length} 个仍在运行的会话（先停止再归档）`, `Skipped ${running.length} running session(s) — stop them before archiving`));
      }
      if (rest.length > 0) bulkPatch(rest, { archived: true });
      else setSelection(new Set());
      return;
    }
    if (action === "unarchive") bulkPatch(ids, { archived: false });
    else if (action === "pin") bulkPatch(ids, { pinned: true });
    else bulkPatch(ids, { pinned: false });
  };

  /** 删除分组 = 组内会话回到未分组（不删会话） */
  const deleteGroup = (name: string): void => {
    const ids = (sessions ?? []).filter((session) => session.group === name).map((session) => session.id);
    setGroupConfirm(undefined);
    Promise.allSettled(ids.map((id) => api.patchSession(id, { group: "" })))
      .then((results) => {
        const failed = results.filter((result) => result.status === "rejected").length;
        void queryClient.invalidateQueries({ queryKey: qk.sessions });
        if (failed > 0) {
          ui.notify(t(`删除分组「${name}」部分失败：${failed} 个会话未能移出分组`, `Failed to delete group “${name}”: ${failed} session(s) could not be moved`), "error");
        } else {
          ui.notify(t(`已删除分组「${name}」，${ids.length} 个会话回到未分组`, `Deleted group “${name}”; ${ids.length} session(s) moved to Ungrouped`));
        }
      });
  };

  const renameGroup = (from: string, to: string): void => {
    setRenamingGroup(undefined);
    const name = to.trim();
    if (!name || name === from) return;
    const ids = (sessions ?? []).filter((session) => session.group === from).map((session) => session.id);
    bulkPatch(ids, { group: name });
  };

  // 导入 JSONL/NDJSON 会话：成功后选中导入的会话并刷新列表
  const importFile = (file: File): void => {
    file.text()
      .then((text) => api.importSession(text))
      .then((session) => {
        ui.notify(t(`已导入会话「${session.title}」`, `Imported session “${session.title}”`));
        ui.selectSession(session.id);
        void queryClient.invalidateQueries({ queryKey: qk.sessions });
      })
      .catch((error: unknown) => {
        ui.notify(error instanceof Error ? error.message : t("导入失败", "Import failed"), "error");
      });
  };

  const closeSessionActions = (): void => {
    setSessionMenuId(undefined);
    setMoveMenuId(undefined);
  };

  /** 单个会话项（分组区、未分组区、已归档区共用；archived 区多一个「恢复」动作） */
  const renderSession = (session: Session, options: { archived?: boolean } = {}): ReactElement => (
    <div key={session.id} className={`session-item${session.id === currentId ? " active" : ""}${multiSelect ? " selecting" : ""}${attentionProp?.[session.id] ? " has-attention" : ""}`}>
      {multiSelect && (
        <input
          type="checkbox"
          className="session-select"
          checked={selection.has(session.id)}
          onChange={() => toggleSelected(session.id)}
          aria-label={t(`选择会话 ${session.title}`, `Select session ${session.title}`)}
        />
      )}
      {renamingId === session.id ? (
        <input
          className="session-rename"
          value={renameDraft}
          maxLength={120}
          autoFocus
          aria-label={t("重命名会话", "Rename session")}
          onChange={(event) => { renameEdited.current = true; setRenameDraft(event.target.value); }}
          onBlur={() => commitRename(session)}
          onKeyDown={(event) => {
            if (event.key === "Enter") commitRename(session);
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setRenamingId(undefined);
            }
          }}
        />
      ) : (
        <>
          <button
            className="session-link"
            onClick={() => (multiSelect ? toggleSelected(session.id) : onSelect(session.id))}
            onDoubleClick={() => startRename(session)}
            title={session.title}
          >
            <span className="session-title">{session.title}</span>
            {/* 第二行：相对时间 · 短模型名；hover/focus 换成完整 cwd（分辨同名会话） */}
            <span className="session-meta">
              <span className="session-meta-default">{formatRelativeTime(session.updatedAt, locale)} · {shortModelName(session.model)}</span>
              <span className="session-meta-hover" title={session.cwd}>{session.cwd}</span>
            </span>
          </button>
          {!multiSelect && (
            <div className="session-actions">
              {/* 待回答角标优先于「运行中」圆点：等你操作比「它在忙」更需要被看见 */}
              <SessionStatus sessionId={session.id} counts={attentionProp?.[session.id]} state={agentStatesProp?.[session.id]} />
              <button
                className={`session-pin${session.pinned ? " active" : ""}`}
                aria-label={session.pinned ? t(`取消置顶 ${session.title}`, `Unpin ${session.title}`) : t(`置顶 ${session.title}`, `Pin ${session.title}`)}
                aria-pressed={session.pinned ?? false}
                title={session.pinned ? t("取消置顶", "Unpin") : t("置顶", "Pin")}
                onClick={() => void patchSession(session.id, { pinned: !(session.pinned ?? false) })}
              >
                <Icon name="pin" size={13} />
              </button>
              <span
                className="session-more"
                ref={(node) => {
                  if (node) sessionMenuRefs.current.set(session.id, node);
                  else sessionMenuRefs.current.delete(session.id);
                }}
              >
                <button
                  type="button"
                  className="session-more-trigger"
                  ref={(node) => {
                    if (node) sessionMenuTriggerRefs.current.set(session.id, node);
                    else sessionMenuTriggerRefs.current.delete(session.id);
                  }}
                  aria-label={t(`更多操作 ${session.title}`, `More actions for ${session.title}`)}
                  aria-expanded={sessionMenuId === session.id}
                  aria-haspopup="menu"
                  title={t("更多操作", "More actions")}
                  onClick={(event) => {
                    if (sessionMenuId === session.id) {
                      closeSessionActions();
                      return;
                    }
                    const rect = event.currentTarget.getBoundingClientRect();
                    setSessionMenuAbove(window.innerHeight - rect.bottom < 300);
                    setMoveMenuId(undefined);
                    setSessionMenuId(session.id);
                  }}
                >
                  <Icon name="more" size={15} />
                </button>
                {sessionMenuId === session.id && (
                  <div
                    className={`session-more-menu${sessionMenuAbove ? " above" : ""}`}
                    role="menu"
                    aria-label={t(`会话操作 ${session.title}`, `Session actions for ${session.title}`)}
                    onKeyDown={(event) => {
                      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
                      const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])')];
                      if (items.length === 0) return;
                      const index = items.indexOf(document.activeElement as HTMLElement);
                      let next: number;
                      if (event.key === "Home") next = 0;
                      else if (event.key === "End") next = items.length - 1;
                      else if (event.key === "ArrowDown") next = index < 0 ? 0 : (index + 1) % items.length;
                      else next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
                      event.preventDefault();
                      items[next]?.focus();
                    }}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className="session-menu-item"
                      aria-label={t(`重命名 ${session.title}`, `Rename ${session.title}`)}
                      onClick={() => { closeSessionActions(); startRename(session); }}
                    >
                      <Icon name="edit" size={13} />{t("重命名", "Rename")}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="session-menu-item"
                      aria-label={t(`导出分享页 ${session.title}`, `Export share page for ${session.title}`)}
                      onClick={() => {
                        closeSessionActions();
                        window.open(`/api/sessions/${encodeURIComponent(session.id)}/export.html?lang=${encodeURIComponent(language)}`, "_blank", "noopener,noreferrer");
                      }}
                    >
                      <Icon name="download" size={13} />{t("导出分享页", "Export share page")}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="session-menu-item"
                      aria-label={options.archived ? t(`取消归档 ${session.title}`, `Unarchive ${session.title}`) : t(`归档 ${session.title}`, `Archive ${session.title}`)}
                      onClick={() => { closeSessionActions(); void patchSession(session.id, { archived: !options.archived }); }}
                    >
                      <Icon name={options.archived ? "upload" : "archive"} size={13} />
                      {options.archived ? t("取消归档", "Unarchive") : t("归档", "Archive")}
                    </button>
                    {!options.archived && (
                      <span className="session-move session-menu-move">
                        <button
                          type="button"
                          role="menuitem"
                          className="session-menu-item session-move-trigger"
                          aria-label={t(`移动到分组 ${session.title}`, `Move to group: ${session.title}`)}
                          aria-expanded={moveMenuId === session.id}
                          onClick={() => setMoveMenuId(moveMenuId === session.id ? undefined : session.id)}
                        >
                          <Icon name="folder" size={13} />{t("移动到分组", "Move to group")}
                          <Icon name={moveMenuId === session.id ? "chevron-down" : "chevron-right"} size={11} />
                        </button>
                        {moveMenuId === session.id && (
                          <ul className="session-move-menu" role="menu">
                            {knownGroups.filter((name) => name !== session.group).map((name) => (
                              <li key={name}>
                                <button type="button" role="menuitem" onClick={() => { closeSessionActions(); void patchSession(session.id, { group: name }); }}>{name}</button>
                              </li>
                            ))}
                            {session.group && (
                              <li>
                                <button type="button" role="menuitem" onClick={() => { closeSessionActions(); void patchSession(session.id, { group: "" }); }}>
                                  {t("移出分组", "Remove from group")}
                                </button>
                              </li>
                            )}
                            <li className="session-move-new">
                              <input
                                className="input"
                                value={newGroupFor === session.id ? newGroupDraft : ""}
                                placeholder={t("新建分组…", "New group…")}
                                aria-label={t("新分组名", "New group name")}
                                maxLength={40}
                                onFocus={() => setNewGroupFor(session.id)}
                                onChange={(event) => { setNewGroupFor(session.id); setNewGroupDraft(event.target.value); }}
                                onKeyDown={(event) => {
                                  if (event.key !== "Enter") return;
                                  const name = newGroupDraft.trim();
                                  if (!name) return;
                                  setNewGroupDraft("");
                                  setNewGroupFor(undefined);
                                  closeSessionActions();
                                  void patchSession(session.id, { group: name });
                                }}
                              />
                            </li>
                          </ul>
                        )}
                      </span>
                    )}
                    <div className="session-menu-separator" role="separator" />
                    <button
                      type="button"
                      role="menuitem"
                      className="session-menu-item danger"
                      aria-label={t(`删除会话 ${session.title}`, `Delete session ${session.title}`)}
                      onClick={() => { closeSessionActions(); ui.setDeleteTarget(session.id); }}
                    >
                      <Icon name="trash" size={13} />{t("删除会话", "Delete session")}
                    </button>
                  </div>
                )}
              </span>
            </div>
          )}
        </>
      )}
    </div>
  );

  const renderGroup = (key: string, header: ReactElement, items: Session[], options: { archived?: boolean; name?: string; editing?: boolean } = {}): ReactElement => {
    const isCollapsed = collapsed.has(key);
    return (
      <section className="session-group" data-collapsed={isCollapsed ? "true" : undefined} key={key}>
        <header className="session-group-header">
          {options.editing ? (
            <div className="session-group-toggle session-group-editing">
              <Icon name={isCollapsed ? "chevron-right" : "chevron-down"} size={12} />
              {header}
            </div>
          ) : (
            <button
              type="button"
              className="session-group-toggle"
              aria-expanded={!isCollapsed}
              onClick={() => toggleCollapsed(key)}
            >
              <Icon name={isCollapsed ? "chevron-right" : "chevron-down"} size={12} />
              {header}
            </button>
          )}
          {!multiSelect && options.name && (
            <span className="session-group-actions">
              <button
                type="button"
                aria-label={t(`重命名分组 ${options.name}`, `Rename group ${options.name}`)}
                title={t("重命名分组", "Rename group")}
                onClick={() => { setRenamingGroup(options.name); setGroupDraft(options.name!); }}
              ><Icon name="edit" size={12} /></button>
              <button
                type="button"
                aria-label={t(`删除分组 ${options.name}`, `Delete group ${options.name}`)}
                title={t("删除分组（会话回到未分组）", "Delete group (sessions return to Ungrouped)")}
                onClick={() => setGroupConfirm(options.name!)}
              ><Icon name="trash" size={12} /></button>
            </span>
          )}
        </header>
        {!isCollapsed && <div className="session-group-items">{items.map((session) => renderSession(session, options))}</div>}
      </section>
    );
  };

  return (
    <aside className="sessions-view" aria-label={t("会话", "Sessions")}>
      <header className={searchOpen ? "searching" : undefined}>
        <input
          ref={fileInput}
          type="file"
          accept=".jsonl,.ndjson,.txt,application/x-ndjson"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) importFile(file);
            event.target.value = "";
          }}
        />
        {searchOpen ? (
          <span className="rail-search-wrap expanded">
            <Icon name="search" size={13} />
            <input
              ref={searchRef}
              className="input rail-search"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              onBlur={() => { if (!filter) setSearchOpen(false); }}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                if (filter) setFilter("");
                else closeSearch();
              }}
              placeholder={t("搜索会话", "Search sessions")}
              aria-label={t("搜索会话", "Search sessions")}
            />
            <button
              type="button"
              className="icon-btn"
              aria-label={t("关闭搜索", "Close search")}
              title={t("关闭搜索（Esc）", "Close search (Esc)")}
              onMouseDown={(event) => event.preventDefault()}
              onClick={closeSearch}
            >
              <Icon name="x" size={14} />
            </button>
          </span>
        ) : (
          <>
            <span className="brand">Open<b>WebCode</b></span>
            <span className="sessions-head-actions">
              <button
                type="button"
                className="icon-btn"
                aria-pressed={multiSelect}
                aria-label={multiSelect ? t("退出多选", "Exit multi-select") : t("多选会话", "Select sessions")}
                title={multiSelect
                  ? t("退出多选", "Exit multi-select")
                  : t("多选（批量删除/归档/置顶；单个会话的分组在「更多操作」里）", "Multi-select (bulk delete/archive/pin; per-session grouping lives under More actions)")}
                onClick={() => {
                  setMultiSelect((value) => !value);
                  setSelection(new Set());
                  closeSessionActions();
                  setBulkMoveOpen(false);
                }}
              >
                <Icon name="check-square" size={15} />
              </button>
              <button className="icon-btn" onClick={() => fileInput.current?.click()} aria-label={t("导入会话", "Import session")} title={t("导入会话（JSONL）", "Import session (JSONL)")}><Icon name="upload" size={15} /></button>
              <button ref={searchTriggerRef} className="icon-btn" onClick={() => setSearchOpen(true)} aria-label={t("搜索会话", "Search sessions")} title={t("搜索会话", "Search sessions")}><Icon name="search" size={15} /></button>
              <button className="icon-btn" onClick={() => ui.setNewSessionOpen(true)} aria-label={t("新建会话（快捷）", "New session (quick)")} title={t("新建会话（快捷）", "New session (quick)")}><Icon name="plus" size={15} /></button>
            </span>
          </>
        )}
      </header>
      {multiSelect && (
        <div className="session-bulk-bar" role="toolbar" aria-label={t("批量操作", "Bulk actions")}>
          <span className="session-bulk-count">{t(`已选 ${selection.size}`, `${selection.size} selected`)}</span>
          <button type="button" className="btn small" onClick={() => setSelection(selection.size === allVisibleIds.length && allVisibleIds.length > 0 ? new Set() : new Set(allVisibleIds))}>
            {selection.size === allVisibleIds.length && allVisibleIds.length > 0 ? t("取消全选", "Clear all") : t("全选", "Select all")}
          </button>
          <button type="button" className="btn small danger" onClick={() => runBulk("delete", [...selection])}>{t("删除", "Delete")}</button>
          <span className="session-bulk-move">
            <button
              type="button"
              className="btn small"
              aria-expanded={bulkMoveOpen}
              aria-label={t("批量移动到分组", "Move selected to group")}
              onClick={() => setBulkMoveOpen((open) => !open)}
            >{t("移动到组", "Move to group")}</button>
            {bulkMoveOpen && (
              <ul className="session-move-menu" role="menu">
                {knownGroups.map((name) => (
                  <li key={name}>
                    <button type="button" role="menuitem" onClick={() => {
                      setBulkMoveOpen(false);
                      bulkPatch([...selection], { group: name });
                    }}>{name}</button>
                  </li>
                ))}
                <li>
                  <button type="button" role="menuitem" onClick={() => {
                    setBulkMoveOpen(false);
                    bulkPatch([...selection], { group: "" });
                  }}>{t("移出分组（未分组）", "Remove from group (Ungrouped)")}</button>
                </li>
              </ul>
            )}
          </span>
          <button
            type="button"
            className="btn small"
            title={t("归档选中的已停下会话（运行中的会跳过）", "Archive the selected idle sessions (running ones are skipped)")}
            onClick={() => runBulk("archive", [...selection])}
          >{t("归档", "Archive")}</button>
          <button type="button" className="btn small" onClick={() => runBulk("unarchive", [...selection])}>{t("取消归档", "Unarchive")}</button>
          <button type="button" className="btn small" onClick={() => runBulk("pin", [...selection])}>{t("置顶", "Pin")}</button>
          <button type="button" className="btn small" onClick={() => runBulk("unpin", [...selection])}>{t("取消置顶", "Unpin")}</button>
        </div>
      )}
      <nav>
        {pinned.length > 0 && renderGroup(
          "pinned",
          <>
            <span className="session-group-name">{t("置顶", "Pinned")}</span>
            <span className="session-group-count">{pinned.length}</span>
          </>,
          pinned,
        )}

        {groups.map((group) => renderGroup(
          group.name,
          <>
            {renamingGroup === group.name ? (
              <input
                className="session-group-rename"
                value={groupDraft}
                maxLength={40}
                autoFocus
                aria-label={t("重命名分组", "Rename group")}
                onClick={(event) => event.stopPropagation()}
                onChange={(event) => setGroupDraft(event.target.value)}
                onBlur={() => renameGroup(group.name, groupDraft)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.stopPropagation();
                    renameGroup(group.name, groupDraft);
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setRenamingGroup(undefined);
                  }
                }}
              />
            ) : (
              <>
                <span className="session-group-name">{group.name}</span>
                <span className="session-group-count">{group.sessions.length}</span>
              </>
            )}
          </>,
          group.sessions,
          { name: group.name, editing: renamingGroup === group.name },
        ))}

        {ungrouped.length > 0 && renderGroup(
          "ungrouped",
          <>
            <span className="session-group-name">{groups.length > 0 ? t("未分组", "Ungrouped") : t("全部会话", "All sessions")}</span>
            <span className="session-group-count">{ungrouped.length}</span>
          </>,
          ungrouped,
        )}

        {archived.length > 0 && renderGroup(
          "archived",
          <>
            <span className="session-group-name">{t("已归档", "Archived")}</span>
            <span className="session-group-count">{archived.length}</span>
          </>,
          archived,
          { archived: true },
        )}

        {sessions === undefined && <p className="muted-empty rail-empty">{t("加载中…", "Loading…")}</p>}
        {sessions !== undefined && sessions.length === 0 && <p className="muted-empty rail-empty">{t("还没有会话", "No sessions yet")}</p>}
        {sessions !== undefined && sessions.length > 0 && matched.length === 0 && <p className="muted-empty rail-empty">{t("无匹配会话", "No matching sessions")}</p>}
      </nav>
      <footer>
        <button className="btn primary small sessions-new-btn" onClick={() => ui.setNewSessionOpen(true)} aria-label={t("新建会话", "New session")}>
          <Icon name="plus" size={14} />{t("新建会话", "New session")}
        </button>
        <button className="icon-btn" onClick={createLocalSession} aria-label={t("新建本机会话", "New local session")} title={t("本机会话：在 HOME 下直跑宿主机，HOME 外路径需允许", "Local session: runs on the host under HOME; paths outside HOME require approval")}><Icon name="terminal" size={15} /></button>
        <button className="icon-btn" onClick={toggleTheme} aria-label={t("切换主题", "Toggle theme")} title={t("切换主题", "Toggle theme")}>
          <Icon name={theme === "dark" ? "sun" : "moon"} size={15} />
        </button>
        <button className="icon-btn" onClick={() => ui.openSettings()} aria-label={t("设置", "Settings")} title={t("设置", "Settings")}><Icon name="settings" size={15} /></button>
      </footer>

      <ConfirmDialog
        open={bulkConfirm !== undefined}
        title={t("批量删除会话", "Delete sessions")}
        body={bulkConfirm
          ? t(`将删除 ${bulkConfirm.ids.length} 个会话：${bulkConfirm.ids.slice(0, 3).map((id) => (sessions ?? []).find((session) => session.id === id)?.title ?? id).join("、")}${bulkConfirm.ids.length > 3 ? " 等" : ""}。`,
            `Delete ${bulkConfirm.ids.length} session(s): ${bulkConfirm.ids.slice(0, 3).map((id) => (sessions ?? []).find((session) => session.id === id)?.title ?? id).join(", ")}${bulkConfirm.ids.length > 3 ? ", …" : ""}.`)
          : ""}
        warning={t("删除会移除消息历史、子代理转录与 artifacts；快照与托管工作区镜像不受影响，不可恢复。", "This removes message history, subagent transcripts and artifacts; snapshots and managed workspace images are untouched. This cannot be undone.")}
        confirmLabel={t("删除", "Delete")}
        onCancel={() => setBulkConfirm(undefined)}
        onConfirm={() => {
          const target = bulkConfirm;
          setBulkConfirm(undefined);
          if (target) bulkDelete(target.ids);
        }}
      />
      <ConfirmDialog
        open={groupConfirm !== undefined}
        title={t("删除分组", "Delete group")}
        body={groupConfirm ? t(`删除分组「${groupConfirm}」？组内会话会回到「未分组」，不会被删除。`, `Delete group “${groupConfirm}”? Its sessions return to Ungrouped; no session is deleted.`) : ""}
        confirmLabel={t("删除分组", "Delete group")}
        onCancel={() => setGroupConfirm(undefined)}
        onConfirm={() => { if (groupConfirm) deleteGroup(groupConfirm); }}
      />
    </aside>
  );
}
