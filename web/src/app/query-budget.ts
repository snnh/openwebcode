/**
 * 浏览器 query 缓存会话预算：react-query 默认只按 gcTime 回收，快速切换很多会话时
 * 详情/上下文/子代理转录等大 payload 会同时驻留。这里在会话切换/运行模式切换时，
 * 按“最近使用”保留固定数量的会话，其余显式 removeQueries；当前会话永不逐出。
 */
import type { QueryClient, QueryKey } from "@tanstack/react-query";

/** 所有 key 形如 [prefix, sessionId, ...] 的会话级查询前缀。 */
const SESSION_SCOPED_PREFIXES = new Set([
  "session",
  "run",
  "context",
  "queue",
  "interactions",
  "permissions",
  "todos",
  "checkpoints",
  "tasks",
  "skills",
  "diagnostics",
  "scm-status",
  "scm-worktrees",
  "scm-diff",
  "timeline",
  "timeline-state",
  "subagent-transcript",
]);

interface SessionQueryGroup {
  sessionId: string;
  lastUsed: number;
  keys: QueryKey[];
}

/**
 * 保留当前会话 + 最近使用的 limit-1 个会话；返回移除的会话数。
 * lastUsed 取该会话所有 query 的 dataUpdatedAt/errorUpdatedAt 最大值（新写入更晚）。
 */
export function pruneSessionQueries(queryClient: QueryClient, currentSessionId: string | undefined, limit: number): number {
  const keepLimit = Math.max(1, Math.floor(limit));
  const groups = new Map<string, SessionQueryGroup>();
  for (const query of queryClient.getQueryCache().getAll()) {
    const [prefix, sessionId] = query.queryKey;
    if (typeof prefix !== "string" || typeof sessionId !== "string") continue;
    if (!SESSION_SCOPED_PREFIXES.has(prefix)) continue;
    const group = groups.get(sessionId) ?? { sessionId, lastUsed: 0, keys: [] };
    group.lastUsed = Math.max(group.lastUsed, query.state.dataUpdatedAt, query.state.errorUpdatedAt);
    group.keys.push(query.queryKey);
    groups.set(sessionId, group);
  }
  if (groups.size <= keepLimit) return 0;
  const ordered = [...groups.values()].sort((a, b) => b.lastUsed - a.lastUsed);
  const keep = new Set<string>();
  if (currentSessionId) keep.add(currentSessionId);
  for (const group of ordered) {
    if (keep.size >= keepLimit) break;
    keep.add(group.sessionId);
  }
  let removed = 0;
  for (const group of ordered) {
    if (keep.has(group.sessionId)) continue;
    for (const key of group.keys) queryClient.removeQueries({ queryKey: key, exact: true });
    removed += 1;
  }
  return removed;
}
