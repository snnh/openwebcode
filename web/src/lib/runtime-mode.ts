import type { SettingsView } from "./contracts";

/** Web 端运行模式：与 server runtime-mode.ts 的档位保持一致（仅渲染预算不同）。 */
export type WebRuntimeMode = "performance" | "balanced" | "memory";

export interface WebRuntimeProfile {
  webPageMessages: number;
  webPageSessions: number;
  /** 分页缓存单会话字节上限（按消息文本/媒体长度估算）。 */
  webPageBytes: number;
  /** 详情/上下文/子代理转录等 query 缓存的会话数上限。 */
  webQuerySessions: number;
}

const KB = 1024;
const MB = 1024 * KB;

const WEB_RUNTIME_PROFILES: Record<WebRuntimeMode, WebRuntimeProfile> = {
  performance: { webPageMessages: 4000, webPageSessions: 20, webPageBytes: 24 * MB, webQuerySessions: 12 },
  balanced: { webPageMessages: 2000, webPageSessions: 10, webPageBytes: 12 * MB, webQuerySessions: 8 },
  memory: { webPageMessages: 1000, webPageSessions: 5, webPageBytes: 6 * MB, webQuerySessions: 4 },
};

let currentMode: WebRuntimeMode = "balanced";

export function setWebRuntimeMode(mode: WebRuntimeMode): void {
  currentMode = mode;
}

export function webRuntimeProfile(): WebRuntimeProfile {
  return WEB_RUNTIME_PROFILES[currentMode];
}

/** 从 /api/settings 视图读取 runtimeMode；缺失/非法回退 balanced。 */
export function readRuntimeMode(view: SettingsView | undefined): WebRuntimeMode {
  const value = view?.groups.flatMap((group) => group.fields).find((field) => field.key === "runtimeMode")?.value;
  return value === "performance" || value === "balanced" || value === "memory" ? value : "balanced";
}
