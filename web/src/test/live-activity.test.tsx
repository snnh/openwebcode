import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { LiveActivityBar } from "../chat/cards/LiveActivityBar";

describe("LiveActivityBar 读屏降噪", () => {
  it("仅状态与工具名进入 live region，每秒跳动的耗时 aria-hidden", () => {
    const { container } = render(
      <LiveActivityBar activity={{ state: "streaming", since: Date.now() - 5000, currentTool: "bash", toolCount: 2 }} />,
    );
    expect(screen.getByRole("status").textContent).toBe("正在输出 · bash 等 2 项");
    expect(screen.getByRole("status").textContent).not.toMatch(/\d+(\.\d+)?s|\d+ms/);
    const elapsed = container.querySelector(".live-activity-elapsed");
    expect(elapsed?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector(".live-activity-label")?.getAttribute("aria-hidden")).toBe("true");
  });
});
