import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { writeUtf8Atomically } from "./atomic-file.js";
import { isMissing } from "./fs-utils.js";
import { readJsonLimited } from "./http-utils.js";
import { getOfficialUserAgent } from "./user-agent.js";
import { getServerVersion } from "./version.js";

interface UpdateCheckSnapshot {
  latestVersion: string;
  isNewer: boolean;
  htmlUrl: string;
  publishedAt: string;
  checkedAt: string;
}

interface StoredUpdateCheckSnapshot {
  latestVersion: string;
  isNewer: boolean;
  htmlUrl: string;
  publishedAt: string;
  checkedAt: string;
}

interface UpdateCheckerOptions {
  cachePath: string;
  defaultUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** Result of comparing two versions: positive if `a` is newer than `b`. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    const diff = pa[i]! - pb[i]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

function parseSemver(version: string): [number, number, number] {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Strip a leading `v` from a release tag name (e.g. `v0.5.2` -> `0.5.2`). */
function stripVersionPrefix(tag: string): string {
  return tag.startsWith("v") ? tag.slice(1) : tag;
}

/** semver 形状白名单（含预发布/构建元数据）。 */
const RELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * release tag → 版本号，并要求 semver 形状：该值会拼进更新包文件名、下载目录与 Windows
 * 安装命令行，未净化时被污染的 release 元数据可用 `../` 越出 updater 目录或用引号在
 * `cmd.exe` 串里注入命令（SHA256SUMS 与资产同源，只能证明一致性）。
 */
export function requireReleaseVersion(tag: string): string {
  const version = stripVersionPrefix(tag);
  if (!RELEASE_VERSION_PATTERN.test(version)) throw new Error(`发布 tag 版本号不合法：${tag}`);
  return version;
}

/** GitHub releases/latest 响应很小，但 URL 可配置——兜底 1 MiB 字节预算，防恶意/异常端点打爆内存。 */
const MAX_RESPONSE_BYTES = 1024 * 1024;

export class UpdateChecker {
  private snapshot: UpdateCheckSnapshot | undefined;
  private refreshPromise: Promise<UpdateCheckSnapshot | undefined> | undefined;
  private refreshTimer: NodeJS.Timeout | undefined;
  private lastSuccessfulRefresh = 0;
  private enabled = false;
  private url: string;
  private intervalHours = 24;

  constructor(private readonly options: UpdateCheckerOptions) {
    this.url = options.defaultUrl;
  }

  /** Configure enabled state, URL, and interval. Called at startup and on settings change. */
  configure(config: { enabled: boolean; url?: string; intervalHours: number }): void {
    this.enabled = config.enabled;
    if (typeof config.url === "string" && config.url.length > 0) this.url = config.url;
    this.intervalHours = config.intervalHours;
    this.scheduleTimer();
  }

  async initialize(): Promise<void> {
    this.snapshot = await this.loadCache();
    if (this.enabled) {
      await this.refresh().catch(() => undefined);
    }
    this.scheduleTimer();
  }

  close(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
  }

  current(): UpdateCheckSnapshot | undefined {
    return this.snapshot ? { ...this.snapshot } : undefined;
  }

  /**
   * Trigger an immediate refresh regardless of throttle.
   * Periodic/timer calls keep the disabled gate; manual checks (设置页「立即检查」）
   * pass force=true to bypass it——enabled 只管辖周期任务，不应让手动检查看起来没反应。
   */
  refresh(force = false): Promise<UpdateCheckSnapshot | undefined> {
    if (!this.enabled && !force) return Promise.resolve(this.current());
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.refreshOnce().finally(() => {
      this.refreshPromise = undefined;
    });
    return this.refreshPromise;
  }

  private async refreshOnce(): Promise<UpdateCheckSnapshot | undefined> {
    const now = Date.now();
    const throttleMs = this.intervalHours > 0 ? this.intervalHours * 60 * 60 * 1_000 : 0;
    if (throttleMs > 0 && this.lastSuccessfulRefresh > 0 && now - this.lastSuccessfulRefresh < throttleMs) {
      return this.current();
    }
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 15_000);
    try {
      const response = await fetchImpl(this.url, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": getOfficialUserAgent(),
        },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await readJsonLimited(response, MAX_RESPONSE_BYTES) as {
        tag_name?: unknown;
        html_url?: unknown;
        published_at?: unknown;
      };
      const tag = typeof body.tag_name === "string" ? body.tag_name : "";
      const latestVersion = stripVersionPrefix(tag);
      if (!latestVersion) throw new Error("GitHub response missing tag_name");
      const htmlUrl = safeReleaseUrl(body.html_url);
      const publishedAt = typeof body.published_at === "string" ? body.published_at : "";
      const snapshot: UpdateCheckSnapshot = {
        latestVersion,
        isNewer: compareSemver(latestVersion, getServerVersion()) > 0,
        htmlUrl,
        publishedAt,
        checkedAt: new Date().toISOString(),
      };
      this.snapshot = snapshot;
      this.lastSuccessfulRefresh = now;
      await this.saveCache(snapshot);
      return this.current();
    } finally {
      clearTimeout(timer);
    }
  }

  private scheduleTimer(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    if (!this.enabled || this.intervalHours <= 0) return;
    const intervalMs = this.intervalHours * 60 * 60 * 1_000;
    this.refreshTimer = setTimeout(() => void this.refresh().catch(() => undefined), intervalMs);
    this.refreshTimer.unref();
  }

  private async loadCache(): Promise<UpdateCheckSnapshot | undefined> {
    try {
      const stored = JSON.parse(await readFile(this.options.cachePath, "utf8")) as StoredUpdateCheckSnapshot;
      return validateSnapshot(stored);
    } catch (error) {
      if (isMissing(error) || error instanceof SyntaxError || error instanceof TypeError) return undefined;
      throw error;
    }
  }

  private async saveCache(snapshot: UpdateCheckSnapshot): Promise<void> {
    await mkdir(path.dirname(this.options.cachePath), { recursive: true });
    await writeUtf8Atomically(this.options.cachePath, `${JSON.stringify(snapshot, null, 2)}\n`);
  }
}

function validateSnapshot(value: unknown): UpdateCheckSnapshot | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.latestVersion !== "string" || typeof record.htmlUrl !== "string" ||
      typeof record.publishedAt !== "string" || typeof record.checkedAt !== "string" ||
      typeof record.isNewer !== "boolean") {
    return undefined;
  }
  return {
    latestVersion: record.latestVersion,
    isNewer: record.isNewer,
    htmlUrl: record.htmlUrl,
    publishedAt: record.publishedAt,
    checkedAt: record.checkedAt,
  };
}

/** 只接受 http(s) 链接：服务端先把 html_url 收敛为可点击的安全 scheme，前端再兜底。 */
function safeReleaseUrl(value: unknown): string {
  if (typeof value !== "string" || value === "") return "";
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
  } catch {
    return "";
  }
}
