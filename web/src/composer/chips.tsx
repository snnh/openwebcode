import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { useI18n } from "../i18n";
import { isPendingFile, type PendingAttachment, type PendingFile } from "./drafts";

/**
 * Composer 输入卡片内的两类 chips：
 * - AttachmentStrip：待发送图片附件缩略图（角标 × 移除）
 * - MentionStrip：草稿中 @ 引用的工作区文件（× 移除并回写草稿）
 * 纯展示组件，数据与回调由 Composer 提供。
 */

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "FILE";
  return name.slice(dot + 1).toUpperCase().slice(0, 6);
}

function FileAttachmentCard({ attachment, onRemove, onRetry }: {
  attachment: PendingFile;
  onRemove(attachment: PendingAttachment): void;
  onRetry?(attachment: PendingFile): void;
}): ReactElement {
  const { t } = useI18n();
  const uploading = attachment.status === "uploading";
  const failed = attachment.status === "error";
  const percent = Math.round(Math.max(0, Math.min(1, attachment.progress ?? 0)) * 100);
  const meta = uploading
    ? (percent > 0 ? t(`正在上传 ${percent}%`, `Uploading ${percent}%`) : t("正在上传…", "Uploading…"))
    : failed
      ? t("上传失败", "Upload failed")
      : `${fileExtension(attachment.name)} · ${formatBytes(attachment.size)}`;
  return (
    <span role="listitem" className={`attachment attachment-file${failed ? " error" : ""}${uploading ? " uploading" : ""}`} title={failed && attachment.error ? attachment.error : attachment.name}>
      <span className="attachment-file-icon" aria-hidden>{fileExtension(attachment.name)}</span>
      <span className="attachment-file-body">
        <span className="attachment-file-name">{attachment.name}</span>
        {failed && onRetry ? (
          <span className="attachment-file-error-row">
            <span className="attachment-file-meta">{meta}</span>
            <button
              type="button"
              className="attachment-file-retry"
              aria-label={t(`重试上传 ${attachment.name}`, `Retry uploading ${attachment.name}`)}
              onClick={() => onRetry(attachment)}
            >
              {t("重试", "Retry")}
            </button>
          </span>
        ) : (
          <span className="attachment-file-meta">{meta}</span>
        )}
      </span>
      {uploading && (
        <span className="attachment-file-progress" aria-hidden>
          <span style={percent > 0 ? { width: `${percent}%` } : undefined} />
        </span>
      )}
      <button
        type="button"
        className="attachment-remove"
        aria-label={t(`移除文件 ${attachment.name}`, `Remove file ${attachment.name}`)}
        onClick={() => onRemove(attachment)}
      >
        <Icon name="x" size={10} />
      </button>
    </span>
  );
}

export function AttachmentStrip({ attachments, onRemove, onRetry }: {
  attachments: PendingAttachment[];
  onRemove(attachment: PendingAttachment): void;
  onRetry?(attachment: PendingFile): void;
}): ReactElement | null {
  const { t } = useI18n();
  if (attachments.length === 0) return null;
  let imageIndex = 0;
  return (
    <div className="attachment-strip" role="list" aria-label={t("附件", "Attachments")}>
      {attachments.map((attachment, index) => {
        if (isPendingFile(attachment)) {
          return <FileAttachmentCard key={attachment.id} attachment={attachment} onRemove={onRemove} {...(onRetry ? { onRetry } : {})} />;
        }
        imageIndex += 1;
        return (
          <span role="listitem" className="attachment" key={attachment.id ?? `${index}-${attachment.data.length}`}>
            <img src={attachment.previewUrl} alt={t(`附件 ${imageIndex}`, `Attachment ${imageIndex}`)} />
            <button
              type="button"
              className="attachment-remove"
              aria-label={t(`移除附件 ${imageIndex}`, `Remove attachment ${imageIndex}`)}
              onClick={() => onRemove(attachment)}
            >
              <Icon name="x" size={10} />
            </button>
          </span>
        );
      })}
    </div>
  );
}

export function MentionStrip({ paths, onRemove }: {
  paths: string[];
  onRemove(path: string): void;
}): ReactElement | null {
  const { t } = useI18n();
  if (paths.length === 0) return null;
  return (
    <div className="mention-strip" role="list" aria-label={t("文件引用", "File references")}>
      {paths.map((filePath) => (
        <span role="listitem" className="mention-chip" key={filePath}>
          <Icon name="file" size={10} />
          <span className="mention-chip-path">@{filePath}</span>
          <button
            type="button"
            className="mention-remove"
            aria-label={t(`移除引用 @${filePath}`, `Remove reference @${filePath}`)}
            onClick={() => onRemove(filePath)}
          >
            <Icon name="x" size={10} />
          </button>
        </span>
      ))}
    </div>
  );
}
