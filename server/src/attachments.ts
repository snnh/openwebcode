import path from "node:path";
import type { CoreClientLike } from "./core-client.js";
import { isPathExcluded } from "./context/context-manager.js";
import { errorMessage } from "./error-utils.js";
import { DEFAULT_ATTACHMENT_TEXT_BUDGET_CHARS } from "./config.js";
/** 单条暂存文本上限（防单文件撑爆内存；更大的文件仍保存在工作区可经路径工具读取）。 */
const STAGED_TEXT_MAX_CHARS = 4_000_000;
const STAGED_MAX_ITEMS_PER_SESSION = 64;
const STAGED_MAX_BYTES_PER_SESSION = 64 * 1024 * 1024;

const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".mdx", ".json", ".jsonl", ".jsonc", ".json5", ".csv", ".tsv", ".yaml", ".yml", ".xml", ".log", ".ini", ".toml", ".cfg", ".conf", ".properties",
  ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts", ".py", ".pyi", ".rb", ".php", ".go", ".rs", ".java", ".kt", ".kts", ".swift",
  ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".css", ".scss", ".sass", ".less", ".html", ".htm", ".vue", ".svelte", ".astro", ".sql", ".graphql", ".gql",
  ".sh", ".bash", ".zsh", ".fish", ".ps1", ".bat", ".cmd", ".env", ".gitignore", ".gitattributes", ".dockerfile", ".makefile", ".cmake", ".tex", ".rst", ".proto", ".lock",
]);
const IMAGE_MEDIA_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp",
};

export interface StagedAttachment {
  id: string;
  sessionId: string;
  name: string;
  mediaType: string;
  kind: "text" | "image" | "binary";
  size: number;
  createdAt: number;
  text?: string;
  data?: string;
}

const staged = new Map<string, Map<string, StagedAttachment>>();
const stagedBytes = new Map<string, number>();

function nextStagedId(): string {
  return `att-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
}

function pruneSession(sessionId: string): void {
  const items = staged.get(sessionId);
  if (!items) return;
  while (items.size > STAGED_MAX_ITEMS_PER_SESSION) {
    const first = items.keys().next().value;
    if (first === undefined) break;
    const item = items.get(first);
    items.delete(first);
    if (item) stagedBytes.set(sessionId, Math.max(0, (stagedBytes.get(sessionId) ?? 0) - item.size));
  }
  let bytes = stagedBytes.get(sessionId) ?? 0;
  while (bytes > STAGED_MAX_BYTES_PER_SESSION && items.size > 0) {
    const first = items.keys().next().value;
    if (first === undefined) break;
    const item = items.get(first);
    items.delete(first);
    if (item) bytes -= item.size;
  }
  stagedBytes.set(sessionId, Math.max(0, bytes));
}

function addStaged(sessionId: string, item: StagedAttachment): StagedAttachment {
  let items = staged.get(sessionId);
  if (!items) {
    items = new Map<string, StagedAttachment>();
    staged.set(sessionId, items);
  }
  items.set(item.id, item);
  stagedBytes.set(sessionId, (stagedBytes.get(sessionId) ?? 0) + item.size);
  pruneSession(sessionId);
  return item;
}

function stageTextAttachment(sessionId: string, filePath: string, text: string): StagedAttachment {
  const content = text.length > STAGED_TEXT_MAX_CHARS ? `${text.slice(0, STAGED_TEXT_MAX_CHARS)}\n…(truncated; full file remains at workspace path ${filePath})` : text;
  return addStaged(sessionId, {
    id: nextStagedId(), sessionId, name: path.basename(filePath), mediaType: "text/plain", kind: "text",
    size: content.length, createdAt: Date.now(), text: content,
  });
}

function stageImageAttachment(sessionId: string, filePath: string, mediaType: string, data: string): StagedAttachment {
  return addStaged(sessionId, {
    id: nextStagedId(), sessionId, name: path.basename(filePath), mediaType, kind: "image",
    size: data.length, createdAt: Date.now(), data,
  });
}

export function getStagedAttachment(sessionId: string, id: string): StagedAttachment | undefined {
  return staged.get(sessionId)?.get(id);
}

export function stagedAttachmentCount(sessionId: string): number {
  return staged.get(sessionId)?.size ?? 0;
}

export function clearStagedAttachments(sessionId: string): void {
  staged.delete(sessionId);
  stagedBytes.delete(sessionId);
}

function extensionOf(filePath: string): string {
  return path.extname(filePath).toLowerCase();
}

function isKnownTextAttachment(filePath: string): boolean {
  const ext = extensionOf(filePath);
  return TEXT_EXTENSIONS.has(ext) || ext === "";
}

/** 未知扩展名先按 UTF-8 文本尝试读取；核心拒绝（非 UTF-8 / 超上限）时按二进制处理。 */
function isBinaryReadFailure(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined;
  const message = errorMessage(error).toLowerCase();
  if (message.includes("utf-8") || message.includes("utf8") || message.includes("too large") || message.includes("invalid utf")) return true;
  if (code === -32602 || code === -32000) return true;
  return false;
}

export interface AttachmentBlock { path: string; text: string }

/**
 * 把 @ 附件路径解析为注入消息的 text 块：
 * - 文本文件在用户设置的 directTextBudget 总预算内直接内联；超出预算或单文件过长的暂存内存，
 *   注入 attachmentId 提示由模型调用 read_attachment 分段读取；
 * - 图片路径暂存内存，模型用 read_attachment 查看图片；
 * - 其他二进制保留工作区路径说明，由模型用工作区工具处理。
 */
export async function resolveAttachmentBlocks(input: {
  sessionId: string;
  contextRoot: string;
  contextExcludes?: string[];
  attachments: Array<{ path: string }>;
  core: CoreClientLike;
  directTextBudget?: number;
}): Promise<AttachmentBlock[]> {
  const { sessionId, contextExcludes = [], attachments, core, contextRoot } = input;
  const directBudget = Math.max(0, Math.floor(input.directTextBudget ?? DEFAULT_ATTACHMENT_TEXT_BUDGET_CHARS));
  const blocks: AttachmentBlock[] = [];
  let directChars = 0;
  for (const item of attachments) {
    const attachmentPath = item.path.trim();
    if (isPathExcluded(attachmentPath, contextExcludes)) {
      blocks.push({ path: attachmentPath, text: `[Attachment ${attachmentPath}]\n已被会话上下文排除清单跳过（排除只影响上下文组装，不是安全边界；工具仍可按权限读取该文件）` });
      continue;
    }
    const ext = extensionOf(attachmentPath);
    const imageMedia = IMAGE_MEDIA_TYPES[ext];
    try {
      if (imageMedia && core.readFileBase64) {
        const result = await core.readFileBase64({ sessionId, path: attachmentPath });
        const stagedImage = stageImageAttachment(sessionId, attachmentPath, imageMedia, result.base64);
        blocks.push({ path: attachmentPath, text: `[Attachment ${attachmentPath}]\n图片已暂存内存（attachmentId=${stagedImage.id}）；请调用 read_attachment 查看图片。` });
        continue;
      }
      const knownText = isKnownTextAttachment(attachmentPath);
      let content: string;
      try {
        content = (await core.readFile({ sessionId, path: attachmentPath })).content;
      } catch (error) {
        if (!knownText && isBinaryReadFailure(error)) {
          blocks.push({ path: attachmentPath, text: `[Attachment ${attachmentPath}]\n二进制/富文件已保存在工作区路径；请使用工作区文件工具（如 read_file / read_media 或相应扩展）读取。` });
          continue;
        }
        throw error;
      }
      if (content.length <= directBudget - directChars) {
        directChars += content.length;
        blocks.push({ path: attachmentPath, text: `[Attachment ${attachmentPath}]\n${content}` });
      } else {
        const stagedText = stageTextAttachment(sessionId, attachmentPath, content);
        blocks.push({ path: attachmentPath, text: `[Attachment ${attachmentPath}]\n内容较长（${content.length} 字符），已暂存内存（attachmentId=${stagedText.id}）；请调用 read_attachment 分段读取（也可用 read_file 读取工作区路径）。` });
      }
    } catch (error) {
      blocks.push({ path: attachmentPath, text: `[Attachment ${attachmentPath}]\n错误：路径越界或不可读（${errorMessage(error)}）` });
    }
  }
  void contextRoot;
  return blocks;
}
