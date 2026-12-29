import { api } from "../lib/api";
import { addAttachment, getAttachments, isPendingFile, updateAttachment, type PendingFile } from "./drafts";

/** 与 server 的 MAX_ATTACHMENTS_PER_MESSAGE 对齐：单条消息最多 20 个文件附件。 */
export const MAX_PENDING_FILES = 20;
/** 参考 DSH 的上传队列：并发 2 个传输，其余按加入顺序排队。 */
const MAX_CONCURRENT_UPLOADS = 2;

interface UploadTask {
  sessionId: string;
  id: string;
  file: File;
}

const queue: UploadTask[] = [];
const active = new Map<string, { controller: AbortController; sessionId: string }>();
let nextId = 0;

function createFileId(): string {
  nextId += 1;
  return `file-${Date.now().toString(36)}-${nextId}`;
}

function findFile(sessionId: string, id: string): PendingFile | undefined {
  const item = getAttachments(sessionId).find((attachment) => attachment.kind === "file" && attachment.id === id);
  return item && isPendingFile(item) ? item : undefined;
}

function pump(): void {
  while (active.size < MAX_CONCURRENT_UPLOADS && queue.length > 0) {
    const task = queue.shift()!;
    if (!findFile(task.sessionId, task.id) || active.has(task.id)) continue;
    startTask(task);
  }
}

function startTask(task: UploadTask): void {
  const controller = new AbortController();
  active.set(task.id, { controller, sessionId: task.sessionId });
  updateAttachment(task.sessionId, task.id, (attachment) => (
    attachment.kind === "file" ? { ...attachment, status: "uploading" as const, progress: 0, error: undefined } : attachment
  ));
  let lastPercent = 0;
  void api.uploadAttachment(task.sessionId, task.file, {
    signal: controller.signal,
    onProgress: (fraction) => {
      if (controller.signal.aborted) return;
      const percent = Math.round(Math.max(0, Math.min(1, fraction)) * 100);
      // 进度按整数百分比去抖，避免高频 progress 事件把输入区整棵树重渲。
      if (percent === lastPercent) return;
      lastPercent = percent;
      updateAttachment(task.sessionId, task.id, (attachment) => (
        attachment.kind === "file" ? { ...attachment, progress: percent / 100 } : attachment
      ));
    },
  }).then((result) => {
    if (controller.signal.aborted) return;
    updateAttachment(task.sessionId, task.id, (attachment) => (
      attachment.kind === "file"
        ? { ...attachment, status: "ready" as const, progress: 1, path: result.path, uploadedName: result.name, error: undefined }
        : attachment
    ));
  }).catch((error: unknown) => {
    if (controller.signal.aborted) return;
    const message = error instanceof Error && error.message ? error.message : "Upload failed";
    updateAttachment(task.sessionId, task.id, (attachment) => (
      attachment.kind === "file" ? { ...attachment, status: "error" as const, error: message } : attachment
    ));
  }).finally(() => {
    // 取消后可立即重试同一 id：仅当当前登记仍是本次 controller 时才释放并发槽。
    if (active.get(task.id)?.controller === controller) active.delete(task.id);
    pump();
  });
}

/** 添加并开始上传一个通用文件；文件卡片先进入草稿栏，上传完成后变为就绪。 */
export function enqueueFileUpload(sessionId: string, file: File): { ok: true; id: string } | { ok: false; reason: "too_many" } {
  const existingFiles = getAttachments(sessionId).filter(isPendingFile).length;
  if (existingFiles >= MAX_PENDING_FILES) return { ok: false, reason: "too_many" };
  const id = createFileId();
  addAttachment(sessionId, {
    kind: "file",
    id,
    name: file.name || "file",
    size: file.size,
    file,
    status: "uploading",
    progress: 0,
  });
  queue.push({ sessionId, id, file });
  pump();
  return { ok: true, id };
}

export function retryFileUpload(sessionId: string, id: string): void {
  const attachment = findFile(sessionId, id);
  if (!attachment || active.has(id) || queue.some((task) => task.id === id)) return;
  updateAttachment(sessionId, id, (item) => (
    item.kind === "file" ? { ...item, status: "uploading" as const, progress: 0, error: undefined } : item
  ));
  queue.push({ sessionId, id, file: attachment.file });
  pump();
}

/** PDF 已保存到工作区但未转图时，直接以就绪文件卡片加入草稿（不再往正文插入 @ 路径）。 */
export function addUploadedFile(sessionId: string, file: File, path: string, uploadedName?: string): boolean {
  const existingFiles = getAttachments(sessionId).filter(isPendingFile).length;
  if (existingFiles >= MAX_PENDING_FILES) return false;
  const id = createFileId();
  addAttachment(sessionId, {
    kind: "file",
    id,
    name: uploadedName || file.name || "file",
    size: file.size,
    file,
    status: "ready",
    progress: 1,
    path,
    ...(uploadedName ? { uploadedName } : {}),
  });
  return true;
}

/** 取消排队或进行中的上传（移除文件卡片时调用）；不修改草稿条目本身。 */
export function cancelFileUpload(id: string): void {
  for (let index = queue.length - 1; index >= 0; index -= 1) {
    if (queue[index]?.id === id) queue.splice(index, 1);
  }
  const running = active.get(id);
  if (running) {
    active.delete(id);
    running.controller.abort();
    pump();
  }
}

export function cancelSessionUploads(sessionId: string): void {
  for (let index = queue.length - 1; index >= 0; index -= 1) {
    if (queue[index]?.sessionId === sessionId) queue.splice(index, 1);
  }
  let released = false;
  for (const [id, running] of [...active]) {
    if (running.sessionId !== sessionId) continue;
    active.delete(id);
    running.controller.abort();
    released = true;
  }
  if (released) pump();
}
