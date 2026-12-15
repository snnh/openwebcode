import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CronScheduler } from "../src/cron-scheduler.js";
import { tempRoot } from "./helpers/temp-roots.js";

/** 持久化 cron.json 的损坏输入不应阻断启动，也不应留下 NaN 定时器。 */
describe("CronScheduler 损坏数据恢复", () => {
  it("非法 JSON 不抛错，按空任务启动", async () => {
    const root = await tempRoot("owc-cron-");
    const file = path.join(root, "cron.json");
    await writeFile(file, "{not-json", "utf8");
    const errors: unknown[] = [];
    const scheduler = new CronScheduler({ file, fire: vi.fn(), autoSchedule: false, onError: (error) => errors.push(error) });
    await expect(scheduler.load()).resolves.toBeUndefined();
    await expect(scheduler.list("s1")).resolves.toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it("非法日期/表达式条目被跳过，其余任务仍可加载", async () => {
    const root = await tempRoot("owc-cron-");
    const file = path.join(root, "cron.json");
    await writeFile(file, JSON.stringify({
      version: 1,
      jobs: [
        { id: "bad-date", sessionId: "s1", cron: "* * * * *", prompt: "p", recurring: true, createdAt: "not-a-date" },
        { id: "bad-cron", sessionId: "s1", cron: "not cron", prompt: "p", recurring: true, createdAt: new Date().toISOString() },
        { id: "good", sessionId: "s1", cron: "*/5 * * * *", prompt: "p", recurring: true, createdAt: new Date().toISOString() },
      ],
    }), "utf8");
    const errors: unknown[] = [];
    const scheduler = new CronScheduler({
      file,
      fire: vi.fn(),
      autoSchedule: false,
      now: () => Date.now(),
      onError: (error) => errors.push(error),
    });
    await scheduler.load();
    const jobs = await scheduler.list("s1");
    expect(jobs.map((job) => job.id)).toEqual(["good"]);
    expect(jobs[0]!.nextFireAt).toEqual(expect.any(String));
    expect(errors).toHaveLength(2);
  });
});
