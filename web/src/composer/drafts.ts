import { useCallback, useEffect } from "react";
import { createStore, useStore } from "../app/store";
import { clearDraft, loadDraft, saveDraft } from "../lib/drafts";

/**
 * 每会话草稿与附件（内存 + localStorage 镜像，刷新不丢）。
 * 草稿经 lib/drafts 持久化（键 owc-draft-<sessionId>，空串等价清除）；附件仅存内存。
 * ChatView 发送时经 getDraft/getAttachments 读取，发送成功后调 clearComposerState。
 */

export interface PendingImage {
  kind?: "image";
  id?: string;
  mediaType: string;
  data: string;
  previewUrl: string;
}

export interface PendingFile {
  kind: "file";
  id: string;
  name: string;
  size: number;
  file: File;
  status: "uploading" | "ready" | "error";
  progress?: number;
  path?: string;
  uploadedName?: string;
  error?: string;
}

export type PendingAttachment = PendingImage | PendingFile;

export function isPendingFile(attachment: PendingAttachment): attachment is PendingFile {
  return attachment.kind === "file";
}

interface ComposerEntry {
  draft: string;
  attachments: PendingAttachment[];
}

type ComposerState = Record<string, ComposerEntry>;

const EMPTY_ATTACHMENTS: PendingAttachment[] = [];

const composerStore = createStore<ComposerState>({});

/** 首次访问某会话时从 localStorage 镜像恢复草稿（幂等）。 */
function ensureEntry(sessionId: string): ComposerEntry {
  const existing = composerStore.get()[sessionId];
  if (existing) return existing;
  const entry: ComposerEntry = { draft: loadDraft(sessionId) ?? "", attachments: [] };
  composerStore.set({ [sessionId]: entry });
  return entry;
}

/** 挂载期间保持该会话条目已水合（刷新恢复；effect 内执行，避免渲染期写 store）。 */
function useComposerSession(sessionId: string | undefined): void {
  useEffect(() => {
    if (sessionId) ensureEntry(sessionId);
  }, [sessionId]);
}

export function getDraft(sessionId: string): string {
  return ensureEntry(sessionId).draft;
}

export function setDraftValue(sessionId: string, value: string): void {
  const entry = ensureEntry(sessionId);
  if (entry.draft === value) return;
  composerStore.set({ [sessionId]: { ...entry, draft: value } });
  // 差量写入：仅在内容变化时落盘；saveDraft 对空串执行清除
  saveDraft(sessionId, value);
}

export function useDraft(sessionId: string | undefined): [string, (value: string) => void] {
  useComposerSession(sessionId);
  const draft = useStore(composerStore, (state) => (sessionId ? state[sessionId]?.draft : undefined)) ?? "";
  const set = useCallback((value: string) => {
    if (sessionId) setDraftValue(sessionId, value);
  }, [sessionId]);
  return [draft, set];
}

/**
 * 只关心「可发送」布尔的订阅（如命令体系 when 上下文、发送按钮禁用态）：
 * 草稿非空 **或** 待发附件就绪（纯图片/PDF/文件消息无文字也可发送）；
 * 选择器返回布尔，内容变化但布尔不变时 useSyncExternalStore 不触发重渲染，
 * 避免每次击键带着订阅整棵树重渲染。
 */
export function useComposerSendable(sessionId: string | undefined): boolean {
  useComposerSession(sessionId);
  return useStore(composerStore, (state) => {
    const entry = sessionId ? state[sessionId] : undefined;
    if (!entry) return false;
    if (entry.draft.trim()) return true;
    return entry.attachments.some((attachment) => !isPendingFile(attachment) || attachment.status === "ready");
  });
}

export function getAttachments(sessionId: string): PendingAttachment[] {
  return ensureEntry(sessionId).attachments;
}

function setAttachmentsValue(sessionId: string, value: PendingAttachment[] | ((previous: PendingAttachment[]) => PendingAttachment[])): void {
  const entry = ensureEntry(sessionId);
  const next = typeof value === "function" ? value(entry.attachments) : value;
  if (next === entry.attachments) return;
  composerStore.set({ [sessionId]: { ...entry, attachments: next } });
}

export function addAttachment(sessionId: string, attachment: PendingAttachment): void {
  const entry = ensureEntry(sessionId);
  composerStore.set({ [sessionId]: { ...entry, attachments: [...entry.attachments, attachment] } });
}

/** 按 id 原地更新文件附件（图片/PDF 转换项不走此路径）；未找到或未变化时不写 store。 */
export function updateAttachment(
  sessionId: string,
  id: string,
  update: (attachment: PendingAttachment) => PendingAttachment,
): void {
  const entry = ensureEntry(sessionId);
  let changed = false;
  const next = entry.attachments.map((item) => {
    if (item.kind !== "file" || item.id !== id) return item;
    const updated = update(item);
    if (updated !== item) changed = true;
    return updated;
  });
  if (!changed) return;
  composerStore.set({ [sessionId]: { ...entry, attachments: next } });
}


export function useAttachments(sessionId: string | undefined): [PendingAttachment[], (value: PendingAttachment[] | ((previous: PendingAttachment[]) => PendingAttachment[])) => void] {
  useComposerSession(sessionId);
  const attachments = useStore(composerStore, (state) => (sessionId ? state[sessionId]?.attachments : undefined)) ?? EMPTY_ATTACHMENTS;
  const set = useCallback((value: PendingAttachment[] | ((previous: PendingAttachment[]) => PendingAttachment[])) => {
    if (sessionId) setAttachmentsValue(sessionId, value);
  }, [sessionId]);
  return [attachments, set];
}

export interface ComposerSnapshot {
  draft: string;
  attachments: PendingAttachment[];
}

/**
 * 发送成功后只清理本次提交的快照：请求在途期间用户新输入的草稿/新加的附件保留，
 * 避免响应回来时把下一条输入连同上传任务一起抹掉。
 */
export function clearSentComposerState(sessionId: string, snapshot: ComposerSnapshot): void {
  const entry = ensureEntry(sessionId);
  const sent = new Set(snapshot.attachments);
  const attachments = entry.attachments.filter((item) => !sent.has(item));
  const draft = entry.draft === snapshot.draft ? "" : entry.draft;
  if (draft === entry.draft && attachments.length === entry.attachments.length) return;
  composerStore.set({ [sessionId]: { ...entry, draft, attachments } });
  if (entry.draft !== draft && draft === "") clearDraft(sessionId);
}

/** 发送成功后清空该会话的草稿（含 localStorage 镜像）与附件 */
export function clearComposerState(sessionId: string): void {
  composerStore.set({ [sessionId]: { draft: "", attachments: [] } });
  clearDraft(sessionId);
}
