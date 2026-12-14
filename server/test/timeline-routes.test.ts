import { describe, expect, it } from "vitest";
import { buildServer } from "../src/app.js";
import type { AgentRunner } from "../src/agent/agent-runner.js";
import type { CoreClient } from "../src/core-client.js";
import { PricingCatalog } from "../src/cost/pricing-catalog.js";
import { EventBus } from "../src/events/event-bus.js";
import { ProviderRegistry } from "../src/providers/provider.js";
import { SessionStore } from "../src/sessions/session-store.js";
import { TimelineService } from "../src/timeline/service.js";
import { tempRoot } from "./helpers/temp-roots.js";

async function appWithTimeline(enabled = true, reportText?: string) {
  const root = await tempRoot("owc-timeline-routes-");
  const sessions = new SessionStore(`${root}/sessions`);
  await sessions.initialize();
  const pricing = new PricingCatalog(`${root}/pricing.json`);
  await pricing.initialize();
  const reportModel = reportText === undefined ? undefined : { configured: true, complete: async () => ({ text: reportText }) };
  const timeline = new TimelineService(sessions, undefined, () => ({ maxTrees: 5, maxTasks: 20 }), () => enabled, reportModel);
  const app = await buildServer({
    core: {} as CoreClient,
    sessions,
    agent: { isRunning: () => false } as unknown as AgentRunner,
    events: new EventBus(),
    providers: new ProviderRegistry(),
    pricing,
    timeline,
  });
  const session = await sessions.create({ cwd: root, provider: "p", model: "m" });
  return { app, sessionId: session.id };
}

describe("Timeline REST", () => {
  it("扩展禁用时 404；启用后建/选/删任务树，非法动作 400", async () => {
    const disabled = await appWithTimeline(false);
    try {
      const response = await disabled.app.inject({ method: "GET", url: `/api/sessions/${disabled.sessionId}/timeline-state` });
      expect(response.statusCode).toBe(404);
    } finally {
      await disabled.app.close();
    }

    const { app, sessionId } = await appWithTimeline(true, "# Report");
    try {
      const empty = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/timeline-state` });
      expect(empty.statusCode).toBe(200);
      expect(empty.json()).toMatchObject({ version: 1, trees: [] });

      const created = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/timeline-state/actions`, payload: { action: "create", title: "Plan" } });
      expect(created.statusCode).toBe(200);
      const body = created.json() as { treeId: string; view: { activeTreeId: string; trees: Array<{ title: string }> } };
      expect(body.treeId).toMatch(/^tree-/);
      expect(body.view).toMatchObject({ activeTreeId: body.treeId, trees: [{ title: "Plan" }] });

      const selected = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/timeline-state/actions`, payload: { action: "select", treeId: body.treeId } });
      expect(selected.statusCode).toBe(200);

      const editedTree = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/timeline-state/actions`, payload: { action: "updateTree", treeId: body.treeId, description: "Imported plan purpose" } });
      expect(editedTree.statusCode).toBe(200);
      expect((editedTree.json() as { view: { trees: Array<{ description: string }> } }).view.trees[0]?.description).toBe("Imported plan purpose");

      const added = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/timeline-state/actions`, payload: { action: "addTask", treeId: body.treeId, title: "Manual task", priority: "P2", weight: 2 } });
      expect(added.statusCode).toBe(200);
      const addedBody = added.json() as { taskId: string; view: { trees: Array<{ tasks: Array<{ id: string; priority: string; weight: number }> }> } };
      expect(addedBody.taskId).toMatch(/^task-/);
      expect(addedBody.view.trees[0]?.tasks[0]).toMatchObject({ id: addedBody.taskId, priority: "P2", weight: 2 });
      const updated = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/timeline-state/actions`, payload: { action: "updateTask", treeId: body.treeId, taskId: addedBody.taskId, status: "done", priority: "P0" } });
      expect(updated.statusCode).toBe(200);
      expect((updated.json() as { view: { trees: Array<{ tasks: Array<{ status: string; priority: string }> }> } }).view.trees[0]?.tasks[0]).toMatchObject({ status: "done", priority: "P0" });

      const annotated = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/timeline-state/actions`, payload: { action: "annotate", treeId: body.treeId, body: "Please check this" } });
      expect(annotated.statusCode).toBe(200);
      const annotation = (annotated.json() as { annotation: { id: string; resolved: boolean } }).annotation;
      expect(annotation).toMatchObject({ resolved: false });
      const resolved = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/timeline-state/actions`, payload: { action: "resolve", annotationId: annotation.id, resolved: true } });
      expect(resolved.statusCode).toBe(200);
      expect((resolved.json() as { annotation: { resolved: boolean } }).annotation.resolved).toBe(true);

      const reported = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/timeline-state/actions`, payload: { action: "report", treeId: body.treeId } });
      expect(reported.statusCode).toBe(200);
      expect(reported.json()).toMatchObject({ report: { treeId: body.treeId, summary: "# Report", stats: { total: 1, progress: 1 } } });

      const exported = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/timeline-state/export` });
      expect(exported.statusCode).toBe(200);
      expect(exported.headers["content-disposition"]).toContain("timeline-");
      const exportedBody = exported.json() as { version: 1; trees: Array<{ id: string; title: string }> };
      expect(exportedBody.trees[0]).toMatchObject({ id: body.treeId, title: "Plan" });
      const imported = await app.inject({
        method: "POST",
        url: `/api/sessions/${sessionId}/timeline-state/import`,
        payload: { data: { ...exportedBody, trees: exportedBody.trees.map((tree) => ({ ...tree, title: "Imported title" })) } },
      });
      expect(imported.statusCode).toBe(200);
      const importedView = (imported.json() as { view: { trees: Array<{ title: string }>; reports?: unknown[]; annotations?: unknown[] } }).view;
      expect(importedView.trees[0]?.title).toBe("Imported title");
      expect(importedView.reports).toHaveLength(1);
      expect(importedView.annotations).toHaveLength(1);
      const invalidImport = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/timeline-state/import`, payload: { data: { version: 1, trees: [{ id: "bad" }] } } });
      expect(invalidImport.statusCode).toBe(400);

      const retired = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/timeline-state/actions`, payload: { action: "retireTask", treeId: body.treeId, taskId: addedBody.taskId } });
      expect(retired.statusCode).toBe(200);
      expect((retired.json() as { view: { trees: Array<{ tasks: Array<{ status: string }> }> } }).view.trees[0]?.tasks[0]?.status).toBe("retired");

      const removed = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/timeline-state/actions`, payload: { action: "remove", treeId: body.treeId } });
      expect(removed.statusCode).toBe(200);
      expect((removed.json() as { view: { trees: unknown[] } }).view.trees).toHaveLength(0);

      const bad = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/timeline-state/actions`, payload: { action: "nope" } });
      expect(bad.statusCode).toBe(400);
      const missing = await app.inject({ method: "GET", url: `/api/sessions/00000000-0000-4000-8000-000000000000/timeline-state` });
      expect(missing.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
