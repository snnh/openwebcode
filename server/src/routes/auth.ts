import type { FastifyInstance } from "fastify";
import { isLoopbackOrLAN } from "../auth-totp.js";
import type { RouteContext } from "./route-context.js";

/**
 * 登录限流键：直连时用 socket 对端地址；反向代理部署（代理从回环连接）时优先取
 * X-Forwarded-For 首跳，避免所有用户共享同一个代理 IP 互相锁定。仅当直连方是
 * 回环（本机反代）才信任该头，外部直连伪造无效。
 */
function loginRateKey(request: {
  ip: string;
  socket?: { remoteAddress?: string | undefined } | undefined;
  headers: Record<string, string | string[] | undefined>;
}): string {
  const remote = request.socket?.remoteAddress;
  const fromLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  if (fromLoopback) {
    const header = request.headers["x-forwarded-for"];
    const first = (Array.isArray(header) ? header[0] : header)?.split(",")[0]?.trim();
    if (first && first.length <= 64) return first;
  }
  return request.ip;
}

export function registerAuthRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { totp, listenHost, totpGateEnabled, totpAuthenticated, bearerAuthorized, totpTicketOf, totpCookieHeader, secureCookie } = ctx;


  // ---- TOTP 全局登录认证（提交⑥）：/api/auth/* 全组匿名可达（门禁豁免），登录限流在服务端内存 ----
  app.get("/api/auth/status", async (request) => {
    const enabled = totpGateEnabled();
    const lanOrLoopback = isLoopbackOrLAN(listenHost);
    const gateReasons: string[] = [];
    if (!enabled) gateReasons.push("totp_disabled");
    if (!lanOrLoopback) gateReasons.push("host_not_loopback_or_lan");
    return {
      totpEnabled: enabled,
      authenticated: enabled ? totpAuthenticated(request) || bearerAuthorized(request) : true,
      // 终端门槛（提交⑦预埋，本提交只暴露状态）：TOTP 已开启 且 监听地址回环或局域网
      terminalAvailable: enabled && lanOrLoopback,
      gateReasons,
    };
  });
  app.post("/api/auth/totp/setup", async (request, reply) => {
    if (!totp) return reply.code(501).send({ error: "TOTP is unavailable" });
    // 已启用时重设必须先通过现有认证（票据或 bearer），避免被匿名重置后顶替登录
    if (totp.enabled() && !totpAuthenticated(request) && !bearerAuthorized(request)) {
      return reply.code(401).send({ error: "Authentication required" });
    }
    return totp.beginSetup();
  });
  app.post<{ Body: { code?: string } }>("/api/auth/totp/confirm", async (request, reply) => {
    if (!totp) return reply.code(501).send({ error: "TOTP is unavailable" });
    if (totp.enabled() && !totpAuthenticated(request) && !bearerAuthorized(request)) {
      return reply.code(401).send({ error: "Authentication required" });
    }
    const code = request.body?.code;
    if (typeof code !== "string") return reply.code(400).send({ error: "code is required" });
    const recoveryCodes = await totp.confirmSetup(code);
    if (!recoveryCodes) return reply.code(400).send({ error: "Invalid code" });
    // 恢复码明文仅此一次返回
    return { recoveryCodes };
  });
  app.post<{ Body: { code?: string } }>("/api/auth/totp/disable", async (request, reply) => {
    if (!totp || !totp.enabled()) return reply.code(400).send({ error: "TOTP is not enabled" });
    if (!totpAuthenticated(request) && !bearerAuthorized(request)) {
      return reply.code(401).send({ error: "Authentication required" });
    }
    const code = request.body?.code;
    if (typeof code !== "string") return reply.code(400).send({ error: "code is required" });
    if (!(await totp.disable(code))) return reply.code(400).send({ error: "Invalid code" });
    return { ok: true };
  });
  app.post<{ Body: { code?: string } }>("/api/auth/login", async (request, reply) => {
    if (!totp || !totp.enabled()) return reply.code(400).send({ error: "TOTP is not enabled" });
    const key = loginRateKey(request);
    const lockedSeconds = totp.loginLockedSeconds(key);
    if (lockedSeconds > 0) return reply.code(429).send({ error: "Too many attempts", retryAfterSeconds: lockedSeconds });
    const code = request.body?.code;
    if (typeof code !== "string" || code.trim() === "") return reply.code(400).send({ error: "code is required" });
    if (!(await totp.verifyLogin(code))) {
      totp.recordLoginFailure(key);
      const nowLocked = totp.loginLockedSeconds(key);
      return reply.code(401).send({ error: "Invalid code", ...(nowLocked > 0 ? { retryAfterSeconds: nowLocked } : {}) });
    }
    totp.recordLoginSuccess(key);
    const ticket = totp.issueTicket();
    reply.header("set-cookie", secureCookie(request, totpCookieHeader(ticket)));
    return { ok: true };
  });
  app.post("/api/auth/logout", async (request, reply) => {
    totp?.revokeTicket(totpTicketOf(request));
    // 同时清掉 TOTP 票据与远程访问 token cookie：后者也会让 /api/auth/status
    // 与全部 API 继续通过认证，只清 TOTP cookie 会让退出登录实际失效。
    reply.header("set-cookie", [
      secureCookie(request, "owc_totp_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"),
      secureCookie(request, "owc_access_token=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"),
    ]);
    return { ok: true };
  });
}
