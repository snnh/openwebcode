import type { FastifyInstance } from "fastify";
import type { RouteContext } from "./route-context.js";
import type { TimelineAction, TimelineActionResponse } from "../timeline/types.js";

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function actionOf(body: unknown): TimelineAction {
  const record = recordOf(body);
  if (!record || typeof record.action !== "string") throw new Error("Timeline action requires an action string");
  if (record.action === "create") {
    if (typeof record.title !== "string") throw new Error("create requires a title");
    if (record.description !== undefined && typeof record.description !== "string") throw new Error("create description must be a string");
    return { action: "create", title: record.title, ...(record.description !== undefined ? { description: record.description } : {}) };
  }
  if (record.action === "select" || record.action === "remove") {
    if (typeof record.treeId !== "string") throw new Error(`${record.action} requires a treeId`);
    return { action: record.action, treeId: record.treeId };
  }
  if (record.action === "report") {
    if (record.treeId !== undefined && typeof record.treeId !== "string") throw new Error("report treeId must be a string");
    return { action: "report", ...(record.treeId !== undefined ? { treeId: record.treeId } : {}) };
  }
  if (record.action === "annotate") {
    if (typeof record.body !== "string") throw new Error("annotate requires a body");
    if (record.treeId !== undefined && typeof record.treeId !== "string") throw new Error("annotate treeId must be a string");
    if (record.taskId !== undefined && typeof record.taskId !== "string") throw new Error("annotate taskId must be a string");
    return {
      action: "annotate",
      body: record.body,
      ...(record.treeId !== undefined ? { treeId: record.treeId } : {}),
      ...(record.taskId !== undefined ? { taskId: record.taskId } : {}),
    };
  }
  if (record.action === "resolve") {
    if (typeof record.annotationId !== "string") throw new Error("resolve requires an annotationId");
    if (typeof record.resolved !== "boolean") throw new Error("resolve requires a boolean resolved");
    return { action: "resolve", annotationId: record.annotationId, resolved: record.resolved };
  }
  throw new Error(`Unknown Timeline action: ${record.action}`);
}

/** Timeline 用户动作 REST；Agent 工具的写入走 TimelineService，不经过这里。 */
export function registerTimelineRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { sessions } = ctx;
  const timeline = ctx.dependencies.timeline;
  const requireTimeline = async (sessionId: string) => {
    if (!timeline || !timeline.enabled()) throw Object.assign(new Error("Timeline extension is disabled"), { statusCode: 404 });
    if (!(await sessions.getMeta(sessionId))) throw Object.assign(new Error("Session not found"), { statusCode: 404 });
    return timeline;
  };

  app.get<{ Params: { id: string } }>("/api/sessions/:id/timeline-state", async (request, reply) => {
    try {
      const service = await requireTimeline(request.params.id);
      return await service.getView(request.params.id);
    } catch (error) {
      const status = typeof (error as { statusCode?: unknown }).statusCode === "number"
        ? (error as { statusCode: number }).statusCode
        : 400;
      return reply.code(status).send({ error: error instanceof Error ? error.message : "Timeline request failed" });
    }
  });

  app.post<{ Params: { id: string }; Body: unknown }>("/api/sessions/:id/timeline-state/actions", async (request, reply) => {
    try {
      const sessionId = request.params.id;
      const service = await requireTimeline(sessionId);
      const action = actionOf(request.body);
      if (action.action === "create") {
        const treeId = await service.createTree(sessionId, action.title, action.description);
        const view = await service.getView(sessionId);
        const response: TimelineActionResponse = { view, treeId };
        return response;
      }
      if (action.action === "report") {
        const report = await service.generateReport(sessionId, action.treeId);
        return { view: await service.getView(sessionId), report };
      }
      if (action.action === "annotate") {
        const annotation = await service.annotate(sessionId, action.treeId, action.taskId, action.body);
        return { view: await service.getView(sessionId), annotation };
      }
      if (action.action === "resolve") {
        const annotation = await service.resolveAnnotation(sessionId, action.annotationId, action.resolved);
        return { view: await service.getView(sessionId), annotation };
      }
      if (action.action === "select") {
        await service.selectTree(sessionId, action.treeId);
        return { view: await service.getView(sessionId), treeId: action.treeId };
      }
      await service.removeTree(sessionId, action.treeId);
      return { view: await service.getView(sessionId) };
    } catch (error) {
      const status = typeof (error as { statusCode?: unknown }).statusCode === "number"
        ? (error as { statusCode: number }).statusCode
        : 400;
      return reply.code(status).send({ error: error instanceof Error ? error.message : "Timeline action failed" });
    }
  });
}
