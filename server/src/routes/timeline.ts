import type { FastifyInstance } from "fastify";
import type { RouteContext } from "./route-context.js";
import {
  TIMELINE_PRIORITIES,
  TIMELINE_STATUSES,
  type TimelineAction,
  type TimelineActionResponse,
  type TimelinePriority,
  type TimelineTaskStatus,
} from "../timeline/types.js";

const TIMELINE_IMPORT_BODY_LIMIT = 16 * 1024 * 1024;

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function priorityOf(value: unknown): TimelinePriority | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" || !(TIMELINE_PRIORITIES as readonly string[]).includes(value)) {
    throw new Error(`Invalid task priority: ${String(value)}`);
  }
  return value as TimelinePriority;
}

function statusOf(value: unknown): TimelineTaskStatus | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(TIMELINE_STATUSES as readonly string[]).includes(value)) {
    throw new Error(`Invalid task status: ${String(value)}`);
  }
  return value as TimelineTaskStatus;
}

function weightOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error("Task weight must be a positive number");
  return value;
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
  if (record.action === "addTask") {
    if (typeof record.title !== "string") throw new Error("addTask requires a title");
    if (record.treeId !== undefined && typeof record.treeId !== "string") throw new Error("addTask treeId must be a string");
    if (record.parent !== undefined && record.parent !== null && typeof record.parent !== "string") throw new Error("addTask parent must be a string or null");
    const priority = priorityOf(record.priority);
    const weight = weightOf(record.weight);
    return {
      action: "addTask",
      title: record.title,
      ...(record.treeId !== undefined ? { treeId: record.treeId } : {}),
      ...(record.parent !== undefined ? { parent: record.parent } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(weight !== undefined ? { weight } : {}),
    };
  }
  if (record.action === "updateTree") {
    if (record.treeId !== undefined && typeof record.treeId !== "string") throw new Error("updateTree treeId must be a string");
    if (record.title !== undefined && typeof record.title !== "string") throw new Error("updateTree title must be a string");
    if (record.description !== undefined && typeof record.description !== "string") throw new Error("updateTree description must be a string");
    if (record.title === undefined && record.description === undefined) throw new Error("updateTree requires a title or description");
    return {
      action: "updateTree",
      ...(record.treeId !== undefined ? { treeId: record.treeId } : {}),
      ...(record.title !== undefined ? { title: record.title } : {}),
      ...(record.description !== undefined ? { description: record.description } : {}),
    };
  }
  if (record.action === "retireTask") {
    if (typeof record.taskId !== "string") throw new Error("retireTask requires a taskId");
    if (record.treeId !== undefined && typeof record.treeId !== "string") throw new Error("retireTask treeId must be a string");
    if (record.note !== undefined && typeof record.note !== "string") throw new Error("retireTask note must be a string");
    return {
      action: "retireTask",
      taskId: record.taskId,
      ...(record.treeId !== undefined ? { treeId: record.treeId } : {}),
      ...(record.note !== undefined ? { note: record.note } : {}),
    };
  }
  if (record.action === "updateTask") {
    if (typeof record.taskId !== "string") throw new Error("updateTask requires a taskId");
    if (record.treeId !== undefined && typeof record.treeId !== "string") throw new Error("updateTask treeId must be a string");
    if (record.title !== undefined && typeof record.title !== "string") throw new Error("updateTask title must be a string");
    if (record.note !== undefined && typeof record.note !== "string") throw new Error("updateTask note must be a string");
    const status = statusOf(record.status);
    const priority = priorityOf(record.priority);
    const weight = weightOf(record.weight);
    if (record.title === undefined && status === undefined && priority === undefined && weight === undefined) {
      throw new Error("updateTask requires a change");
    }
    return {
      action: "updateTask",
      taskId: record.taskId,
      ...(record.treeId !== undefined ? { treeId: record.treeId } : {}),
      ...(record.title !== undefined ? { title: record.title } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(weight !== undefined ? { weight } : {}),
      ...(record.note !== undefined ? { note: record.note } : {}),
    };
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

  app.get<{ Params: { id: string } }>("/api/sessions/:id/timeline-state/export", async (request, reply) => {
    try {
      const service = await requireTimeline(request.params.id);
      const view = await service.getView(request.params.id);
      return reply
        .header("content-disposition", `attachment; filename="timeline-${request.params.id}.json"`)
        .type("application/json")
        .send(JSON.stringify(view, null, 2));
    } catch (error) {
      const status = typeof (error as { statusCode?: unknown }).statusCode === "number"
        ? (error as { statusCode: number }).statusCode
        : 400;
      return reply.code(status).send({ error: error instanceof Error ? error.message : "Timeline export failed" });
    }
  });

  app.post<{ Params: { id: string }; Body: unknown }>("/api/sessions/:id/timeline-state/import", { bodyLimit: TIMELINE_IMPORT_BODY_LIMIT }, async (request, reply) => {
    try {
      const sessionId = request.params.id;
      const service = await requireTimeline(sessionId);
      if (ctx.agent.isRunning(sessionId)) throw Object.assign(new Error("Timeline cannot be imported while the agent is running"), { statusCode: 409 });
      const body = recordOf(request.body);
      const value = body && body.data !== undefined ? body.data : request.body;
      const view = await service.importView(sessionId, value);
      return { view };
    } catch (error) {
      const status = typeof (error as { statusCode?: unknown }).statusCode === "number"
        ? (error as { statusCode: number }).statusCode
        : 400;
      return reply.code(status).send({ error: error instanceof Error ? error.message : "Timeline import failed" });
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
      if (action.action === "updateTree") {
        const treeId = await service.updateTree(sessionId, action.treeId, action.title, action.description);
        return { view: await service.getView(sessionId), treeId };
      }
      if (action.action === "addTask") {
        const result = await service.addTask(sessionId, action.treeId, action.title, action.parent, action.priority, action.weight);
        return { view: await service.getView(sessionId), treeId: result.treeId, taskId: result.taskId };
      }
      if (action.action === "updateTask") {
        const treeId = await service.updateTask(sessionId, action.treeId, action.taskId, {
          ...(action.title !== undefined ? { title: action.title } : {}),
          ...(action.status !== undefined ? { status: action.status } : {}),
          ...(action.priority !== undefined ? { priority: action.priority } : {}),
          ...(action.weight !== undefined ? { weight: action.weight } : {}),
          ...(action.note !== undefined ? { note: action.note } : {}),
        });
        return { view: await service.getView(sessionId), treeId, taskId: action.taskId };
      }
      if (action.action === "retireTask") {
        const treeId = await service.retireTask(sessionId, action.treeId, action.taskId, action.note);
        return { view: await service.getView(sessionId), treeId, taskId: action.taskId };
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
