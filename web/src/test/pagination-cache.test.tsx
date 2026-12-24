import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import {
  clearOlderMessages, compatibleOlderMessages, loadOlderMessages, mergeOlderMessages, PAGINATION_MAX_MESSAGES, PAGINATION_MAX_SESSIONS,
  pruneSessionCaches, reconcileOlderMessages, trimOlderMessages, trimPaginationCaches, useOlderMessages, estimateMessageBytes,
} from "../chat/pagination-store";
import { setWebRuntimeMode } from "../lib/runtime-mode";
import { api } from "../lib/api";
import type { ChatMessage, MessagesPage } from "../lib/contracts";
const message = (id: string): ChatMessage => ({ id, role: "user", content: [{ type: "text", text: id }], createdAt: "2026-01-01T00:00:00.000Z" });
const page = (count: number, prefix: string): MessagesPage => ({ messages: Array.from({ length: count }, (_, index) => message(`${prefix}-${index}`)), hasMore: true, totalLines: count });
const timed = (id: string, ms: number): ChatMessage => ({ ...message(id), createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, ms)).toISOString() });
/** 读某会话当前缓存条数（经 store 直接读，避开 Hook 规则） */
const olderCount = (sessionId: string): number => renderHook(() => useOlderMessages(sessionId)).result.current.older.length; beforeEach(() => vi.restoreAllMocks());
describe("分页缓存上限", () => {
  it("单会话截断：未超限原样返回同一引用；超限保留最近部分，hasMore 与游标不动", () => {
    const small = { older: [message("a")], hasMore: false, loading: false }; expect(trimOlderMessages(small)).toBe(small);
    const many = { older: Array.from({ length: PAGINATION_MAX_MESSAGES + 50 }, (_, index) => message(`m${index}`)), hasMore: false, loading: false, cursor: "m0" };
    const trimmed = trimOlderMessages(many);
    expect(trimmed.older).toHaveLength(PAGINATION_MAX_MESSAGES); expect(trimmed.older[0]!.id).toBe("m50");
    // hasMore 只由服务端响应决定（截断复位为真会让「加载更早」永远翻不到头）；游标独立保留
    expect(trimmed.hasMore).toBe(false); expect(trimmed.cursor).toBe("m0");
  });
  it("单会话字节预算：条数未超但字节超限时保留尾部消息", () => {
    const large = (id: string): ChatMessage => ({ id, role: "assistant", content: [{ type: "text", text: "x".repeat(400) }], createdAt: "2026-01-01T00:00:00.000Z" });
    const messages = Array.from({ length: 10 }, (_, index) => large(`m${index}`));
    expect(estimateMessageBytes(messages[0]!)).toBeGreaterThan(400);
    const trimmed = trimOlderMessages({ older: messages, hasMore: false, loading: false }, 100, 1_000);
    expect(trimmed.older.length).toBeGreaterThan(0);
    expect(trimmed.older.length).toBeLessThan(messages.length);
    expect(trimmed.older.at(-1)!.id).toBe("m9");
  });

  it("全局 LRU：只保留最近使用的 N 个会话；未超限返回同一引用", () => {
    const bySession = Object.fromEntries(
      Array.from({ length: PAGINATION_MAX_SESSIONS + 2 }, (_, index) => [`s${index}`, { older: [message(`s${index}`)], hasMore: false, loading: false }]),
    );
    const pruned = pruneSessionCaches(bySession, Object.keys(bySession)); expect(Object.keys(pruned)).toHaveLength(PAGINATION_MAX_SESSIONS);
    expect(pruned.s0).toBeUndefined(); expect(pruned[`s${PAGINATION_MAX_SESSIONS + 1}`]).toBeDefined();
    const small = { s1: { older: [], hasMore: false, loading: false } };
    expect(pruneSessionCaches(small, ["s1"])).toBe(small);
  });
  it("翻页按上限截断后仍用保留游标继续向前（不回退重复请求）；超出会话数上限时释放最久未用的会话", async () => {
    clearOlderMessages("s1");
    const befores: string[] = [];
    vi.spyOn(api, "messagesPage").mockImplementation(async (_sessionId: string, before: string) => { befores.push(before); return page(200, `p${befores.length}`); });
    const rounds = Math.ceil(PAGINATION_MAX_MESSAGES / 200) + 1;
    for (let index = 0; index < rounds; index += 1) await act(async () => { await loadOlderMessages("s1", "seed"); });
    expect(olderCount("s1")).toBe(PAGINATION_MAX_MESSAGES); // 超出部分已从视图释放
    expect(befores[0]).toBe("seed");
    // 第 n 次翻页的 before 必须是上一页的最早一条（游标），而不是截断后列表里的第一条
    expect(befores.at(-1)).toBe(`p${befores.length - 1}-0`);
    vi.spyOn(api, "messagesPage").mockResolvedValue({ ...page(1, "x"), hasMore: false });
    await act(async () => { await loadOlderMessages("s1", "seed"); });
    const state = renderHook(() => useOlderMessages("s1")).result.current; expect(state.hasMore).toBe(false);
    for (let index = 0; index <= PAGINATION_MAX_SESSIONS; index += 1) await act(async () => { await loadOlderMessages(`session-${index}`, "m"); });
    expect(olderCount("s1")).toBe(0);
    for (let index = 0; index <= PAGINATION_MAX_SESSIONS; index += 1) clearOlderMessages(`session-${index}`);
  });

  it("合并旧缓存与最新尾部窗口：按 id 去重、裁掉与尾部重叠及回退后失效的旧消息；对齐缓存丢弃过期条目与在途响应", async () => {
    const older = [timed("m0", 0), timed("m1", 1), timed("m2", 2), timed("m3", 3)];
    const current = [timed("m2", 2), timed("m3", 3), timed("m4", 4)];
    // 刷新后尾部回退/重叠：只保留严格早于尾部且不在尾部里的旧消息，最终按 id 去重
    expect(mergeOlderMessages(older, current).map((item) => item.id)).toEqual(["m0", "m1", "m2", "m3", "m4"]);
    expect(compatibleOlderMessages(older, current).map((item) => item.id)).toEqual(["m0", "m1"]);
    // 尾部回退到旧缓存之前：旧缓存整体失效，不再被拼回
    expect(compatibleOlderMessages(older, [timed("m-2", -2), timed("m-1", -1)])).toEqual([]);
    // 正常追加：旧缓存全部保留
    expect(compatibleOlderMessages(older, [timed("m4", 4)])).toEqual(older);

    // 对齐分页缓存：与最新尾部重叠的旧缓存被裁掉；在途旧响应在 clear 后不再回写
    const id = "reconcile";
    clearOlderMessages(id);
    vi.spyOn(api, "messagesPage").mockResolvedValueOnce({ messages: older, hasMore: true, totalLines: 4 });
    await act(async () => { await loadOlderMessages(id, "seed"); });
    expect(olderCount(id)).toBe(4);
    act(() => reconcileOlderMessages(id, current));
    expect(renderHook(() => useOlderMessages(id)).result.current.older.map((item) => item.id)).toEqual(["m0", "m1"]);
    clearOlderMessages(id);

    let resolveStale!: (value: MessagesPage) => void;
    const staged = new Promise<MessagesPage>((resolve) => { resolveStale = resolve; });
    vi.spyOn(api, "messagesPage").mockReturnValue(staged);
    const inflight = loadOlderMessages("inflight", "seed");
    clearOlderMessages("inflight");
    resolveStale({ messages: [timed("stale", 1)], hasMore: true, totalLines: 1 });
    await act(async () => { await inflight; });
    expect(olderCount("inflight")).toBe(0);
  });

  it("运行模式切换后立即按新预算裁剪已加载分页", async () => {
    const id = "trim-mode-switch";
    setWebRuntimeMode("performance");
    let pageIndex = 0;
    vi.spyOn(api, "messagesPage").mockImplementation(async () => page(200, `p${pageIndex++}`));
    try {
      for (let index = 0; index < 6; index += 1) await act(async () => { await loadOlderMessages(id, "seed"); });
      expect(olderCount(id)).toBe(1200);
      setWebRuntimeMode("memory");
      act(() => trimPaginationCaches());
      expect(olderCount(id)).toBe(1000);
    } finally {
      setWebRuntimeMode("balanced");
      clearOlderMessages(id);
    }
  });
});
