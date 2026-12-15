import { isIP } from "node:net";

export interface ClientIpRequest {
  ip: string;
  socket?: { remoteAddress?: string | undefined } | undefined;
  headers: Record<string, string | string[] | undefined>;
}

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** 限流键只接受合法 IP；容忍可选端口/方括号形态，其他任意串一律拒绝。 */
function normalizeIp(raw: string): string | undefined {
  const value = raw.trim();
  if (!value || value.length > 64) return undefined;
  if (isIP(value)) return value;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end > 1) {
      const host = value.slice(1, end);
      if (isIP(host)) return host;
    }
  }
  const colon = value.lastIndexOf(":");
  if (colon > 0 && value.indexOf(":") === colon) {
    const host = value.slice(0, colon);
    if (isIP(host) === 4) return host;
  }
  return undefined;
}

/**
 * 登录 / 分享口令限流键：直连时用 socket 对端地址；仅当直连方是回环
 * （本机反向代理）时采信 X-Forwarded-For 的最后一跳（由本机代理追加的真实客户端
 * 地址），不取首跳——首跳可由客户端任意伪造并轮换限流键。解析结果必须是合法 IP。
 */
export function trustedClientIp(request: ClientIpRequest): string {
  const remote = request.socket?.remoteAddress;
  if (remote && LOOPBACK_ADDRESSES.has(remote)) {
    const header = request.headers["x-forwarded-for"];
    const raw = Array.isArray(header) ? header.join(",") : header;
    if (raw) {
      const hops = raw.split(",");
      const last = hops[hops.length - 1] ?? "";
      const candidate = normalizeIp(last);
      if (candidate) return candidate;
    }
  }
  return normalizeIp(request.ip) ?? request.ip;
}
