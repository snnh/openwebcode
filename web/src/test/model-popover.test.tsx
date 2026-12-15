import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ModelMenu } from "../composer/popovers";
import { makeModelProfile } from "./helpers/fixtures";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const baseProps: Omit<Parameters<typeof ModelMenu>[0], "selectableModels"> & { selectableModels: ReturnType<typeof makeModelProfile>[] } = {
  current: { provider: "anthropic", model: "claude-opus-4-8" },
  selectableModels: [
    makeModelProfile(),
    makeModelProfile({ id: "gpt-6.3", provider: "openai", capabilities: { thinking: ["enabled", "disabled"], effort: ["low", "high"], modalities: ["text"], imageOutput: false, tools: true, serviceTiers: ["priority"], reasoningModes: ["standard", "pro"], persistentReasoning: true, background: true } }),
  ],
  selectionUnavailable: false,
  effortLevels: ["low", "high"],
  showEffortSlider: true,
  thinkingOn: true,
  currentEffort: "high",
  defaultOnValue: "mode:adaptive",
  thinkingBadge: ["高", "High"],
  thinkingControlSupported: true,
  currentServiceTier: undefined,
  currentReasoningMode: undefined,
  persistentReasoning: false,
  onSelectModel: vi.fn(),
  onSelectThinking: vi.fn(),
  onSelectServiceTier: vi.fn(),
  onSelectReasoningMode: vi.fn(),
  onTogglePersistentReasoning: vi.fn(),
  onOpenModelSettings: vi.fn(),
};

describe("ModelMenu 可访问性", () => {
  it("模型弹层为 dialog：打开聚焦当前模型、Esc 关闭并还焦触发按钮", async () => {
    render(<ModelMenu {...baseProps} />);
    const trigger = screen.getByRole("button", { name: "模型与推理配置" });
    trigger.focus();
    fireEvent.click(trigger);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 800)); });
    const dialog = screen.getByRole("dialog", { name: "模型与推理配置" });
    expect(dialog).toBeInTheDocument();
    expect(dialog.querySelector(".popover-item[aria-pressed='true']")).toBe(document.activeElement);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("打开时把列表深处的当前模型滚入弹层视口", async () => {
    const manyModels = Array.from({ length: 58 }, (_, index) =>
      makeModelProfile({ id: `model-${index}`, provider: "api1" }),
    );
    render(<ModelMenu {...baseProps} selectableModels={manyModels} current={{ provider: "api1", model: "model-42" }} />);
    const rect = (top: number, height: number) => ({
      x: 0, y: top, top, bottom: top + height, height, left: 0, right: 300, width: 300,
      toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("popover-scroll")) return rect(100, 200);
      if (this.getAttribute("aria-pressed") === "true") return rect(520, 40);
      return rect(0, 0);
    });
    fireEvent.click(screen.getByRole("button", { name: "模型与推理配置" }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 800)); });
    const menu = screen.getByRole("dialog", { name: "模型与推理配置" });
    expect(menu).toHaveClass("model-popover");
    expect(menu.querySelector(".popover-scroll")!.scrollTop).toBeGreaterThan(0);
  });

  it("持续思考开启时禁用思考开关/档位并显示原因", async () => {
    render(<ModelMenu {...baseProps} persistentReasoning thinkingOn={false} />);
    fireEvent.click(screen.getByRole("button", { name: "模型与推理配置" }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 800)); });
    const thinking = screen.getByRole("checkbox", { name: "思考" }) as HTMLInputElement;
    expect(thinking.disabled).toBe(true);
    expect(screen.getByText("持续思考（24h）开启时不可调整思考开关与档位")).toBeInTheDocument();
    expect([...document.querySelectorAll<HTMLButtonElement>(".thinking-cell")].every((cell) => cell.disabled)).toBe(true);
  });
});
