import path from "node:path";
import { describe, expect, it } from "vitest";
import { Compactor, extractInstructions, validateCompactionOutput } from "../src/context/compactor.js";
import { parseSedimentSections } from "../src/memory.js";
import type { FastModelClient } from "../src/fast-model.js";
import { SessionStore } from "../src/sessions/session-store.js";
import { tempRoot } from "./helpers/temp-roots.js";

/** 规则降级路径不需要真实快速模型；只验证边界计算。 */
const noFastModel = { configured: false } as unknown as FastModelClient;

async function seeded(prefix: string, count: number): Promise<{ store: SessionStore; sessionId: string; ids: string[] }> {
  const root = await tempRoot(prefix);
  const store = new SessionStore(path.join(root, "sessions"));
  await store.initialize();
  const session = await store.create({ cwd: root, provider: "test", model: "test" });
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const message = await store.appendMessage(session.id, index % 2 === 0 ? "user" : "assistant", [
      { type: "text", text: `message ${index} ${"x".repeat(1_000)}` },
    ]);
    ids.push(message.id);
  }
  return { store, sessionId: session.id, ids };
}

describe("Compactor 自动压缩边界", () => {
  it("keepTailTokens 在最近消息超大时压缩更多尾部，而不是被固定 10 条卡死", async () => {
    const { store, sessionId, ids } = await seeded("owc-compactor-tail-", 20);
    const compactor = new Compactor(store, noFastModel);
    const result = await compactor.compact(sessionId, "overview", {
      forced: true,
      keepTailTokens: 600,
    });
    expect(result.changed).toBe(true);
    expect(result.uptoIndex).toBeGreaterThan(10);
    expect(result.uptoMessageId).toBe(ids[result.uptoIndex! - 1]);
  });

  it("protectFromMessageId 阻止压缩本轮触发消息", async () => {
    const { store, sessionId, ids } = await seeded("owc-compactor-protect-", 20);
    const compactor = new Compactor(store, noFastModel);
    const result = await compactor.compact(sessionId, "overview", {
      forced: true,
      keepTail: 1,
      protectFromMessageId: ids[15],
    });
    expect(result.changed).toBe(true);
    expect(result.uptoIndex).toBeLessThanOrEqual(15);
  });
});


describe("Compactor Pi 英文摘要格式", () => {
  it("接受 Pi 六段格式并提取指令与记忆沉淀，同时兼容中文格式", () => {
    const piSummary = [
      "## Goal", "Ship the Pi preset",
      "", "## Constraints & Preferences", "- Keep API stable", "- (none)",
      "", "## Progress", "### Done", "- [x] Preset added",
      "", "## Key Decisions", "- **Use English format**: preserve Pi structure",
      "", "## Next Steps", "1. Verify build",
      "", "## Critical Context", "- src/agent/batch-edit.ts",
    ].join("\n");
    expect(validateCompactionOutput("overview", piSummary, piSummary.length)).toBeUndefined();
    expect(extractInstructions(piSummary)).toEqual(["Keep API stable"]);
    expect(parseSedimentSections(piSummary)).toEqual(["**Use English format**: preserve Pi structure", "src/agent/batch-edit.ts"]);

    const zhSummary = [
      "目标：", "- 修复 bug", "行动：", "- 改代码", "修改文件：", "- src/a.ts",
      "关键发现：", "- 根因在 A", "未决事项：", "- 待回归", "用户明确指令：", "- 不要改接口",
    ].join("\n");
    expect(validateCompactionOutput("overview", zhSummary, zhSummary.length)).toBeUndefined();
    expect(extractInstructions(zhSummary)).toEqual(["不要改接口"]);
    expect(parseSedimentSections(zhSummary)).toEqual(["根因在 A", "待回归"]);
  });
});
