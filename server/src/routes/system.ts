import type { FastifyInstance } from "fastify";
import { buildAccessUrls } from "../access-token.js";
import type { CoreClientLike } from "../core-client.js";
import type { ExtensionManager } from "../extensions/extension-manager.js";
import { getServerVersion, GITHUB_REPO } from "../version.js";
import { UpdateApplyError } from "../update-applier.js";
import { errorMessage } from "../error-utils.js";
import { clearCompileCache } from "../compile-cache.js";
import { ContextManager } from "../context/context-manager.js";
import { maskAccessToken } from "./route-context.js";
import type { RouteContext } from "./route-context.js";
import type { ExecStatsView, MemoryBudgetView, MemoryStats } from "./metrics-types.js";

/** 内存占用统计：node 主进程 / 全部 core 进程 / 扩展宿主进程。任一来源失败降级为 null，不阻断 metrics。
 * 仅在请求时惰性计算（前端监控开关关闭时不请求 /api/metrics，零开销）。 */
async function buildMemoryStats(
  core: CoreClientLike,
  extensions: ExtensionManager | undefined,
  coreProcesses: import("../core-process-registry.js").CoreProcessRegistry | undefined,
  indexManager: import("../index/index-manager.js").IndexManager | undefined,
  backgroundTasks: import("../agent/background-tasks.js").BackgroundTaskRegistry | undefined,
  sessions: import("../sessions/session-store.js").SessionStore,
  chatSessions: import("../chat/chat-session-store.js").ChatSessionStore | undefined,
): Promise<MemoryStats> {
  const usage = process.memoryUsage();
  const [coreStats, extensionHost] = await Promise.all([
    (async (): Promise<{ rssBytes: number } | null> => {
      if (!core.stats) return null; // 旧 core 二进制无 core.stats
      try {
        const stats = await core.stats();
        return stats.rssBytes > 0 ? { rssBytes: stats.rssBytes } : null;
      } catch {
        return null; // 未握手/超时：内存显示不可用
      }
    })(),
    extensions ? extensions.hostMemory() : Promise.resolve(null),
  ]);
  const registry = coreProcesses?.snapshot();
  const cores = registry?.entries;
  // 共享 core 以本次 core.stats 为准（registry 采样是 60s 低频；面板可能刚打开）；
  // 其它进程用 registry 最近一次采样值。未注入 registry 时保持旧形状。
  const sharedFromRegistry = cores?.find((entry) => entry.kind === "shared")?.rssBytes ?? null;
  const mergedCore = coreStats ?? (sharedFromRegistry !== null && sharedFromRegistry !== undefined
    ? { rssBytes: sharedFromRegistry }
    : null);
  const mergedCores = cores?.map((entry) => (
    entry.kind === "shared" && coreStats ? { ...entry, rssBytes: coreStats.rssBytes } : entry
  ));
  return {
    node: { rss: usage.rss, heapUsed: usage.heapUsed, heapTotal: usage.heapTotal, external: usage.external, arrayBuffers: usage.arrayBuffers },
    core: mergedCore,
    extensionHost,
    ...(mergedCores ? { cores: mergedCores } : {}),
    ...(indexManager ? { index: indexManager.stats() } : {}),
    ...(backgroundTasks ? { background: backgroundTasks.stats() } : {}),
    caches: {
      session: sessions.messagesCacheStats(),
      chat: chatSessions?.messagesCacheStats() ?? { entries: 0, bytes: 0 },
      context: ContextManager.cacheStats(),
    },
  };
}

export function registerSystemRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { dependencies } = ctx;
  const { core, events } = dependencies;
  const { auth, listenHost, clients, wsStats } = ctx;

  app.get("/api/health", async () => ({ status: "ok" }));

  // ---- 远程访问（局域网/移动端）：令牌状态与一键访问链接 ----
  // 路由挂在 /api/ 下，自动进入既有 token/TOTP 认证链；完整链接只发给已认证请求。
  app.get("/api/remote-access", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    const remote = dependencies.remoteAccess;
    return {
      host: remote?.host ?? listenHost,
      port: remote?.port ?? null,
      authEnabled: auth !== undefined,
      tokenSource: remote?.tokenSource ?? null,
      maskedToken: auth ? maskAccessToken(auth.accessToken) : null,
      urls: auth && remote ? buildAccessUrls(remote.host, remote.port, remote.lanAddresses, auth.accessToken) : [],
    };
  });
  app.post("/api/remote-access/regenerate-token", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    const remote = dependencies.remoteAccess;
    if (!auth || !remote?.regenerate) {
      return reply.code(409).send({ error: "访问令牌由 OWC_ACCESS_TOKEN 环境变量显式配置，请在服务端环境中轮换" });
    }
    const token = await remote.regenerate();
    return {
      maskedToken: maskAccessToken(token),
      urls: buildAccessUrls(remote.host, remote.port, remote.lanAddresses, token),
      note: "旧访问链接与已写入的登录 Cookie 已失效，请用新链接重新打开",
    };
  });

  app.get("/api/metrics", async () => ({
    events: events.stats(),
    websocket: { clients: clients.size, slowClientDisconnects: wsStats.slowClientDisconnects, failedClientSends: wsStats.failedClientSends },
    memory: await buildMemoryStats(
      core,
      dependencies.extensions,
      dependencies.coreProcesses,
      dependencies.indexManager,
      dependencies.backgroundTasks,
      dependencies.sessions,
      dependencies.chatSessions,
    ),
    exec: core.execStats?.() ?? ({ running: 0, queued: 0, maxConcurrent: 0, oldestWaitMs: 0, items: [] } satisfies ExecStatsView),
    memoryBudget: dependencies.memoryBudget?.state() ?? ({ enabled: false, budgetMB: null, totalMB: null, level: 0, compressed: false, updatedAt: null } satisfies MemoryBudgetView),
  }));
  // 用户主动清理磁盘缓存（设置 → 服务信息）：只清理可安全重建的编译缓存。
  // 目录校验或所有权标记不通过时返回 skipped（removed=0），绝不误删用户数据。
  app.post("/api/system/cache/clear", async () => ({ compile: await clearCompileCache() }));
  app.get("/api/core", async () => core.ping());
  app.get("/api/version", async () => {
    const info = await core.ping();
    const snapshot = dependencies.updateChecker?.current();
    return {
      server: getServerVersion(),
      core: info.version,
      ...(info.protocolVersion ? { protocolVersion: info.protocolVersion } : {}),
      githubRepo: GITHUB_REPO,
      ...(snapshot
        ? { latestRelease: { version: snapshot.latestVersion, isNewer: snapshot.isNewer, htmlUrl: snapshot.htmlUrl, publishedAt: snapshot.publishedAt, checkedAt: snapshot.checkedAt } }
        : {}),
    };
  });
  app.get("/api/update-check", async (_request, reply) => {
    const checker = dependencies.updateChecker;
    if (!checker) return reply.code(501).send({ error: "Update checker is not configured" });
    return { snapshot: checker.current() ?? null };
  });
  app.post("/api/update-check/refresh", async (_request, reply) => {
    const checker = dependencies.updateChecker;
    if (!checker) return reply.code(501).send({ error: "Update checker is not configured" });
    // 手动「立即检查」不受 updateCheckEnabled（周期开关）限制
    const snapshot = await checker.refresh(true);
    return { snapshot: snapshot ?? null };
  });
  app.get("/api/update/apply", async (_request, reply) => {
    const applier = dependencies.updateApplier;
    if (!applier) return reply.code(501).send({ error: "Update applier is not configured" });
    return { state: applier.state() ?? null };
  });
  app.post("/api/update/apply", async (_request, reply) => {
    const applier = dependencies.updateApplier;
    if (!applier) return reply.code(501).send({ error: "Update applier is not configured" });
    try {
      const state = await applier.apply();
      return reply.code(202).send({ state });
    } catch (error) {
      // UpdateApplyError 携带语义化 statusCode（400 已是最新/平台不支持，409 已有进行中的更新）
      if (error instanceof UpdateApplyError) return reply.code(error.statusCode).send({ error: error.message });
      return reply.code(500).send({ error: errorMessage(error) });
    }
  });
}
