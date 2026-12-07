import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SessionStore } from "../src/sessions/session-store.js";
import { activePathMessages } from "../src/sessions/session-tree.js";
import type { ChatMessage } from "../src/sessions/types.js";
import { tempRoot } from "./helpers/temp-roots.js";

async function storeAt(root: string): Promise<SessionStore> {
  const store = new SessionStore(path.join(root, "sessions"));
  await store.initialize();
  return store;
}

async function newSession(store: SessionStore, cwd = os.tmpdir()): Promise<string> {
  return (await store.create({ cwd, provider: "p", model: "m" })).id;
}

async function seedMessages(store: SessionStore, sessionId: string, count: number): Promise<ChatMessage[]> {
  const messages: ChatMessage[] = [];
  for (let i = 0; i < count; i++) messages.push(await store.appendMessage(sessionId, "user", [{ type: "text", text: `message-${i}` }]));
  return messages;
}

function messagesPathOf(root: string, sessionId: string): string {
  return path.join(root, "sessions", sessionId, "messages.jsonl");
}

/** 全新实例且空缓存地读一遍：缓存路径的 get() 必须与它深度一致 */
async function freshRead(root: string, sessionId: string) {
  return (await storeAt(root)).get(sessionId);
}

describe("SessionStore.appendMessage 并发串行化", () => {
  it("并发追加大消息不交织坏行；单条失败不阻断后续追加", async () => {
    const root = await tempRoot("owc-session-store-");
    const store = await storeAt(root);
    const session = await store.create({ cwd: root, provider: "p", model: "m" });
    // 1MB 级消息底层多次 write，未串行化时最易交织成坏行
    const big = "x".repeat(1024 * 1024);
    await Promise.all(Array.from({ length: 8 }, (_, index) =>
      store.appendMessage(session.id, "user", [{ type: "text", text: `${index}:${big}` }])));
    const lines = (await readFile(messagesPathOf(root, session.id), "utf8")).split("\n").filter((line) => line.trim());
    expect(lines).toHaveLength(8);
    const seen = new Set<string>();
    for (const line of lines) {
      const parsed = JSON.parse(line) as { content: Array<{ text: string }> };
      const match = /^(\d):x+$/.exec(parsed.content[0]!.text); expect(match, "每行必须是完整 JSON 且内容未被其他消息交织").toBeTruthy();
      seen.add(match![1]!);
    }
    expect(seen.size).toBe(8);
    // 对不存在的会话追加失败（readMeta 抛错）后，同一 store 的后续追加仍能落盘
    const other = await newSession(store, root);
    await expect(store.appendMessage("missing-session", "user", [{ type: "text", text: "x" }])).rejects.toThrow();
    await store.appendMessage(other, "user", [{ type: "text", text: "正常消息" }]);
    expect((await store.get(other))!.messages).toHaveLength(1);
  });
});

describe("SessionStore.updateSandboxMode", () => {
  it("sandboxMode undefined 保留现值；显式值落盘；空 setupScript 删除", async () => {
    const root = await tempRoot("owc-sandbox-mode-");
    const store = await storeAt(root);
    const id = await newSession(store, root);
    const preserved = await store.updateSandboxMode(id, "bubblewrap", undefined);
    expect(preserved.sandboxMode).toBe("bubblewrap");
    // sandboxMode 缺省：保留现值；setupScript 照常写入
    expect(await store.updateSandboxMode(id, undefined, "echo hi")).toMatchObject({ sandboxMode: "bubblewrap", setupScript: "echo hi" });
    // setupScript 缺省/空 → 从元数据删除
    const off = await store.updateSandboxMode(id, "off", undefined); expect(off).toMatchObject({ sandboxMode: "off" });
    expect(off).not.toHaveProperty("setupScript");
    // 显式 jobobject/appcontainer 同样真值落盘
    expect((await store.updateSandboxMode(id, "jobobject", undefined)).sandboxMode).toBe("jobobject");
    await store.updateSandboxMode(id, "appcontainer", undefined); expect((await store.get(id))?.sandboxMode).toBe("appcontainer");
  });

  it("本机会话：off 时 fs 根为文件系统根，切沙盒后收敛到 HOME，切回恢复", async () => {
    const root = await tempRoot("owc-local-roots-");
    const store = await storeAt(root);
    const home = path.join(root, "home");
    const fileRoot = path.parse(home).root;
    const session = await store.create({ cwd: home, kind: "local", sandboxMode: "off", provider: "p", model: "m" });
    expect(session.sandboxMode).toBe("off");
    expect(session.sandbox).toMatchObject({ readRoots: [fileRoot], writeRoots: [fileRoot] });

    const sandboxed = await store.updateSandboxMode(session.id, "bubblewrap", undefined);
    expect(sandboxed.sandbox).toMatchObject({ readRoots: [home], writeRoots: [home] });
    const backOff = await store.updateSandboxMode(session.id, "off", undefined);
    expect(backOff.sandbox).toMatchObject({ readRoots: [fileRoot], writeRoots: [fileRoot] });
  });

  it("create 显式落盘平台默认档；Windows 存量缺字段 meta 迁移为 jobobject", async () => {
    const root = await tempRoot("owc-sandbox-migrate-");
    const store = await storeAt(root);
    const session = await store.create({ cwd: root, provider: "p", model: "m" });
    expect(session.sandboxMode).toBe(process.platform === "win32" ? "appcontainer" : "bubblewrap");
    // 新会话默认智能审核；显式档位按传入值落盘
    expect(session.permissionMode).toBe("review");
    expect((await store.create({ cwd: root, provider: "p", model: "m", permissionMode: "ask" })).permissionMode).toBe("ask");
    expect(await store.create({ cwd: root, provider: "p", model: "m", sshCredentials: true, gitCredentials: true }))
      .toMatchObject({ sshCredentials: true, gitCredentials: true });
    // 1.10.0 前的存量 meta：手工写入缺 sandboxMode 的 meta.json
    const legacyId = "00000000-0000-4000-8000-000000000001";
    const legacy = path.join(root, "sessions", legacyId);
    await mkdir(legacy, { recursive: true });
    await writeFile(path.join(legacy, "meta.json"), JSON.stringify({
      id: legacyId, cwd: root, provider: "p", model: "m", title: "legacy",
      createdAt: "2025-01-01T00:00:00.000Z", updatedAt: "2025-01-01T00:00:00.000Z",
    }), "utf8");
    await writeFile(path.join(legacy, "messages.jsonl"), "", "utf8");
    const loaded = await store.get(legacyId);
    // 存量 meta 不补写权限档：运行期仍 fallback ask，避免静默改变旧会话
    expect(loaded?.permissionMode).toBeUndefined();
    if (process.platform === "win32") {
      // Windows 存量保持创建时的 Job Object 档位（一次性补写），不被静默改判 AppContainer
      expect(loaded?.sandboxMode).toBe("jobobject");
      expect(JSON.parse(await readFile(path.join(legacy, "meta.json"), "utf8"))).toMatchObject({ sandboxMode: "jobobject" });
    } else {
      // POSIX 存量不迁移：缺省即当前默认后端
      expect(loaded?.sandboxMode).toBeUndefined();
    }
  });
});

describe("会话分页", () => {
  it("getTail 边界（超限截尾/不足全量/空会话）与追加后的增量索引", async () => {
    const store = await storeAt(await tempRoot("owc-page-"));
    const big = await newSession(store);
    const all = await seedMessages(store, big, 250);
    const tail = await store.getTail(big, 100); expect(tail!.messages).toHaveLength(100);
    expect(tail!.messages[0]!.id).toBe(all[150]!.id); expect(tail!.messages[99]!.id).toBe(all[249]!.id);
    expect(tail!.hasMoreMessages).toBe(true); expect(tail!.messageCount).toBe(250);
    const small = await newSession(store);
    await seedMessages(store, small, 30);
    const few = await store.getTail(small, 100); expect(few!.messages).toHaveLength(30);
    expect(few).toMatchObject({ hasMoreMessages: false, messageCount: 30 });
    expect(await store.getTail(await newSession(store), 100)).toMatchObject({ messages: [], hasMoreMessages: false, messageCount: 0 });
    // 追加穿透已建立的尾部索引
    const appended = await store.appendMessage(big, "user", [{ type: "text", text: "after-index" }]);
    const after = await store.getTail(big, 100); expect(after?.messageCount).toBe(251);
    expect(after?.messages.at(-1)?.id).toBe(appended.id); expect(after?.messages[0]?.id).toBe(tail!.messages[1]!.id);
  });

  it("getMessagesBefore 分页边界与 tail→load more 链", async () => {
    const store = await storeAt(await tempRoot("owc-page-"));
    const session = await newSession(store);
    const all = await seedMessages(store, session, 250);
    const page = await store.getMessagesBefore(session, all[200]!.id, 50);
    expect(page!.messages.map((message) => message.id)).toEqual(all.slice(150, 200).map((message) => message.id));
    expect(page).toMatchObject({ hasMore: true, totalLines: 250 });
    const nearStart = await store.getMessagesBefore(session, all[10]!.id, 50);
    expect(nearStart!.messages.map((message) => message.id)).toEqual(all.slice(0, 10).map((message) => message.id));
    expect(nearStart!.hasMore).toBe(false);
    expect(await store.getMessagesBefore(session, "nonexistent-id", 50)).toMatchObject({ messages: [], hasMore: false });
    expect(await store.getMessagesBefore("00000000-0000-4000-8000-000000000000", "some-msg-id", 50)).toBeUndefined();
    // 连续翻页：100 + 100 + 50 覆盖全部消息
    const tail = await store.getTail(session, 100);
    const page1 = await store.getMessagesBefore(session, tail!.messages[0]!.id, 100);
    const page2 = await store.getMessagesBefore(session, page1!.messages[0]!.id, 100);
    expect(page1!.messages[0]!.id).toBe(all[50]!.id); expect(page1!.hasMore).toBe(true); expect(page2!.messages).toHaveLength(50);
    expect(page2!.messages[0]!.id).toBe(all[0]!.id); expect(page2!.hasMore).toBe(false);
    expect(tail!.messages.length + page1!.messages.length + page2!.messages.length).toBe(250);
  });

  it("list() 上报恢复状态：尾行损坏 / 整体缺失 / 健康", async () => {
    const root = await tempRoot("owc-page-");
    const store = await storeAt(root);
    const healthy = await newSession(store);
    await seedMessages(store, healthy, 100);
    const session = await newSession(store);
    await writeFile(messagesPathOf(root, session), `${JSON.stringify({ id: "valid", role: "user", content: [], createdAt: "x" })}\n{corrupt`, "utf8");
    const list = await store.list();
    expect(list.find((item) => item.id === session)?.recovery).toMatchObject({ state: "recovered" });
    // 健康会话 list() 不解析全部消息，不带 recovery
    expect(list.find((item) => item.id === healthy)).not.toHaveProperty("recovery");
    // 恢复尾检查按 size+mtime+ctime 指纹缓存：重复 list() 复用结果，文件改写后自动重检
    expect((await store.list()).find((item) => item.id === session)?.recovery).toMatchObject({ state: "recovered" });
    await writeFile(messagesPathOf(root, session), `${JSON.stringify({ id: "valid-2", role: "user", content: [], createdAt: "x" })}\n`, "utf8");
    expect((await store.list()).find((item) => item.id === session)).not.toHaveProperty("recovery");
    const { rm } = await import("node:fs/promises");
    await rm(messagesPathOf(root, session));
    expect((await store.list()).find((item) => item.id === session)?.recovery).toMatchObject({ state: "needs_repair" });
  });
});
describe("readMessages 整表缓存的等价性", () => {
  it("append-through（含 parentId 链）与绕过 SessionStore 的外部写入后，缓存读取等于全新实例", async () => {
    const root = await tempRoot("owc-msgcache-");
    const store = await storeAt(root);
    const session = await newSession(store);
    await seedMessages(store, session, 10);
    await store.get(session); // 建立缓存
    const assistant = await store.appendMessage(session, "assistant", [
      { type: "text", text: "reply" },
      { type: "tool_call", id: "call_1", name: "read_file", input: { path: "a.ts" } },
    ]);
    await store.appendMessage(session, "tool", [{ type: "tool_result", toolCallId: "call_1", content: "ok", isError: false }]);
    const cached = await store.get(session); expect(cached).toEqual(await freshRead(root, session));
    expect(cached!.messages).toHaveLength(12); expect(cached!.messages.at(-2)!.id).toBe(assistant.id);
    expect(cached!.messages.at(-2)!.parentId).toBe(cached!.messages.at(-3)!.id);
    expect(cached!.messages.at(-1)!.parentId).toBe(assistant.id);
    // 外部追加使缓存失效，且外部消息无 parentId 时派生链接到前一条
    const externalSession = await newSession(store);
    await seedMessages(store, externalSession, 5);
    await store.get(externalSession);
    await appendFile(messagesPathOf(root, externalSession), `${JSON.stringify({
      id: "00000000-0000-4000-8000-0000000000aa", role: "user", content: [{ type: "text", text: "external" }], createdAt: new Date().toISOString(),
    })}\n`, "utf8");
    const afterExternal = await store.get(externalSession); expect(afterExternal).toEqual(await freshRead(root, externalSession));
    expect(afterExternal!.messages).toHaveLength(6);
    expect(afterExternal!.messages.at(-1)!.parentId).toBe(afterExternal!.messages.at(-2)!.id);
  });

  it("steering 显式 lineage 与旧线性日志的 parentId 派生在缓存路径下保持一致", async () => {
    const root = await tempRoot("owc-msgcache-");
    const store = await storeAt(root);
    // steering/follow-up 插入走 appendMessage + 显式 lineage
    const session = await newSession(store);
    const seeded = await seedMessages(store, session, 5);
    await store.get(session);
    const steered = await store.appendMessage(session, "user", [{ type: "text", text: "steer" }], {
      parentId: seeded[2]!.id, runId: "run-1", turnId: "turn-1",
    });
    const cached = await store.get(session); expect(cached).toEqual(await freshRead(root, session));
    expect(cached!.messages.at(-1)).toMatchObject({ id: steered.id, parentId: seeded[2]!.id, runId: "run-1", turnId: "turn-1" });
    // 无 parentId 的旧线性日志：读取时派生父链，且缓存命中后保持稳定
    const legacy = await newSession(store);
    await writeFile(messagesPathOf(root, legacy), ["a", "b", "c"].map((text, i) => JSON.stringify({
      id: `00000000-0000-4000-8000-00000000000${i}`, role: "user", content: [{ type: "text", text }], createdAt: "2026-01-01T00:00:00.000Z",
    })).join("\n") + "\n", "utf8");
    const first = await store.get(legacy);
    const second = await store.get(legacy); expect(first).toEqual(await freshRead(root, legacy)); expect(second).toEqual(first);
    expect(second!.messages[0]!.parentId).toBeUndefined(); expect(second!.messages[1]!.parentId).toBe(second!.messages[0]!.id);
    expect(second!.messages[2]!.parentId).toBe(second!.messages[1]!.id);
  });
  // B1 回归：截断（检查点回退）后不重置 activeLeafId 会留下悬空父链，
  // 后续 appendMessage 的 parentId 指向已删消息，模型上下文只剩新消息。
  it("truncateMessages 使缓存与分页索引失效，且回退后接续追加保持活动路径完整", async () => {
    const root = await tempRoot("owc-msgcache-");
    const store = await storeAt(root);
    const session = await newSession(store);
    const early = await seedMessages(store, session, 3);
    expect((await store.getTail(session, 2))!.messages.map((message) => message.id)).toEqual([early[1]!.id, early[2]!.id]);
    await store.appendMessage(session, "assistant", [{ type: "text", text: "later-1" }]);
    const later = await store.appendMessage(session, "user", [{ type: "text", text: "later-2" }]);
    await store.truncateMessages(session, 3); // 与 POST /checkpoints/:id/restore 的消息侧动作一致
    // 分页索引按新文件重建：已截掉的消息不再可定位
    expect((await store.getMessagesBefore(session, later.id, 10))!.messages).toEqual([]);
    const afterRestore = await store.appendMessage(session, "user", [{ type: "text", text: "after-restore" }]);
    const detail = await store.get(session); expect(detail!.messages).toHaveLength(4);
    expect(detail!.activeLeafId).toBe(afterRestore.id); expect(afterRestore.parentId).toBe(early[2]!.id);
    expect(activePathMessages(detail!.messages, detail!.activeLeafId).map((message) => message.id))
      .toEqual([early[0]!.id, early[1]!.id, early[2]!.id, afterRestore.id]);
    expect(detail).toEqual(await freshRead(root, session));
    expect((await store.getTail(session, 10))!.messages.map((message) => message.id))
      .toEqual([early[0]!.id, early[1]!.id, early[2]!.id, afterRestore.id]);
  });

  it("truncateMessages 可恢复指定活动叶子；叶子不在保留前缀时拒绝且不写盘", async () => {
    const root = await tempRoot("owc-msgcache-leaf-");
    const store = await storeAt(root);
    const session = await newSession(store);
    const messages = await seedMessages(store, session, 4);
    await store.truncateMessages(session, 4, messages[1]!.id);
    expect((await store.get(session))!.activeLeafId).toBe(messages[1]!.id);
    const before = await readFile(messagesPathOf(root, session), "utf8");
    await expect(store.truncateMessages(session, 2, messages[3]!.id)).rejects.toThrow(/active leaf/);
    expect(await readFile(messagesPathOf(root, session), "utf8")).toBe(before);
    expect((await store.get(session))!.activeLeafId).toBe(messages[1]!.id);
  });

  it("损坏尾行 / 中间行 / 整体缺失：recovery 状态与缓存读取一致", async () => {
    const root = await tempRoot("owc-msgcache-");
    const store = await storeAt(root);
    const tailCorrupt = await newSession(store);
    await seedMessages(store, tailCorrupt, 5);
    await appendFile(messagesPathOf(root, tailCorrupt), "{corrupt-tail", "utf8");
    const cached = await store.get(tailCorrupt); expect(cached).toEqual(await freshRead(root, tailCorrupt));
    expect(cached).toMatchObject({ recovery: { state: "recovered" } }); expect(cached!.messages).toHaveLength(5);
    expect(await store.get(tailCorrupt)).toEqual(cached);
    const middleCorrupt = await newSession(store);
    await seedMessages(store, middleCorrupt, 5);
    await store.get(middleCorrupt);
    const lines = (await readFile(messagesPathOf(root, middleCorrupt), "utf8")).split("\n");
    lines[2] = "{corrupt-middle";
    await writeFile(messagesPathOf(root, middleCorrupt), lines.join("\n"), "utf8");
    const middle = await store.get(middleCorrupt); expect(middle).toEqual(await freshRead(root, middleCorrupt));
    expect(middle).toMatchObject({ recovery: { state: "needs_repair" } }); expect(middle!.messages).toHaveLength(4);
    const { rm } = await import("node:fs/promises");
    const missing = await newSession(store);
    await rm(messagesPathOf(root, missing));
    expect(await store.get(missing)).toMatchObject({ recovery: { state: "needs_repair", message: "messages.jsonl is missing" }, messages: [] });
    await appendFile(messagesPathOf(root, missing), `${JSON.stringify({ id: "00000000-0000-4000-8000-0000000000bb", role: "user", content: [], createdAt: "x" })}\n`, "utf8");
    const restored = await store.get(missing); expect(restored).toEqual(await freshRead(root, missing));
    expect(restored!.messages).toHaveLength(1); expect(restored!.recovery).toBeUndefined();
  });

  it("追加前修复损坏的尾部记录，而不是把坏行埋进中间", async () => {
    const root = await tempRoot("owc-msgcache-");
    const store = await storeAt(root);
    const session = await newSession(store);
    await seedMessages(store, session, 5);
    await appendFile(messagesPathOf(root, session), "{corrupt-tail\n", "utf8");
    await store.get(session); // 缓存 recovery=recovered（已知尾行损坏）
    await store.appendMessage(session, "user", [{ type: "text", text: "after-corrupt" }]);
    const cached = await store.get(session); expect(cached).toEqual(await freshRead(root, session));
    expect(cached!.recovery).toBeUndefined(); expect(cached!.messages).toHaveLength(6);
    expect(await readFile(messagesPathOf(root, session), "utf8")).not.toContain("corrupt-tail");
  });

  it("追加前修复被中断的尾部记录：残缺字节丢弃，缺终止换行只补换行", async () => {
    const root = await tempRoot("owc-msgcache-");
    const store = await storeAt(root);
    // 崩在行中：末记录是无终止换行的残缺字节
    const broken = await newSession(store);
    await seedMessages(store, broken, 3);
    await appendFile(messagesPathOf(root, broken), '{"id":"partial","role":"user"', "utf8");
    const freshStore = await storeAt(root); // 全新实例：无内存缓存，靠「末字节不是 \n」识别
    await freshStore.appendMessage(broken, "user", [{ type: "text", text: "after-partial" }]);
    expect(await readFile(messagesPathOf(root, broken), "utf8")).not.toContain('"id":"partial"');
    const repaired = await freshStore.get(broken); expect(repaired!.recovery).toBeUndefined();
    expect(repaired!.messages).toHaveLength(4);
    // 末记录完整但缺终止换行（崩在写 \n 之前）：只补换行，不丢记录也不与下一条拼行
    const unterminated = await newSession(store);
    const kept = await seedMessages(store, unterminated, 2);
    await writeFile(messagesPathOf(root, unterminated), JSON.stringify(kept[1]), "utf8");
    const storeB = await storeAt(root);
    await storeB.appendMessage(unterminated, "user", [{ type: "text", text: "third" }]);
    const lines = (await readFile(messagesPathOf(root, unterminated), "utf8")).split("\n").filter((line) => line.trim());
    expect(lines).toHaveLength(2); expect((JSON.parse(lines[0]!) as { id: string }).id).toBe(kept[1]!.id);
    const detail = await storeB.get(unterminated); expect(detail!.recovery).toBeUndefined();
    expect(detail!.messages).toHaveLength(2);
  });

  it("并发会话缓存不串味；调用方改动返回的数组不污染缓存", async () => {
    const root = await tempRoot("owc-msgcache-");
    const store = await storeAt(root);
    const a = await newSession(store);
    const b = await newSession(store);
    await seedMessages(store, a, 5);
    await seedMessages(store, b, 7);
    await store.get(a);
    await store.get(b);
    await store.appendMessage(a, "user", [{ type: "text", text: "only-a" }]);
    const cachedA = await store.get(a);
    const cachedB = await store.get(b); expect(cachedA).toEqual(await freshRead(root, a));
    expect(cachedB).toEqual(await freshRead(root, b)); expect(cachedA!.messages).toHaveLength(6);
    expect(cachedB!.messages).toHaveLength(7);
    cachedA!.messages.push({ id: "fake", role: "user", content: [], createdAt: "x" } as ChatMessage);
    cachedA!.messages.splice(0, 2);
    const second = await store.get(a); expect(second!.messages).toHaveLength(6); expect(second).toEqual(await freshRead(root, a));
  });
});

describe("活跃 run 的消息缓存钉住（pinMessages/unpinMessages）", () => {
  it("超限大会话未钉住时不驻留；钉住后常驻、跳过空闲清扫，解除后立即逐出", async () => {
    const root = await tempRoot("owc-msgpin-");
    const store = await storeAt(root);
    const session = await newSession(store, root);
    // 超过单会话缓存上限（48MB 堆 ≈ 16MB 文件）的大会话：5 × 4MB 文本
    const big = "x".repeat(4 * 1024 * 1024);
    for (let i = 0; i < 5; i += 1) await store.appendMessage(session, "user", [{ type: "text", text: big }]);

    // 普通纪律：超限会话读取后不驻留（60MB 会话每轮整表重解析的旧行为）
    await store.get(session);
    expect(store.messagesCacheStats().entries).toBe(0);

    // 钉住后：绕过单会话上限建立常驻缓存
    store.pinMessages(session);
    await store.get(session);
    expect(store.messagesCacheStats()).toMatchObject({ entries: 1, pinned: 1 });
    // 空闲清扫跳过钉住条目（lastAccess 远超阈值也不逐出）
    expect(store.sweepIdleCaches(Date.now() + 24 * 3600 * 1000)).toBe(0);
    expect(store.messagesCacheStats().entries).toBe(1);
    // 钉住期间 append 穿透保持缓存与磁盘一致（大会话也走增量，不失效重读）
    await store.appendMessage(session, "assistant", [{ type: "text", text: "tail" }]);
    expect(await store.get(session)).toEqual(await freshRead(root, session));

    // 解除钉住：超限条目立即按普通纪律逐出
    store.unpinMessages(session);
    expect(store.messagesCacheStats()).toMatchObject({ entries: 0, pinned: 0 });
  });

  it("普通大小会话钉住/解除不改变常规缓存行为；解除后仍驻留", async () => {
    const root = await tempRoot("owc-msgpin-small-");
    const store = await storeAt(root);
    const session = await newSession(store, root);
    await seedMessages(store, session, 3);
    store.pinMessages(session);
    await store.get(session);
    expect(store.messagesCacheStats()).toMatchObject({ entries: 1, pinned: 1 });
    store.unpinMessages(session);
    // 未超限：解除后仍按普通 LRU 驻留
    expect(store.messagesCacheStats()).toMatchObject({ entries: 1, pinned: 0 });
    // 幂等：重复解除无害
    store.unpinMessages(session);
    expect(store.messagesCacheStats().entries).toBe(1);
  });

  it("钉住条目参与总量记账但不成为逐出受害者：超限时挤掉其他未钉住条目", async () => {
    const root = await tempRoot("owc-msgpin-evict-");
    const store = await storeAt(root);
    const pinned = await newSession(store, root);
    const big = "x".repeat(4 * 1024 * 1024);
    for (let i = 0; i < 5; i += 1) await store.appendMessage(pinned, "user", [{ type: "text", text: big }]);
    store.pinMessages(pinned);
    await store.get(pinned); // ~60MB 堆 pinned 常驻

    // 再建 4 个同样超限级的大会话（未钉住）：总量远超 192MB 上限
    const others: string[] = [];
    for (let s = 0; s < 4; s += 1) {
      const other = await newSession(store, root);
      for (let i = 0; i < 5; i += 1) await store.appendMessage(other, "user", [{ type: "text", text: big }]);
      await store.get(other);
      others.push(other);
    }
    // 未钉住的超限会话本就不入缓存；pinned 的必须始终在
    const stats = store.messagesCacheStats();
    expect(stats.pinned).toBe(1);
    expect(stats.bytes).toBeGreaterThan(48 * 1024 * 1024);
    // 小会话补进来后总量进一步上升，逐出也不碰 pinned
    const small = await newSession(store, root);
    await seedMessages(store, small, 3);
    await store.get(small);
    const after = store.messagesCacheStats();
    expect(after.pinned).toBe(1);
    // pinned 内容仍是正确的（没有被挤掉后重读盘的迹象：数据与全新实例一致）
    expect(await store.get(pinned)).toEqual(await freshRead(root, pinned));
  });
});

/** 运行时可达的私有缓存字段（private 只在类型层面隐藏）。 */
interface MessagesCacheProbe {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  lastAccess: number;
  weight: number;
  messages: ChatMessage[];
}

interface MessagesCacheInternals {
  messagesCache: Map<string, MessagesCacheProbe>;
  messagesCacheBytes: number;
  touchMessagesCache(id: string, entry: MessagesCacheProbe): void;
}

/** 源码里的兜底上限（768MB 堆）：断言越线/未越线的前置条件，而非只硬编码期望值。 */
const PINNED_TOTAL_CAP = 768 * 1024 * 1024;

describe("pinned 消息缓存的累计兜底上限（多大会话并发 run 防 OOM）", () => {
  /**
   * 两个真实 pinned 大会话，但权重按合成值记账：真要越线就得往磁盘写 >256MB 的
   * messages.jsonl（≈768MB 堆），测试进程自己会先 OOM，故直接在缓存路径上驱动记账。
   */
  async function twoHeavyPinned(weightPerEntry: number): Promise<{
    root: string; store: SessionStore; oldest: string; newest: string; internals: MessagesCacheInternals;
  }> {
    const root = await tempRoot("owc-msgpin-cap-");
    const store = await storeAt(root);
    const oldest = await newSession(store, root);
    const newest = await newSession(store, root);
    for (const id of [oldest, newest]) {
      await seedMessages(store, id, 2);
      store.pinMessages(id);
      await store.get(id); // 真实建立 pinned 缓存条目（内容与磁盘一致）
    }
    const internals = store as unknown as MessagesCacheInternals;
    for (const id of [oldest, newest]) {
      const entry = internals.messagesCache.get(id)!;
      internals.messagesCacheBytes += weightPerEntry - entry.weight;
      entry.weight = weightPerEntry;
    }
    return { root, store, oldest, newest, internals };
  }

  it("累计未越过兜底上限时仍不逐出 pinned（活跃 run 优先）", async () => {
    const each = 300 * 1024 * 1024;
    expect(each * 2).toBeLessThanOrEqual(PINNED_TOTAL_CAP); // 前置条件：未越线
    const { store, newest, internals } = await twoHeavyPinned(each);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      // 触发一次逐出裁决（touchMessagesCache 末尾即 evictOverflow）
      internals.touchMessagesCache(newest, internals.messagesCache.get(newest)!);
      expect(store.messagesCacheStats()).toMatchObject({ entries: 2, pinned: 2, bytes: 600 * 1024 * 1024 });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("多个大会话并发 run 越过兜底上限：逐出最旧 pinned 并 warn，不放弃逐出走向 OOM", async () => {
    const each = 400 * 1024 * 1024;
    expect(each * 2).toBeGreaterThan(PINNED_TOTAL_CAP); // 前置条件：两个 pinned 大会话累计 800MB 已越线
    const { root, store, oldest, newest, internals } = await twoHeavyPinned(each);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      internals.touchMessagesCache(newest, internals.messagesCache.get(newest)!);
      // 只逐出最旧的一个（Map 迭代序）：总量回落到上限内即停手，新 pinned 条目保留
      expect(store.messagesCacheStats()).toMatchObject({ entries: 1, pinned: 1, bytes: 400 * 1024 * 1024 });
      expect(internals.messagesCache.has(oldest)).toBe(false);
      expect(internals.messagesCache.has(newest)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1); // 每次逐出最多 warn 一条
      expect(warn.mock.calls.map((call) => call.map((part) => String(part)).join(" ")).join("\n")).toContain("768MB");
      // 被逐出的 pinned 会话内容仍可正确重读（代价只是下一轮重新解析，不丢数据）
      expect(await store.get(oldest)).toEqual(await freshRead(root, oldest));
    } finally {
      warn.mockRestore();
    }
  });

  it("逐出到上限内即停手：三个 pinned 大会话只逐出必要的那些", async () => {
    const root = await tempRoot("owc-msgpin-cap3-");
    const store = await storeAt(root);
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const id = await newSession(store, root);
      await seedMessages(store, id, 2);
      store.pinMessages(id);
      await store.get(id);
      ids.push(id);
    }
    const internals = store as unknown as MessagesCacheInternals;
    const weightPerEntry = 300 * 1024 * 1024; // 3 × 300MB = 900MB
    expect(weightPerEntry * 3).toBeGreaterThan(PINNED_TOTAL_CAP); // 前置条件：已越线
    for (const id of ids) {
      const entry = internals.messagesCache.get(id)!;
      internals.messagesCacheBytes += weightPerEntry - entry.weight;
      entry.weight = weightPerEntry;
    }
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      internals.touchMessagesCache(ids[2]!, internals.messagesCache.get(ids[2]!)!);
      // 逐出最旧一个后 600MB ≤ 768MB：不再继续逐出（活跃 run 优先只在越线时让位）
      expect(store.messagesCacheStats()).toMatchObject({ entries: 2, pinned: 2, bytes: 600 * 1024 * 1024 });
      expect(internals.messagesCache.has(ids[0]!)).toBe(false);
      expect(internals.messagesCache.has(ids[1]!)).toBe(true);
      expect(internals.messagesCache.has(ids[2]!)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("SessionStore.getTail 注入消息计数", () => {
  it("messageCount 排除 inj: 注入行，供前端分页偏移使用", async () => {
    const root = await tempRoot("owc-session-injection-count-");
    const store = await storeAt(root);
    const session = await newSession(store);
    const file = messagesPathOf(root, session);
    await appendFile(file, `${JSON.stringify({ id: "inj:mode", role: "user", content: [{ type: "text", text: "mode" }], createdAt: "2026-01-01T00:00:00.000Z" })}\n`, "utf8");
    await store.appendMessage(session, "user", [{ type: "text", text: "visible" }]);
    const tail = await store.getTail(session, 10);
    expect(tail?.messages).toHaveLength(2);
    expect(tail?.messageCount).toBe(1);
    // 索引已建立后追加 inj 行：增量扫描维护计数，不退化为全量 key 遍历。
    await appendFile(file, `${JSON.stringify({ id: "inj:mode:2", role: "user", content: [{ type: "text", text: "mode-2" }], createdAt: "2026-01-01T00:00:01.000Z" })}\n`, "utf8");
    await store.appendMessage(session, "user", [{ type: "text", text: "visible-2" }]);
    expect((await store.getTail(session, 10))?.messageCount).toBe(2);
  });
});
