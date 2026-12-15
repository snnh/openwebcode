import { describe, expect, it } from "vitest";
import { EventBus } from "../src/events/event-bus.js";

/**
 * 常驻内存防护：按 sessionId 键控的记账必须随会话生命周期释放，
 * 否则服务端内存随「历史上创建过的会话数」单调增长。
 */
describe("EventBus 会话序列记账", () => {
  it("session.deleted 释放该会话的 seq 记账", () => {
    const bus = new EventBus();
    const publish = (type: string, sessionId: string) =>
      bus.publish({ source: "session", type, sessionId, payload: {} });

    expect(publish("session.updated", "s1").sessionSeq).toBe(1);
    expect(publish("session.deleted", "s1").sessionSeq).toBe(2);
    // 记账已释放：同 id 再次发布从 1 起算（未释放时会是 3）
    expect(publish("session.updated", "s1").sessionSeq).toBe(1);
  });
});

describe("EventBus 断线重连恢复", () => {
  it("游标大于当前序列（服务重启）必须要求 resync", () => {
    const bus = new EventBus();
    bus.publish({ source: "session", type: "session.updated", sessionId: "s1", payload: {} });
    expect(bus.replay(99)).toMatchObject({ requiresResync: true, latestSeq: 1 });
    expect(bus.replay(99, "s1")).toMatchObject({ requiresResync: true, latestSeq: 1 });
  });

  it("after=0 但历史开头已淘汰时要求 resync（全局/会话一致）", () => {
    const bus = new EventBus(2);
    for (let index = 0; index < 3; index += 1) {
      bus.publish({ source: "session", type: "session.updated", sessionId: "s1", payload: { index } });
    }
    expect(bus.replay(0)).toMatchObject({ requiresResync: true });
    expect(bus.replay(0, "s1")).toMatchObject({ requiresResync: true });
    // 游标紧贴当前保留段起点仍可连续补拉
    expect(bus.replay(2)).toMatchObject({ requiresResync: false });
    expect(bus.replay(2, "s1")).toMatchObject({ requiresResync: false });
  });
});
