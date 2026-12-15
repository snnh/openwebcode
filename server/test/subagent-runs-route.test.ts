import { describe, expect, it } from "vitest";
import { makeAgentHarness } from "./helpers/agent-harness.js";

describe("GET /api/sessions/:id/subagents 运行快照", () => {
  it("跟踪 started/progress/finished，返回运行中与终态；context.cleared 后清空；未知会话 404", async () => {
    const harness = await makeAgentHarness({ tempPrefix: "owc-subagent-runs-" });
    const sessionId = harness.session.id;
    const publish = (type: string, payload: Record<string, unknown>): void => {
      harness.events.publish({ source: "agent", type, sessionId, payload });
    };
    try {
      publish("subagent.started", {
        toolCallId: "call-1", taskId: "task-1", prompt: "探索目录", agent: "explore",
        role: "fast", model: "test-model", swarm: { index: 1, total: 2 },
      });
      publish("subagent.progress", { toolCallId: "call-1", taskId: "task-1", turns: 2, toolsUsed: ["read_file"] });
      let response = await harness.app.inject({ method: "GET", url: `/api/sessions/${sessionId}/subagents` });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        runs: [{
          taskId: "task-1", toolCallId: "call-1", prompt: "探索目录", agent: "explore",
          role: "fast", model: "test-model", swarm: { index: 1, total: 2 },
          status: "running", turns: 2, toolsUsed: ["read_file"],
        }],
      });

      publish("subagent.finished", {
        toolCallId: "call-1", taskId: "task-1", status: "failed", turns: 3,
        toolsUsed: ["read_file", "grep"], error: "boom",
      });
      publish("subagent.started", { toolCallId: "manual-2", taskId: "task-2", prompt: "手动任务", agent: "general" });
      response = await harness.app.inject({ method: "GET", url: `/api/sessions/${sessionId}/subagents` });
      expect(response.json().runs).toEqual([
        {
          taskId: "task-1", toolCallId: "call-1", prompt: "探索目录", agent: "explore",
          role: "fast", model: "test-model", swarm: { index: 1, total: 2 },
          status: "failed", turns: 3, toolsUsed: ["read_file", "grep"], error: "boom",
        },
        { taskId: "task-2", toolCallId: "manual-2", prompt: "手动任务", agent: "general", status: "running", turns: 0, toolsUsed: [] },
      ]);

      publish("context.cleared", {});
      response = await harness.app.inject({ method: "GET", url: `/api/sessions/${sessionId}/subagents` });
      expect(response.json()).toEqual({ runs: [] });

      const missing = await harness.app.inject({ method: "GET", url: "/api/sessions/00000000-0000-4000-8000-000000000000/subagents" });
      expect(missing.statusCode).toBe(404);
    } finally {
      await harness.app.close();
    }
  });
});
