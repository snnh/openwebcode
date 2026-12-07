import { describe, expect, it } from "vitest";
import { mapWithConcurrency } from "../src/sessions/store-utils.js";

describe("mapWithConcurrency", () => {
  it("保持输入顺序，且同时运行的任务数不超过上限", async () => {
    let active = 0;
    let maxActive = 0;
    const result = await mapWithConcurrency([1, 2, 3, 4, 5, 6, 7], 2, async (value) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return value * 10;
    });
    expect(result).toEqual([10, 20, 30, 40, 50, 60, 70]);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(await mapWithConcurrency([], 2, async () => 1)).toEqual([]);
  });
});
