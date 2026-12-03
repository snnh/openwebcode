import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { pruneSessionQueries } from "../app/query-budget";

describe("浏览器 query 缓存会话预算", () => {
  it("保留当前会话与最近使用的会话，移除其它会话的大 payload", () => {
    const client = new QueryClient();
    client.setQueryData(["session", "a"], { messages: ["a"] }, { updatedAt: 100 });
    client.setQueryData(["context", "a"], { entries: [] }, { updatedAt: 100 });
    client.setQueryData(["session", "b"], { messages: ["b"] }, { updatedAt: 300 });
    client.setQueryData(["subagent-transcript", "b", "t1"], { messages: [] }, { updatedAt: 300 });
    client.setQueryData(["session", "current"], { messages: ["c"] }, { updatedAt: 200 });

    expect(pruneSessionQueries(client, "current", 2)).toBe(1);
    expect(client.getQueryData(["session", "a"])).toBeUndefined();
    expect(client.getQueryData(["context", "a"])).toBeUndefined();
    expect(client.getQueryData(["session", "b"])).toBeDefined();
    expect(client.getQueryData(["subagent-transcript", "b", "t1"])).toBeDefined();
    expect(client.getQueryData(["session", "current"])).toBeDefined();
  });

  it("不超过预算时不移除任何会话", () => {
    const client = new QueryClient();
    client.setQueryData(["session", "a"], { messages: [] });
    expect(pruneSessionQueries(client, "a", 4)).toBe(0);
    expect(client.getQueryData(["session", "a"])).toBeDefined();
  });
});
