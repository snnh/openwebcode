import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from "react";
import type { ModelProfile, SkillInfo } from "../lib/contracts";
import { api, ApiError } from "../lib/api";
import { extractAttachmentPaths } from "../lib/attachments";
import type { PdfRenderOptions } from "../lib/pdf-to-images";
import { nextRecentModel, recordRecentModel } from "../lib/recent-models";
import { deriveInputHistory } from "../lib/input-history";
import { clipboardFiles, dataUrlBase64, readFileAsDataUrl } from "../lib/file-data-url";
import { useAutosizeTextarea } from "../hooks/use-autosize-textarea";
import { MOBILE_BREAKPOINT, useMediaQuery } from "../hooks/use-media-query";
import { Icon } from "../components/Icon";
import { useI18n } from "../i18n";
import { useExtensionsQuery, useModelsQuery, useProvidersQuery, useSkillsQuery } from "../app/queries";
import { ui } from "../app/ui-store";
import { useSendKey } from "../app/prefs-store";
import type { ComposerProps } from "../chat/types";
import { isPendingFile, useAttachments, useDraft, type PendingAttachment, type PendingImage } from "./drafts";
import { addUploadedFile, cancelFileUpload, enqueueFileUpload, MAX_PENDING_FILES, retryFileUpload } from "./file-uploads";
import { AttachmentStrip, MentionStrip } from "./chips";
import { AgentModeMenu, EFFORT_LABEL, ModelMenu, PermissionModeMenu, THINKING_LABEL } from "./popovers";

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const BYTES_PER_MB = 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * BYTES_PER_MB;
// 与 server/src/app.ts 上传路由对齐：避免超大 PDF 在浏览器端 base64 后才被拒。
const MAX_PDF_UPLOAD_BYTES = 20 * BYTES_PER_MB;
const MAX_ATTACHMENTS = 8;
const MAX_FILE_BYTES = 20 * BYTES_PER_MB;
/** @ 提及候选的展示上限（服务端可能返回更多，超出部分不进下拉）。 */
const MENTION_MAX_ITEMS = 20;
/** 字节上限转 MB 文案数值。 */
const toMB = (bytes: number): number => bytes / BYTES_PER_MB;
/** 全部 effort 档位（含 minimal；max/ultra 不翻译）。标签表见 popovers。 */
const EFFORT_ALL = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
/** 默认 effort 档位（模型目录未声明 effort 子集时的滑块兜底集：不含 minimal/ultra；ultra 仅当模型目录显式声明后出现）。 */
const EFFORT_DEFAULT_ALL = ["low", "medium", "high", "xhigh", "max"];

type PdfToImageStatus = "loading" | "ready" | "unavailable";
type NoticeKind = "info" | "error";
type PdfProgress =
  | { stage: "uploading"; fileName: string }
  | { stage: "converting"; completed: number; total: number };

/** 异步附件任务的身份：绑定发起时的会话与代数，会话切换后旧任务不再写 React 状态/发提示。 */
interface AttachmentTask {
  sessionId: string;
  generation: number;
}

function isPdf(file: File): boolean {
  return file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
}

const IMAGE_FILE_EXTENSION = /\.(png|jpe?g|webp|gif|bmp|svg|avif|tiff?)$/i;

function isImage(file: File): boolean {
  return file.type.startsWith("image/") || IMAGE_FILE_EXTENSION.test(file.name);
}

function positiveInteger(value: unknown, max = Number.MAX_SAFE_INTEGER): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : undefined;
}

function pdfRenderOptions(config: Record<string, unknown>, room: number): PdfRenderOptions {
  // 扩展配置来自可编辑 JSON；页数受附件槽位限制，画布参数再加保守上限。
  const configuredPages = positiveInteger(config.maxPages);
  const dpi = positiveInteger(config.dpi, 300);
  const maxDimension = positiveInteger(config.maxDimension, 2048);
  return {
    maxPages: Math.min(room, configuredPages ?? room),
    ...(dpi === undefined ? {} : { dpi }),
    ...(maxDimension === undefined ? {} : { maxDimension }),
  };
}

async function convertImageToPngDataUrl(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    if (typeof image.decode === "function") await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth || image.width;
    canvas.height = image.naturalHeight || image.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("canvas unavailable");
    context.drawImage(image, 0, 0);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function readImage(file: File): Promise<PendingImage> {
  const supported = IMAGE_TYPES.has(file.type);
  const previewUrl = supported ? await readFileAsDataUrl(file) : await convertImageToPngDataUrl(file);
  return {
    mediaType: supported ? file.type : "image/png",
    data: dataUrlBase64(previewUrl),
    previewUrl,
  };
}

/** 服务端内置斜杠命令（消息路由匹配），与技能一起参与 / 补全 */
type Suggestion = SkillInfo & { builtin?: boolean };

/** @ 补全条目：文件与符号两类（共用服务端索引缓存） */
type MentionItem =
  | { type: "file"; path: string }
  | { type: "symbol"; name: string; kind: string; path: string; line: number };

/** 索引状态："unavailable" 表示索引未建/未启用，已回退实时文件搜索 */
type MentionIndexStatus = "fresh" | "stale" | "building" | "missing" | "unavailable";

/** 符号条目选择后插入 `@路径:行号`，与 extractAttachmentPaths 的 `:行号` 剥离约定一致 */
function mentionInsertPath(item: MentionItem): string {
  return item.type === "symbol" ? `${item.path}:${item.line}` : item.path;
}

/**
 * @ 补全数据源：优先索引缓存（文件清单 + 符号），索引端点 409/501 时回退
 * complete-path 实时 glob。符号查询失败只丢符号条目，不影响文件结果。
 */
async function loadMentionItems(sessionId: string, q: string): Promise<{ items: MentionItem[]; indexStatus: MentionIndexStatus }> {
  try {
    const filesRes = await api.workspaceFiles(sessionId, q);
    let symbolItems: MentionItem[] = [];
    try {
      const symbolsRes = await api.workspaceSymbols(sessionId, q);
      symbolItems = symbolsRes.symbols.map((symbol) => ({ type: "symbol", name: symbol.name, kind: symbol.kind, path: symbol.path, line: symbol.startLine }));
    } catch {
      // 符号索引不可用/查询失败：只降级掉符号条目
    }
    // 槽位分配：符号优先完整保留，文件让出剩余槽位（files+symbols 合计不超过弹层上限 20）
    const room = Math.max(0, 20 - symbolItems.length);
    const items: MentionItem[] = [
      ...filesRes.files.slice(0, room).map((file): MentionItem => ({ type: "file", path: file.path })),
      ...symbolItems,
    ];
    return { items, indexStatus: filesRes.indexStatus };
  } catch (error) {
    if (error instanceof ApiError && (error.status === 409 || error.status === 501)) {
      const fallback = await api.completePath(sessionId, q);
      return { items: fallback.matches.map((match) => ({ type: "file", path: match.path })), indexStatus: "unavailable" };
    }
    throw error;
  }
}

/**
 * 输入区（功能对等旧 components/Composer.tsx，数据全部自取）：
 * props 仅跨组件契约 ComposerProps；草稿/附件按会话隔离于 drafts store，
 * 模型/技能/扩展走 react-query，sendKey 走 prefs-store，提示走 ui.notify。
 * ChatView 发送时经 getDraft/getAttachments 取内容，成功后调 clearComposerState。
 */
export function Composer({ session, running, onSend, onConfig, editingMessage, onCancelEdit }: ComposerProps): ReactElement {
  const { t } = useI18n();
  const [draft, setDraft] = useDraft(session.id);
  const [attachments, setAttachments] = useAttachments(session.id);
  const sendKey = useSendKey();
  const modelsQuery = useModelsQuery();
  const providersQuery = useProvidersQuery();
  const skillsQuery = useSkillsQuery(session.id);
  const extensionsQuery = useExtensionsQuery();
  const models = modelsQuery.data ?? [];
  const providers = providersQuery.data ?? [];
  const skills = useMemo(() => skillsQuery.data?.skills ?? [], [skillsQuery.data]);
  // 模型目录未返回时不把未知图片能力误判成不支持（仅用于 PDF 转图前的等待提示）
  const imageCapabilitiesReady = !modelsQuery.isPending;
  const currentModel = models.find((item) => item.provider === session.provider && item.id === session.model);
  const pdfToImageStatus: PdfToImageStatus = extensionsQuery.isPending ? "loading" : extensionsQuery.isError ? "unavailable" : "ready";
  const pdfToImageExtension = extensionsQuery.data?.find((extension) => extension.id === "pdf-to-image");
  const pdfToImageEnabled = pdfToImageExtension?.enabled === true;
  // 视觉工具扩展启用且配置了视觉模型时，主模型不支持视觉也允许添加图片：
  // 扩展会把图片描述为文字注入主模型上下文。
  const visionToolsExtension = extensionsQuery.data?.find((extension) => extension.id === "vision-tools");
  const visionBridgeActive = visionToolsExtension?.enabled === true
    && typeof visionToolsExtension.config?.model === "string"
    && visionToolsExtension.config.model.trim() !== "";
  const supportsImages = (currentModel?.capabilities.modalities?.includes("image") ?? false) || visionBridgeActive;
  const history = useMemo(() => deriveInputHistory(session.messages), [session.messages]);
  const notify = useCallback((message: string, kind: NoticeKind = "info"): void => ui.notify(message, kind), []);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const draftRef = useRef(draft);
  const attachmentsRef = useRef(attachments);
  const attachmentQueueRef = useRef(Promise.resolve());
  const pdfJobsRef = useRef(0);
  // 任务比渲染长寿：绑定会话身份，A 会话发起的上传/转图不会在切到 B 后写 B 的 React 状态。
  const taskSessionRef = useRef<AttachmentTask>({ sessionId: session.id, generation: 0 });
  if (taskSessionRef.current.sessionId !== session.id) {
    taskSessionRef.current = { sessionId: session.id, generation: taskSessionRef.current.generation + 1 };
    attachmentQueueRef.current = Promise.resolve();
    pdfJobsRef.current = 0;
    // 附件按会话隔离在 store 中，新会话的清单即当前值，同步重挂 ref
    attachmentsRef.current = attachments;
  }
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(0);
  const [pdfJobs, setPdfJobs] = useState(0);
  const [pdfProgress, setPdfProgress] = useState<PdfProgress | null>(null);
  const [queuedBehavior, setQueuedBehavior] = useState<"steer" | "follow_up">("steer");
  // 移动端输入栏折叠：默认完整；点输入框右侧箭头折叠为只剩输入框（隐藏提示/工具栏），点输入框（聚焦）恢复。
  // 仅移动端生效，桌面端不受影响（isMobile 恒 false 时折叠不启用）。
  const isMobile = useMediaQuery(MOBILE_BREAKPOINT);
  const [folded, setFolded] = useState(false);
  // 输入历史回查：null = 未在回查；进入回查时把当前草稿暂存，回查到底（最新之后）恢复
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const historyStashRef = useRef("");
  // Ctrl+P 模型循环：提示文本短暂显示后由定时器移除；cycleBase 记录上次循环目标，
  // 使配置生效前连续按 Ctrl+P 仍能按列表顺序前进（外部改模型时以会话值为准并清空）
  const [modelCycleHint, setModelCycleHint] = useState<string | null>(null);
  const modelCycleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cycleBaseRef = useRef<{ provider: string; model: string } | null>(null);
  // PDF 提示可关闭：签名含扩展状态/启用位，状态变化后签名不同，提示重新出现
  const pdfHintSignature = `${pdfToImageStatus}.${pdfToImageEnabled ? "enabled" : "disabled"}`;
  const [pdfHintDismissed, setPdfHintDismissed] = useState<string | null>(() => {
    try {
      return window.localStorage.getItem("owc.pdf-hint-dismissed");
    } catch {
      return null;
    }
  });
  const dismissPdfHint = (): void => {
    setPdfHintDismissed(pdfHintSignature);
    try {
      window.localStorage.setItem("owc.pdf-hint-dismissed", pdfHintSignature);
    } catch {
      // 持久化失败不影响使用
    }
  };

  useEffect(() => () => clearTimeout(modelCycleTimerRef.current), []);
  useEffect(() => { draftRef.current = draft; }, [draft]);
  useEffect(() => { attachmentsRef.current = attachments; }, [attachments]);
  useEffect(() => {
    setPdfJobs(0);
    setPdfProgress(null);
    // 会话切换：历史属于旧会话，退出回查状态
    setHistoryIndex(null);
  }, [session.id]);

  const isCurrentTask = useCallback((task: AttachmentTask): boolean => (
    taskSessionRef.current.sessionId === task.sessionId
    && taskSessionRef.current.generation === task.generation
  ), []);
  const currentTask = (): AttachmentTask => ({ ...taskSessionRef.current });
  const notifyTask = (task: AttachmentTask, message: string, kind: NoticeKind = "info"): void => {
    if (isCurrentTask(task)) notify(message, kind);
  };
  const updatePdfProgress = (task: AttachmentTask, progress: PdfProgress): void => {
    if (isCurrentTask(task)) setPdfProgress(progress);
  };
  const processingPdf = pdfJobs > 0;
  const uploadingFiles = attachments.filter((attachment) => isPendingFile(attachment) && attachment.status === "uploading").length;
  const failedFiles = attachments.filter((attachment) => isPendingFile(attachment) && attachment.status === "error").length;
  const processingAttachments = processingPdf || uploadingFiles > 0;
  const hasUnreadyAttachments = processingPdf || attachments.some((attachment) => isPendingFile(attachment) && attachment.status !== "ready");
  const writeDraft = useCallback((value: string): void => {
    draftRef.current = value;
    setDraft(value);
  }, [setDraft]);

  // 随内容自动增高，上限由 CSS max-height 控制；达到 max-height 出现真实溢出后才放开滚动
  useAutosizeTextarea(textareaRef, draft);

  // 输入 /前缀 时呼出技能补全；Esc 暂时关闭，内容变化后重新打开
  const command = draft.match(/^\/([\w-]*)$/);
  const slashActive = command !== null && !dismissed;
  const builtinCommands: Suggestion[] = [
    { name: "clear", description: t("清空上下文（历史保留，可回滚）", "Clear context (retain history; reversible)"), source: "global", builtin: true },
    { name: "compact", description: t("压缩上下文（/compact tools 为规则压缩）", "Compact context (/compact tools uses rule-based compaction)"), source: "global", builtin: true },
    { name: "init", description: t("分析代码库并生成/更新 AGENTS.md", "Analyze the codebase and generate/update AGENTS.md"), source: "global", builtin: true },
    { name: "help", description: t("打开快捷键与命令速查", "Open the keyboard shortcuts and commands reference"), source: "global", builtin: true },
  ];
  const suggestions: Suggestion[] = command && !dismissed
    ? [...builtinCommands, ...skills].filter((skill) => skill.name.toLowerCase().startsWith(command[1]!.toLowerCase()))
    : [];
  const popupOpen = slashActive;
  const hasSuggestions = suggestions.length > 0;
  useEffect(() => {
    setDismissed(false);
    setActive(0);
  }, [draft]);

  // @文件引用补全：检测光标前 `@<partial>`，防抖 200ms 查询（优先索引缓存，409/501 回退 complete-path）
  const [mentionPartial, setMentionPartial] = useState<string | null>(null);
  const [mentionItems, setMentionItems] = useState<MentionItem[]>([]);
  // 索引状态非 fresh 时在弹层顶部给一行提示；null=尚未返回
  const [mentionIndexStatus, setMentionIndexStatus] = useState<MentionIndexStatus | null>(null);
  const [mentionActive, setMentionActive] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [mentionFailed, setMentionFailed] = useState(false);
  // Esc 关闭后，draft 内容变化才重新打开（避免方向键移动光标反复触发）
  useEffect(() => { setMentionDismissed(false); }, [draft]);

  const updateMentionFromValue = useCallback((value: string, cursor: number, wasDismissed: boolean): void => {
    if (wasDismissed) { setMentionPartial(null); return; }
    const before = value.slice(0, cursor);
    const match = before.match(/@([^\s@]*)$/);
    if (!match) { setMentionPartial(null); return; }
    const atIdx = before.length - match[0].length;
    // @ 必须在空白或行首之后（避免匹配 a@b 邮箱形态）
    if (atIdx > 0) {
      const prev = before[atIdx - 1];
      if (prev && !/\s/.test(prev)) { setMentionPartial(null); return; }
    }
    setMentionPartial(match[1] ?? "");
    setMentionActive(0);
  }, []);

  // 防抖调 loadMentionItems；partial 为空（仅 @ 无字符）不调 API
  useEffect(() => {
    if (mentionPartial === null || mentionPartial === "") {
      setMentionItems([]);
      setMentionIndexStatus(null);
      setMentionFailed(false);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      loadMentionItems(session.id, mentionPartial)
        .then((res) => { if (!cancelled) { setMentionItems(res.items.slice(0, MENTION_MAX_ITEMS)); setMentionIndexStatus(res.indexStatus); setMentionFailed(false); } })
        .catch(() => { if (!cancelled) { setMentionItems([]); setMentionIndexStatus(null); setMentionFailed(true); } });
    }, 200);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [mentionPartial, session.id]);

  const mentionOpen = !mentionDismissed && mentionPartial !== null && mentionPartial !== "";
  const mentionHasMatches = mentionItems.length > 0;

  // 方向键移动激活项时滚动保持可见（仅弹层打开时执行）
  useEffect(() => {
    if (mentionOpen && mentionHasMatches) {
      document.getElementById(`mention-option-${mentionActive}`)?.scrollIntoView({ block: "nearest" });
    }
  }, [mentionActive, mentionOpen, mentionHasMatches]);
  useEffect(() => {
    if (popupOpen && hasSuggestions) {
      document.getElementById(`skill-option-${active}`)?.scrollIntoView({ block: "nearest" });
    }
  }, [active, popupOpen, hasSuggestions]);

  const insertMention = useCallback((item: MentionItem): void => {
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, cursor);
    const after = draft.slice(cursor);
    const match = before.match(/@([^\s@]*)$/);
    if (!match) return;
    const startIdx = before.length - match[0].length;
    const replacement = `@${mentionInsertPath(item)} `;
    const next = draft.slice(0, startIdx) + replacement + after;
    writeDraft(next);
    setMentionPartial(null);
    setMentionItems([]);
    setMentionDismissed(false);
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (node) {
        const pos = startIdx + replacement.length;
        node.selectionStart = pos;
        node.selectionEnd = pos;
        node.focus();
      }
    });
  }, [draft, writeDraft]);

  const removeMention = (filePath: string): void => {
    const token = `@${filePath}`;
    const idx = draft.indexOf(token);
    if (idx < 0) return;
    let end = idx + token.length;
    // 草稿里可能带符号补全插入的 :行号 后缀，一并移除
    const suffix = draft.slice(end).match(/^:\d+/);
    if (suffix) end += suffix[0].length;
    if (draft[end] === " ") end += 1;
    writeDraft(draft.slice(0, idx) + draft.slice(end));
  };

  const mentionedPaths = extractAttachmentPaths(draft);

  const syncMention = (node: HTMLTextAreaElement): void => {
    updateMentionFromValue(node.value, node.selectionStart ?? node.value.length, mentionDismissed);
  };

  const pick = (skill: SkillInfo): void => {
    writeDraft(`/${skill.name} `);
    textareaRef.current?.focus();
  };

  const imageCount = (items: PendingAttachment[]): number => items.filter((item) => !isPendingFile(item)).length;

  const appendAttachments = (images: PendingImage[], task: AttachmentTask): number => {
    if (!isCurrentTask(task)) return 0;
    const room = Math.max(0, MAX_ATTACHMENTS - imageCount(attachmentsRef.current));
    const accepted = images.map((image, index) => ({ ...image, kind: "image" as const, id: `image-${Date.now().toString(36)}-${index}-${Math.random().toString(36).slice(2, 6)}` })).slice(0, room);
    if (accepted.length === 0) return 0;
    // 先保留槽位，避免 PDF 和普通图片的异步读取互相超出上限。
    // ref 只在 updater 外提交这一次：StrictMode 双调 updater 时内部写 ref 会导致重复追加。
    attachmentsRef.current = [...attachmentsRef.current, ...accepted];
    setAttachments((prev) => {
      // updater 必须保持纯函数；会话已切换时不再追加（任务守卫挡掉陈旧提交）
      if (!isCurrentTask(task)) return prev;
      const next = accepted.slice(0, Math.max(0, MAX_ATTACHMENTS - imageCount(prev)));
      return next.length > 0 ? [...prev, ...next] : prev;
    });
    return accepted.length;
  };

  const remainingAttachmentSlots = (task: AttachmentTask): number => (
    isCurrentTask(task) ? Math.max(0, MAX_ATTACHMENTS - imageCount(attachmentsRef.current)) : 0
  );

  const addPdfFallbackCard = (file: File, path: string, task: AttachmentTask): boolean => {
    if (!isCurrentTask(task)) return false;
    const added = addUploadedFile(task.sessionId, file, path);
    if (!added) notifyTask(task, t(`最多附带 ${MAX_PENDING_FILES} 个文件`, `You can attach up to ${MAX_PENDING_FILES} files`), "error");
    return added;
  };

  const addFileAttachment = (file: File, task: AttachmentTask): boolean => {
    if (!isCurrentTask(task)) return false;
    const result = enqueueFileUpload(task.sessionId, file);
    if (!result.ok) {
      notifyTask(task, t(`最多附带 ${MAX_PENDING_FILES} 个文件`, `You can attach up to ${MAX_PENDING_FILES} files`), "error");
      return false;
    }
    return true;
  };

  const convertPdf = async (file: File, path: string, room: number, task: AttachmentTask): Promise<void> => {
    updatePdfProgress(task, { stage: "converting", completed: 0, total: room });
    try {
      // 仅在官方扩展启用且用户实际添加 PDF 时加载 PDF.js/worker。
      const { renderPdfToImages } = await import("../lib/pdf-to-images");
      if (!isCurrentTask(task)) return;
      const result = await renderPdfToImages(file, pdfRenderOptions(pdfToImageExtension?.config ?? {}, room), (progress) => updatePdfProgress(task, { stage: "converting", ...progress }));
      if (!isCurrentTask(task)) return;
      const added = appendAttachments(result.images, task);
      if (result.truncated || added < result.images.length) {
        const total = result.totalPages > 0 ? `/${result.totalPages}` : "";
        notifyTask(task, t(
          `PDF「${file.name || "文档"}」仅转换前 ${added}${total} 页（附件最多 ${MAX_ATTACHMENTS} 张）`,
          `Only the first ${added}${total} pages of “${file.name || "PDF"}” were converted (up to ${MAX_ATTACHMENTS} attachments).`,
        ));
      }
    } catch (error) {
      if (!isCurrentTask(task)) return;
      addPdfFallbackCard(file, path, task);
      const detail = error instanceof Error && error.message ? `：${error.message}` : "";
      const englishDetail = error instanceof Error && error.message ? `: ${error.message}` : "";
      notifyTask(task, t(
        `PDF「${file.name || "文档"}」转换失败${detail}；已作为文件附件添加。`,
        `Could not convert PDF “${file.name || "PDF"}”${englishDetail}; added it as a file attachment instead.`,
      ), "error");
    }
  };

  const uploadPdf = async (file: File, task: AttachmentTask): Promise<string | undefined> => {
    updatePdfProgress(task, { stage: "uploading", fileName: file.name || "PDF" });
    try {
      const uploaded = await api.uploadPdf(task.sessionId, file);
      if (!isCurrentTask(task)) return undefined;
      if (!uploaded.path) throw new Error("Server did not return a workspace path");
      return uploaded.path;
    } catch (error) {
      if (!isCurrentTask(task)) return undefined;
      const detail = error instanceof Error && error.message ? `：${error.message}` : "";
      const englishDetail = error instanceof Error && error.message ? `: ${error.message}` : "";
      notifyTask(task, t(
        `PDF「${file.name || "文档"}」保存到工作区失败${detail}`,
        `Could not save PDF “${file.name || "PDF"}” to the workspace${englishDetail}`,
      ), "error");
      return undefined;
    }
  };

  const processPdf = async (file: File, task: AttachmentTask): Promise<void> => {
    // 不论扩展开关，先把用户选择的 PDF 保存到当前会话工作区，避免依赖浏览器不可用的本机路径。
    const path = await uploadPdf(file, task);
    if (!path || !isCurrentTask(task)) return;
    if (!pdfToImageEnabled) {
      addPdfFallbackCard(file, path, task);
      notifyTask(task, t(
        `PDF 已保存到工作区「${path}」；PDF 转图片扩展未启用，已作为文件附件添加。`,
        `PDF was saved to “${path}”. The PDF-to-image extension is disabled, so it was added as a file attachment.`,
      ));
      return;
    }
    if (!supportsImages) {
      addPdfFallbackCard(file, path, task);
      notifyTask(task, t(
        `PDF 已保存到工作区「${path}」，但当前模型不支持图片输入，已作为文件附件添加。`,
        `PDF was saved to “${path}”, but the current model does not support image input, so it was added as a file attachment.`,
      ));
      return;
    }
    const room = remainingAttachmentSlots(task);
    if (room <= 0) {
      addPdfFallbackCard(file, path, task);
      notifyTask(task, t(
        `PDF 已保存到工作区「${path}」，但最多附带 ${MAX_ATTACHMENTS} 张图片，已作为文件附件添加。`,
        `PDF was saved to “${path}”, but the ${MAX_ATTACHMENTS}-image attachment limit leaves no room to convert it, so it was added as a file attachment.`,
      ));
      return;
    }
    await convertPdf(file, path, room, task);
  };

  const addFiles = (files: File[]): void => {
    let pdfAvailabilityNoticeShown = false;
    let pdfSizeNoticeShown = false;
    const attachmentFiles = files.filter((file) => {
      if (!isImage(file) && !isPdf(file)) {
        if (file.size > MAX_FILE_BYTES) {
          notify(t(`文件「${file.name || "附件"}」超过 ${toMB(MAX_FILE_BYTES)}MB 限制`, `File “${file.name || "attachment"}” exceeds the ${toMB(MAX_FILE_BYTES)} MB limit`), "error");
          return false;
        }
        return true;
      }
      if (!isPdf(file)) return true;
      if (file.size > MAX_PDF_UPLOAD_BYTES) {
        if (!pdfSizeNoticeShown) {
          notify(t(`PDF 超过 ${toMB(MAX_PDF_UPLOAD_BYTES)}MB 限制，未开始上传`, `The PDF exceeds the ${toMB(MAX_PDF_UPLOAD_BYTES)} MB limit and was not uploaded.`), "error");
          pdfSizeNoticeShown = true;
        }
        return false;
      }
      if (pdfToImageStatus !== "ready") {
        if (!pdfAvailabilityNoticeShown) {
          notify(t(
            pdfToImageStatus === "loading" ? "正在读取 PDF 扩展状态，请稍候再添加 PDF" : "无法读取 PDF 扩展状态，暂不能添加 PDF",
            pdfToImageStatus === "loading" ? "PDF extension status is still loading. Please try adding the PDF again shortly." : "PDF extension status is unavailable, so PDFs cannot be added yet.",
          ), "error");
          pdfAvailabilityNoticeShown = true;
        }
        return false;
      }
      if (pdfToImageEnabled && !imageCapabilitiesReady) {
        if (!pdfAvailabilityNoticeShown) {
          notify(t("正在读取当前模型的图片能力，请稍候再添加 PDF", "The current model's image capability is still loading. Please try adding the PDF again shortly."), "error");
          pdfAvailabilityNoticeShown = true;
        }
        return false;
      }
      return true;
    });
    if (attachmentFiles.length === 0) return;
    const task = currentTask();
    const hasPdf = attachmentFiles.some(isPdf);
    if (hasPdf) {
      pdfJobsRef.current += 1;
      setPdfJobs(pdfJobsRef.current);
      updatePdfProgress(task, { stage: "uploading", fileName: "" });
    }

    attachmentQueueRef.current = attachmentQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        if (!isCurrentTask(task)) return;
        for (const file of attachmentFiles) {
          if (!isCurrentTask(task)) return;
          if (isPdf(file)) {
            await processPdf(file, task);
            continue;
          }
          if (!isImage(file)) {
            addFileAttachment(file, task);
            continue;
          }
          if (!supportsImages) {
            notifyTask(task, t("当前模型不支持图片输入", "The current model does not support image input"), "error");
            continue;
          }
          const room = remainingAttachmentSlots(task);
          if (room <= 0) {
            notifyTask(task, t(`最多附带 ${MAX_ATTACHMENTS} 张图片`, `You can attach up to ${MAX_ATTACHMENTS} images`), "error");
            break;
          }
          if (!file.type.startsWith("image/")) {
            notifyTask(task, t(`仅支持图片文件（${file.type || "未知类型"}）`, `Only image files are supported (${file.type || "unknown type"})`), "error");
            continue;
          }
          if (file.size > MAX_IMAGE_BYTES) {
            notifyTask(task, t(`图片「${file.name || "剪贴板图片"}」超过 ${toMB(MAX_IMAGE_BYTES)}MB 限制`, `Image “${file.name || "clipboard image"}” exceeds the ${toMB(MAX_IMAGE_BYTES)} MB limit`), "error");
            continue;
          }
          try {
            const image = await readImage(file);
            if (!isCurrentTask(task)) return;
            appendAttachments([image], task);
          } catch {
            notifyTask(task, t(`无法读取图片「${file.name || "剪贴板图片"}」`, `Could not read image “${file.name || "clipboard image"}”`), "error");
          }
        }
      })
      .finally(() => {
        if (!hasPdf || !isCurrentTask(task)) return;
        pdfJobsRef.current = Math.max(0, pdfJobsRef.current - 1);
        setPdfJobs(pdfJobsRef.current);
        if (pdfJobsRef.current === 0) setPdfProgress(null);
      });
  };

  const insertDraftAtSelection = (value: string, addWhitespaceAtBoundaries = false): void => {
    if (!value) return;
    const currentDraft = draftRef.current;
    const el = textareaRef.current;
    const start = el?.selectionStart ?? currentDraft.length;
    const end = el?.selectionEnd ?? start;
    const before = currentDraft.slice(0, start);
    const after = currentDraft.slice(end);
    const prefix = addWhitespaceAtBoundaries && before && !/\s$/.test(before) ? " " : "";
    const suffix = addWhitespaceAtBoundaries && after && !/^\s/.test(after) ? " " : "";
    const inserted = `${prefix}${value}${suffix}`;
    const next = before + inserted + after;
    writeDraft(next);
    updateMentionFromValue(next, before.length + inserted.length, mentionDismissed);
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (node) {
        const pos = before.length + inserted.length;
        node.selectionStart = pos;
        node.selectionEnd = pos;
        node.focus();
      }
    });
  };

  const onPaste = (event: ReactClipboardEvent): void => {
    const files = clipboardFiles(event);
    if (files.length === 0) return;
    event.preventDefault();
    addFiles(files);
    // 剪贴板常同时携带文本（路径/说明），插入光标处而非静默丢弃
    const text = event.clipboardData?.getData("text") ?? "";
    insertDraftAtSelection(text);
  };

  const onDrop = (event: ReactDragEvent): void => {
    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length === 0) return;
    event.preventDefault();
    addFiles(files);
  };

  // 发送（behavior 由 running 推导：运行中按用户选择的 steer/follow_up，否则 start）
  const submit = useCallback((): void => {
    setHistoryIndex(null);
    onSend(running ? queuedBehavior : "start");
  }, [onSend, running, queuedBehavior]);

  const selectableModels = models.filter((item) => providers.includes(item.provider) && item.capabilities.decision !== true);
  const selectedModel = selectableModels.find((item) => item.provider === session.provider && item.id === session.model) ?? currentModel;
  const supportedThinking = selectedModel?.capabilities.thinking ?? [];
  const declaredEfforts = selectedModel?.capabilities.effort ?? [];
  // 未声明（两数组均空）= 默认声明一套档位兜底（不含 minimal/ultra；ultra 仅当模型目录显式声明后出现）。
  const thinkingUndeclared = supportedThinking.length === 0 && declaredEfforts.length === 0;
  // 强度分段控件是否显示：已声明 effort 子集，或对思考毫无声明（用默认档兜底）。
  // 仅声明思考开关（thinking 非空但 effort 空，如 deepseek-reasoner）→ 不显示强度分段控件。
  const showEffortSlider = declaredEfforts.length > 0 || thinkingUndeclared;
  // 已声明档位按强度规范序重排（声明顺序可能乱序，分段按钮必须 默认→低→…→对应档 递增）
  const effortLevels = declaredEfforts.length > 0
    ? EFFORT_ALL.filter((tier) => (declaredEfforts as readonly string[]).includes(tier))
    : EFFORT_DEFAULT_ALL;
  const hasActiveThinkingMode = supportedThinking.some((mode) => mode !== "disabled");
  const thinkingControlSupported = thinkingUndeclared || hasActiveThinkingMode || declaredEfforts.length > 0;
  const currentEffort = session.effort && effortLevels.includes(session.effort) ? session.effort : undefined;
  const serviceTiers = selectedModel?.capabilities.serviceTiers ?? [];
  const reasoningModes = selectedModel?.capabilities.reasoningModes ?? [];
  const currentServiceTier = session.serviceTier && serviceTiers.includes(session.serviceTier) ? session.serviceTier : undefined;
  const currentReasoningMode = session.reasoningMode && reasoningModes.includes(session.reasoningMode) ? session.reasoningMode : undefined;
  const persistentReasoning = session.persistentReasoning === true && selectedModel?.capabilities.persistentReasoning === true;
  const thinkingOn = thinkingControlSupported && Boolean(
    (session.thinking && session.thinking !== "disabled" && (supportedThinking.length === 0 || supportedThinking.includes(session.thinking)))
    || currentEffort,
  );
  // effort_only 型（官方 OpenAI gpt/o 系、kimi-k3 等）：无 thinking 字段语义，开关只有
  // 「关闭 / 启用」二元表达——启用即下发声明档位中位值的默认 effort（不带 thinking 字段，
  // 服务端只按 effort 分发，避免 thinking:"enabled" 与服务端语义相左）
  const effortOnly = selectedModel?.capabilities.thinkingStyle === "effort_only";
  const defaultEffortTier = effortLevels[Math.floor(effortLevels.length / 2)] ?? "medium";
  // 滑块左端点（默认）与开关 on 的无 effort 取值：优先 enabled，只声明 adaptive 时用 adaptive；
  // effort_only 型改为默认档 effort
  const defaultOnValue = effortOnly
    ? `effort:${defaultEffortTier}`
    : supportedThinking.includes("adaptive") && !supportedThinking.includes("enabled")
      ? "mode:adaptive"
      : "mode:enabled";
  const thinkingBadge: [string, string] = persistentReasoning
    ? ["24h", "24h"]
    : !thinkingOn
      ? THINKING_LABEL.disabled!
      : currentEffort
        ? (EFFORT_LABEL[currentEffort] ?? [currentEffort, currentEffort])
        : THINKING_LABEL.enabled!;
  const selectionUnavailable = session.provider !== "" && !selectableModels.some((item) => item.provider === session.provider && item.id === session.model);

  /**
   * 模型/思考档切换的瞬时提示（复用循环切换的提示条）。运行中热切不会打断在途的 provider
   * 请求，主循环下一 turn 才现读新配置，因此提示里点明「下一轮生效」。
   */
  const flashModelHint = (text: string): void => {
    clearTimeout(modelCycleTimerRef.current);
    setModelCycleHint(running ? t(`${text}（下一轮生效）`, `${text} — applies from the next turn`) : text);
    modelCycleTimerRef.current = setTimeout(() => setModelCycleHint(null), running ? 3000 : 2000);
  };

  /** 模型弹层选择：目标模型不支持当前 thinking/effort 时在同一请求中清除。 */
  const selectModel = (next: ModelProfile): void => {
    recordRecentModel(next.provider, next.id);
    const config: Record<string, unknown> = { provider: next.provider, model: next.id };
    if (session.thinking && next.capabilities.thinking.length > 0 && !next.capabilities.thinking.includes(session.thinking)) config.thinking = null;
    if (session.effort && next.capabilities.effort.length > 0 && !next.capabilities.effort.includes(session.effort)) config.effort = null;
    if (session.serviceTier && !(next.capabilities.serviceTiers ?? []).includes(session.serviceTier)) config.serviceTier = null;
    if (session.reasoningMode && !(next.capabilities.reasoningModes ?? []).includes(session.reasoningMode)) config.reasoningMode = null;
    if (session.persistentReasoning && next.capabilities.persistentReasoning !== true) config.persistentReasoning = null;
    onConfig(config);
    flashModelHint(t(`已切换模型：${next.id}【${next.provider}】`, `Switched model: ${next.id} (${next.provider})`));
  };

  /** 思考弹层选择：value 形态 mode:<adaptive|enabled|disabled> / effort:<tier> / default。 */
  const applyThinkingChoice = (choice: string): void => {
    if (choice === "default" || choice === "mode:disabled") {
      onConfig({ thinking: null, effort: null });
      return;
    }
    if (choice.startsWith("mode:")) {
      if (effortOnly) {
        // effort_only：启用思考 = 下发默认档 effort（无 thinking 字段），关闭走 default 分支
        onConfig({ thinking: null, effort: defaultEffortTier });
        return;
      }
      onConfig({ thinking: choice.slice("mode:".length), effort: null });
      return;
    }
    const effort = choice.slice("effort:".length);
    // effort_only 型选择具体档位同样不带 thinking 字段（服务端只按 effort 分发）
    const activeThinking = effortOnly
      ? null
      : session.thinking !== "disabled" && session.thinking && supportedThinking.includes(session.thinking)
        ? session.thinking
        : supportedThinking.includes("enabled")
          ? "enabled"
          : supportedThinking.includes("adaptive")
            ? "adaptive"
            : null;
    onConfig({ thinking: activeThinking, effort });
  };

  /**
   * 思考档入口：空闲时静默（避免滑块拖动刷提示），运行中给出「下一轮生效」提示
   * （热切不打断在途请求，主循环下一 turn 现读会话 thinking/effort）。
   */
  const selectThinking = (choice: string): void => {
    if (persistentReasoning) return;
    applyThinkingChoice(choice);
    if (running) flashModelHint(t("已更新思考档", "Thinking updated"));
  };

  const selectServiceTier = (value: string | null): void => {
    onConfig({ serviceTier: value });
    if (running) flashModelHint(t("已更新服务层级", "Service tier updated"));
  };

  const selectReasoningMode = (value: "standard" | "pro" | null): void => {
    onConfig({ reasoningMode: value });
    if (running) flashModelHint(t("已更新推理模式", "Reasoning mode updated"));
  };

  const togglePersistentReasoning = (checked: boolean): void => {
    // 持续思考与 effort / Pro mode 互斥（库 wire 约束）：打开时在同一请求清空。
    onConfig(checked
      ? { persistentReasoning: true, effort: null, reasoningMode: null }
      : { persistentReasoning: null });
    if (running) flashModelHint(t(checked ? "已启用持续思考（24h，下一轮生效）" : "已关闭持续思考", checked ? "Persistent reasoning enabled (24h, next turn)" : "Persistent reasoning disabled"));
  };

  // 会话模型实际变化（下拉选择/会话切换/配置生效）时，循环基准回到会话值；
  // 配置生效前的重渲染（如提示文本更新）不清空基准，保证连续 Ctrl+P 按列表顺序前进
  const propsModelRef = useRef({ provider: session.provider, model: session.model });
  if (propsModelRef.current.provider !== session.provider || propsModelRef.current.model !== session.model) {
    propsModelRef.current = { provider: session.provider, model: session.model };
    cycleBaseRef.current = null;
  }

  /** Ctrl+P 在最近使用的模型间循环（pi-agent 风格）。返回 false 表示不拦截按键（列表不足 2 条）。 */
  const cycleModel = (): boolean => {
    const base = cycleBaseRef.current ?? { provider: session.provider, model: session.model };
    const next = nextRecentModel(base);
    if (!next) return false;
    cycleBaseRef.current = next;
    const profile = selectableModels.find((item) => item.provider === next.provider && item.id === next.model);
    const config: Record<string, unknown> = { provider: next.provider, model: next.model };
    // 与下拉切换一致：目标模型不支持当前 thinking/effort 时在同一请求中清除
    if (profile) {
      if (session.thinking && profile.capabilities.thinking.length > 0 && !profile.capabilities.thinking.includes(session.thinking)) config.thinking = null;
      if (session.effort && profile.capabilities.effort.length > 0 && !profile.capabilities.effort.includes(session.effort)) config.effort = null;
      if (session.serviceTier && !(profile.capabilities.serviceTiers ?? []).includes(session.serviceTier)) config.serviceTier = null;
      if (session.reasoningMode && !(profile.capabilities.reasoningModes ?? []).includes(session.reasoningMode)) config.reasoningMode = null;
      if (session.persistentReasoning && profile.capabilities.persistentReasoning !== true) config.persistentReasoning = null;
    }
    onConfig(config);
    flashModelHint(t(`已切换模型：${next.model}【${next.provider}】`, `Switched model: ${next.model} (${next.provider})`));
    return true;
  };

  /** 发送按钮语义：编辑重发 > `!` 直接运行 > 运行中入队/续跑 > 普通发送。 */
  const sendLabel = (): string => {
    if (editingMessage) return t("重发", "Resend");
    if (draft.trimStart().startsWith("!")) return t("运行", "Run");
    if (!running) return t("发送", "Send");
    return queuedBehavior === "follow_up" ? t("完成后续跑", "Run after") : t("加入队列", "Queue");
  };

  /** 输入框占位文案：运行中提示补充指令；空闲时按平台与发送键说明快捷键。 */
  const placeholderText = (): string => {
    if (running) return t("向正在执行的作业补充指令…", "Add instructions to the running job…");
    if (isMobile) return t("描述要完成的编码任务…（回车换行，点发送按钮发送，@ 引用文件）", "Describe a coding task… (Enter for a new line, tap send to submit, @ to reference files)");
    if (sendKey === "enter") return t("描述要完成的编码任务…（Enter 发送，Shift+Enter 换行，@ 引用文件）", "Describe a coding task… (Enter to send, Shift+Enter for a new line, @ to reference files)");
    return t("描述要完成的编码任务…（Ctrl+Enter 发送，Enter 换行，@ 引用文件）", "Describe a coding task… (Ctrl+Enter to send, Enter for a new line, @ to reference files)");
  };

  // 发送按钮（展开态 toolbar 内 / 移动端折叠态输入行内共用一份，避免语义分裂）
  const sendButton = (
    <button
      type="button"
      className="composer-send"
      disabled={!(draft.trim() || attachments.length > 0) || hasUnreadyAttachments}
      aria-label={sendLabel()}
      title={failedFiles > 0
        ? t("请先重试或移除上传失败的文件", "Retry or remove failed file uploads first")
        : hasUnreadyAttachments ? t("正在处理附件…", "Processing attachments…") : undefined}
      onClick={submit}
    >
      <Icon name="arrow-up" size={15} />
    </button>
  );

  return (
    <footer className="composer" onDrop={onDrop} onDragOver={(event) => event.preventDefault()}>
      <div className="composer-card">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          addFiles([...(event.target.files ?? [])]);
          event.target.value = "";
        }}
      />
      <AttachmentStrip
        attachments={attachments}
        onRemove={(attachment) => {
          if (isPendingFile(attachment)) {
            cancelFileUpload(attachment.id);
            void setAttachments((prev) => prev.filter((item) => !(isPendingFile(item) && item.id === attachment.id)));
            return;
          }
          void setAttachments((prev) => prev.filter((item) => item !== attachment));
        }}
        onRetry={(attachment) => retryFileUpload(session.id, attachment.id)}
      />
      {editingMessage && (
        <div className="composer-editing-banner" role="status">
          <Icon name="edit" size={12} />
          <span className="composer-editing-text">
            {t("正在编辑早前消息", "Editing an earlier message")}
            {editingMessage.hadAttachments ? t("（原消息的附件不会重发，仅发送文本）", " (attachments from the original message will not be resent; text only)") : ""}
          </span>
          <button type="button" className="btn small" onClick={onCancelEdit}>
            {t("取消", "Cancel")}
          </button>
        </div>
      )}
      <div className="composer-input">
        {popupOpen && (
          <ul id="skill-listbox" className="composer-popup skill-popup" role="listbox" aria-label={t("技能建议", "Skill suggestions")}>
            {hasSuggestions ? suggestions.map((skill, index) => (
              <li key={skill.name}>
                <button
                  type="button"
                  role="option"
                  id={`skill-option-${index}`}
                  aria-selected={index === active}
                  className={index === active ? "active" : ""}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    pick(skill);
                  }}
                >
                  <span className="skill-name">/{skill.name}</span>
                  <span className="skill-desc">{skill.description}</span>
                  <span className="skill-source">{skill.builtin ? t("内置", "Built-in") : skill.source === "project" ? t("项目", "Project") : t("全局", "Global")}</span>
                </button>
              </li>
            )) : (
              <li className="skill-empty"><span className="skill-desc">{t("无匹配命令（内置 /clear、/compact；技能在 skills/ 放 SKILL.md；按 Esc 关闭）", "No matching command (built-ins: /clear, /compact; place SKILL.md under skills/; press Esc to close)")}</span></li>
            )}
          </ul>
        )}
        {mentionOpen && (
          <ul id="mention-listbox" className="composer-popup mention-popup" role="listbox" aria-label={t("文件引用建议", "File reference suggestions")}>
            {mentionIndexStatus !== null && mentionIndexStatus !== "fresh" && (
              // 索引滞后/构建中/不可用（已回退实时搜索）的一行状态提示
              <li className="mention-status" aria-live="polite"><span>
                {mentionIndexStatus === "stale"
                  ? t("索引滞后：结果可能不是最新", "Index is stale: results may be outdated")
                  : mentionIndexStatus === "building"
                    ? t("索引构建中：结果可能不完整", "Index is building: results may be incomplete")
                    : t("索引未建或不可用：已回退实时文件搜索", "Index unavailable: fell back to live file search")}
              </span></li>
            )}
            {mentionHasMatches ? mentionItems.map((item, index) => (
              <li key={item.type === "symbol" ? `s:${item.path}:${item.line}:${item.name}` : `f:${item.path}`}>
                <button
                  type="button"
                  role="option"
                  id={`mention-option-${index}`}
                  aria-selected={index === mentionActive}
                  className={index === mentionActive ? "active" : ""}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    insertMention(item);
                  }}
                >
                  {item.type === "symbol" ? (
                    <>
                      <span className="mention-kind">{item.kind}</span>
                      <span className="mention-path">{item.name}</span>
                      <span className="mention-loc">{item.path}:{item.line}</span>
                    </>
                  ) : (
                    <>
                      <Icon name="file" size={11} />
                      <span className="mention-path">{item.path}</span>
                    </>
                  )}
                </button>
              </li>
            )) : (
              <li className="mention-empty"><span className="mention-path">{mentionFailed ? t("文件列表加载失败（继续输入重试，或按 Esc 关闭）", "Could not load files (keep typing to retry, or press Esc to close)") : t("无匹配文件（继续输入或按 Esc 关闭）", "No matching files (keep typing or press Esc to close)")}</span></li>
            )}
          </ul>
        )}
        <textarea
          ref={textareaRef}
          id="composer-input"
          rows={2}
          value={draft}
          aria-label={t("消息输入框；输入 @ 可引用工作区文件", "Message input; type @ to reference workspace files")}
          role="combobox"
          aria-expanded={mentionOpen || popupOpen}
          aria-controls={mentionOpen ? "mention-listbox" : popupOpen ? "skill-listbox" : undefined}
          aria-activedescendant={
            mentionOpen
              ? (mentionHasMatches ? `mention-option-${mentionActive}` : undefined)
              : popupOpen && hasSuggestions ? `skill-option-${active}` : undefined
          }
          aria-autocomplete="list"
          onChange={(event) => {
            // 用户编辑（非回查写入）即退出回查：当前文本成为新的编辑起点
            if (historyIndex !== null) setHistoryIndex(null);
            writeDraft(event.target.value);
            syncMention(event.target);
          }}
          onSelect={(event) => syncMention(event.currentTarget)}
          onClick={(event) => syncMention(event.currentTarget)}
          onKeyUp={(event) => syncMention(event.currentTarget)}
          enterKeyHint={!isMobile && sendKey === "enter" ? "send" : undefined}
          onPaste={onPaste}
          onKeyDown={(event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
            if (mentionOpen) {
              if (mentionHasMatches) {
                const count = mentionItems.length;
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setMentionActive((value) => (value + 1) % count);
                  return;
                }
                if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setMentionActive((value) => (value - 1 + count) % count);
                  return;
                }
              }
              // 补全打开期间 Enter/Tab 一律拦截：有匹配则选中；无匹配（防抖加载中或真空）则关闭补全，避免误发送半成品
              if (event.key === "Tab" || event.key === "Enter") {
                event.preventDefault();
                if (mentionHasMatches) {
                  insertMention(mentionItems[Math.min(mentionActive, mentionItems.length - 1)]!);
                } else {
                  setMentionDismissed(true);
                  setMentionPartial(null);
                }
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setMentionDismissed(true);
                setMentionPartial(null);
                return;
              }
            }
            if (popupOpen && hasSuggestions) {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActive((value) => (value + 1) % suggestions.length);
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setActive((value) => (value - 1 + suggestions.length) % suggestions.length);
                return;
              }
              if (event.key === "Tab" || event.key === "Enter") {
                event.preventDefault();
                pick(suggestions[Math.min(active, suggestions.length - 1)]!);
                return;
              }
            }
            if (popupOpen && (event.key === "Tab" || event.key === "Enter")) {
              // 无技能建议时同样拦截 Enter：关闭补全而非发送
              event.preventDefault();
              setDismissed(true);
              return;
            }
            if (popupOpen && event.key === "Escape") {
              event.preventDefault();
              setDismissed(true);
              return;
            }
            // 输入历史回查：光标在首行（或输入为空）且弹层已让行后，↑ 逐条回退、↓ 前进，
            // 回查到底（最新之后）恢复进入时暂存的草稿；修饰键组合与输入法组合中（CJK IME 用 ↑/↓ 选候选）不触发
            if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && !event.nativeEvent.isComposing) {
              if (event.key === "ArrowUp" && history.length > 0) {
                const node = event.currentTarget;
                const onFirstLine = historyIndex !== null || !node.value.slice(0, node.selectionStart ?? 0).includes("\n");
                if (onFirstLine) {
                  event.preventDefault();
                  if (historyIndex === null) historyStashRef.current = draftRef.current;
                  const next = Math.min((historyIndex ?? -1) + 1, history.length - 1);
                  if (next !== historyIndex) {
                    setHistoryIndex(next);
                    writeDraft(history[next]!);
                    requestAnimationFrame(() => {
                      const el = textareaRef.current;
                      if (el) { el.selectionStart = el.value.length; el.selectionEnd = el.value.length; }
                    });
                  }
                  return;
                }
              }
              if (event.key === "ArrowDown" && historyIndex !== null) {
                event.preventDefault();
                if (historyIndex === 0) {
                  setHistoryIndex(null);
                  writeDraft(historyStashRef.current);
                } else {
                  setHistoryIndex(historyIndex - 1);
                  writeDraft(history[historyIndex - 1]!);
                }
                requestAnimationFrame(() => {
                  const el = textareaRef.current;
                  if (el) { el.selectionStart = el.value.length; el.selectionEnd = el.value.length; }
                });
                return;
              }
            }
            // 编辑重发中 Esc 取消（补全弹层的 Esc 已在上方拦截返回，不冲突）
            if (editingMessage && event.key === "Escape") {
              event.preventDefault();
              onCancelEdit();
              return;
            }
            // Ctrl+P 在最近使用的模型间循环；输入法组合中忽略；列表不足 2 条时放行浏览器默认行为
            if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && (event.key === "p" || event.key === "P")) {
              if (event.nativeEvent.isComposing) return;
              if (cycleModel()) event.preventDefault();
              return;
            }
            // 输入法组合中的 Enter 不触发发送；发送键可在设置中切换。
            // 回车默认换行：桌面仅「Ctrl+Enter 发送」模式用 Ctrl/Cmd+Enter 发送；
            // 移动端键盘没有 Ctrl 键，回车一律换行，发送靠发送按钮（含折叠态）。
            if (event.nativeEvent.isComposing || event.key !== "Enter") return;
            const shouldSend = !isMobile && (sendKey === "enter"
              ? !event.shiftKey && !event.ctrlKey && !event.metaKey
              : event.ctrlKey || event.metaKey);
            if (shouldSend) {
              event.preventDefault();
              // PDF 处理中忽略提交（按钮同时禁用）
              if (!hasUnreadyAttachments) submit();
            }
          }}
          placeholder={placeholderText()}
        />
        {isMobile && (
          <button
            type="button"
            className="icon-btn composer-fold"
            aria-label={folded ? t("展开输入栏", "Expand composer") : t("折叠输入栏", "Collapse composer")}
            title={folded ? t("展开输入栏", "Expand composer") : t("折叠输入栏", "Collapse composer")}
            onClick={() => setFolded((value) => !value)}
          >
            <Icon name={folded ? "chevron-up" : "chevron-down"} size={14} />
          </button>
        )}
        {isMobile && folded && sendButton}
      </div>
      <MentionStrip paths={mentionedPaths} onRemove={removeMention} />
      {processingAttachments && (
        <div className="composer-conversion" role="status" aria-live="polite">
          {processingPdf
            ? (pdfProgress?.stage === "converting"
              ? t(`正在将 PDF 转为图片（${pdfProgress.completed}/${pdfProgress.total}）…`, `Converting PDF to images (${pdfProgress.completed}/${pdfProgress.total})…`)
              : t(`正在保存 PDF${pdfProgress?.fileName ? `「${pdfProgress.fileName}」` : ""}到工作区…`, `Saving PDF${pdfProgress?.fileName ? ` “${pdfProgress.fileName}”` : ""} to the workspace…`))
            : t(`正在上传文件（${uploadingFiles} 个）…`, `Uploading files (${uploadingFiles})…`)}
        </div>
      )}
      {(!isMobile || !folded) && (<>
      {pdfHintDismissed !== pdfHintSignature && (pdfToImageStatus !== "ready" ? (
        <div className="composer-hint">
          <span className="composer-hint-text">{t(
            pdfToImageStatus === "loading" ? "PDF 扩展状态加载中；图片可正常添加，PDF 请稍候重试。" : "PDF 扩展状态不可用；图片可正常添加，PDF 暂不能添加。",
            pdfToImageStatus === "loading" ? "PDF extension status is loading; images can still be added, but please retry PDFs shortly." : "PDF extension status is unavailable; images can still be added, but PDFs are unavailable for now.",
          )}</span>
          <button type="button" className="composer-hint-dismiss" aria-label={t("关闭提示", "Dismiss hint")} onClick={dismissPdfHint}><Icon name="x" size={12} /></button>
        </div>
      ) : pdfToImageEnabled ? (
        supportsImages && <div className="composer-hint">
          <span className="composer-hint-text">{t(`支持添加、粘贴或拖拽图片/PDF/任意文件（≤${MAX_ATTACHMENTS} 张图片，每张 ≤${toMB(MAX_IMAGE_BYTES)}MB；其他文件 ≤${MAX_PENDING_FILES} 个、每个 ≤${toMB(MAX_FILE_BYTES)}MB）；PDF 转为图片，其他文件以文件卡片上传并随消息发送；输入 @ 引用工作区文件`, `Add, paste, or drop images/PDFs/any files (up to ${MAX_ATTACHMENTS} images, ${toMB(MAX_IMAGE_BYTES)} MB each; up to ${MAX_PENDING_FILES} other files, ${toMB(MAX_FILE_BYTES)} MB each); PDFs convert to images, other files upload as file cards and are sent with the message; type @ to reference workspace files`)}</span>
          <button type="button" className="composer-hint-dismiss" aria-label={t("关闭提示", "Dismiss hint")} onClick={dismissPdfHint}><Icon name="x" size={12} /></button>
        </div>
      ) : (
        <div className="composer-hint">
          <span className="composer-hint-text">{t("PDF 转图片扩展未启用；PDF 会先保存到工作区，再插入其路径引用。", "The PDF-to-image extension is disabled; PDFs are saved to the workspace and inserted as path references.")}</span>
          <button type="button" className="composer-hint-dismiss" aria-label={t("关闭提示", "Dismiss hint")} onClick={dismissPdfHint}><Icon name="x" size={12} /></button>
        </div>
      ))}
      {modelCycleHint && (
        <div className="composer-hint composer-model-cycle" role="status">{modelCycleHint}</div>
      )}
      <div className="composer-toolbar" aria-label={t("会话配置", "Session configuration")}>
        <button
          type="button"
          className="icon-btn composer-attach"
          aria-label={t("添加图片、PDF 或文件", "Add images, PDFs, or files")}
          title={t("添加图片、PDF 或文件", "Add images, PDFs, or files")}
          onClick={() => fileInputRef.current?.click()}
        >
          <Icon name="paperclip" size={14} />
        </button>
        <span className="composer-permission">
          <PermissionModeMenu
            value={session.permissionMode ?? "ask"}
            onChange={(mode) => onConfig({ permissionMode: mode })}
          />
        </span>
        <AgentModeMenu
          agentMode={session.agentMode}
          swarmEnabled={session.swarmEnabled === true}
          disabled={running}
          onConfig={onConfig}
        />
        <span className="composer-menu-right">
          <ModelMenu
            current={{ provider: session.provider, model: session.model }}
            selectableModels={selectableModels}
            selectionUnavailable={selectionUnavailable}
            effortLevels={effortLevels}
            showEffortSlider={showEffortSlider}
            thinkingOn={thinkingOn}
            currentEffort={currentEffort}
            defaultOnValue={defaultOnValue}
            thinkingBadge={thinkingBadge}
            thinkingControlSupported={selectedModel === undefined || thinkingControlSupported}
            currentServiceTier={currentServiceTier}
            currentReasoningMode={currentReasoningMode}
            persistentReasoning={persistentReasoning}
            onSelectModel={selectModel}
            onSelectThinking={selectThinking}
            onSelectServiceTier={selectServiceTier}
            onSelectReasoningMode={selectReasoningMode}
            onTogglePersistentReasoning={togglePersistentReasoning}
            capabilities={selectedModel?.capabilities}
            onOpenModelSettings={() => ui.openSettings("models")}
          />
        </span>
        {/* 弹性间隙：桌面宽屏把运行队列/发送推到右端；窄屏折叠（display:none），发送 margin-left:auto 靠右 */}
        <span className="composer-toolbar-spacer" />
        {/* 运行中行为选择（steer/follow_up）：分段单选，直接点选无需弹层 */}
        {running && (
          <span className="composer-menu-right composer-queue-menu" role="radiogroup" aria-label={t("运行中消息行为", "Message behavior while running")}>
            {([
              { value: "steer" as const, short: ["补充", "Steer"] as [string, string], title: t("本轮补充：立即插入正在运行的回合", "Steer: insert into the running turn right away") },
              { value: "follow_up" as const, short: ["续跑", "Follow"] as [string, string], title: t("完成后续跑：当前运行结束后再执行", "Follow-up: run after the current run finishes") },
            ]).map((option) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={queuedBehavior === option.value}
                className={`queue-option${queuedBehavior === option.value ? " selected" : ""}`}
                title={option.title}
                onClick={() => setQueuedBehavior(option.value)}
              >
                {t(...option.short)}
              </button>
            ))}
          </span>
        )}
        {sendButton}
      </div>
      </>)}
      </div>
    </footer>
  );
}
