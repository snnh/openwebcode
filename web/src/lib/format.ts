function activeLocale(): "zh-CN" | "en-US" {
  return typeof document !== "undefined" && document.documentElement.lang === "en" ? "en-US" : "zh-CN";
}

export function formatCurrency(microUnits: string, currency: string, locale = activeLocale()): string {
  // 服务端脏数据（空串/非数字）不应炸掉渲染，降级为占位符
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency: currency === "CNY" ? "CNY" : "USD" })
      .format(Number(BigInt(microUnits)) / 1_000_000);
  } catch {
    return "-";
  }
}

export function formatTokens(value: number, locale = activeLocale()): string {
  return new Intl.NumberFormat(locale).format(value);
}

/** 紧凑形式：12.4k / 1.2M */
export function formatTokensShort(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${Math.round(value / 1000)}k`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
}

/** 微单位（1/1,000,000）转十进制字符串，用于表单回显 */
export function microToDecimal(microUnits: string): string {
  const value = Number(BigInt(microUnits)) / 1_000_000;
  return String(Number(value.toFixed(6)));
}

/** 时长：1.2s / 350ms（各面板统一精度） */
export function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

/** 任务耗时钟面：59s / 4:03 / 1:02:03（后台任务弹层每秒走动用） */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return `${minutes}:${String(seconds).padStart(2, "0")}`;
  const hours = Math.floor(minutes / 60);
  return `${hours}:${String(minutes % 60).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/** 字节数：1.25 MiB / 512 KiB / 128 B */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

/** 日期时间：locale 完整格式（快照/同步时间等面板统一精度）。 */
export function formatDateTime(value: string | number | Date, locale = activeLocale()): string {
  return new Date(value).toLocaleString(locale);
}

/**
 * 相对时间（会话列表第二行）：刚刚 / N 分钟前 / N 小时前 / 昨天 / N 天前 / 日期。
 * 超过 7 天回落绝对日期，避免「N 天前」在长历史里失去参照。
 */
export function formatRelativeTime(value: string | number | Date, locale = activeLocale(), now: number = Date.now()): string {
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return "-";
  const english = locale === "en-US";
  const diff = now - time;
  if (diff < 60_000) return english ? "just now" : "刚刚";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return english ? `${minutes} min ago` : `${minutes} 分钟前`;
  const hours = Math.floor(diff / 3_600_000);
  if (hours < 24) return english ? `${hours} h ago` : `${hours} 小时前`;
  const days = Math.floor(diff / 86_400_000);
  if (days === 1) return english ? "yesterday" : "昨天";
  if (days < 7) return english ? `${days} days ago` : `${days} 天前`;
  return new Date(time).toLocaleDateString(locale, { year: "numeric", month: "2-digit", day: "2-digit" });
}

/** 时间：14:30 小时/分钟（消息卡片与通知统一精度）。 */
export function formatTime(value: string | number | Date, locale = activeLocale()): string {
  return new Date(value).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
}
