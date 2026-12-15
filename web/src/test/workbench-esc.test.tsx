import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";
import { renderWithClient } from "./helpers/with-client";
import { Workbench } from "../workbench/Workbench";
import { layoutStore } from "../workbench/layout";

vi.mock("../app/queries", () => ({
  useSessionsQuery: () => ({ data: [] }),
  useContextViewQuery: () => ({ data: undefined }),
  useModelsQuery: () => ({ data: undefined }),
  useExtensionsQuery: () => ({ data: [], isSuccess: true }),
  useServerSettingsQuery: () => ({ data: undefined }),
  useSkillsQuery: () => ({ data: undefined }),
  useCommandsQuery: () => ({ data: undefined }),
  useAgentsQuery: () => ({ data: undefined }),
  useMcpQuery: () => ({ data: undefined }),
}));

const originalMatchMedia = window.matchMedia;

function stubCompactViewport(): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: query.includes("min-width: 769px"),
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

describe("Workbench 覆盖式抽屉 Esc", () => {
  beforeEach(() => {
    window.localStorage.clear();
    layoutStore.set({ compactSidebarOpen: false, mobileSidebarOpen: false, sidebarVisible: true });
    stubCompactViewport();
  });

  afterEach(() => {
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: originalMatchMedia });
  });

  it("Esc 关闭抽屉并阻止事件继续冒泡（不触发全局 session.abort）", () => {
    layoutStore.set({ compactSidebarOpen: true });
    const { container } = renderWithClient(<Workbench sessions={[]} main={<div />} />);
    expect(container.querySelector(".wb-sidebar")).not.toBeNull();

    expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(false);
    expect(layoutStore.get().compactSidebarOpen).toBe(false);
    expect(container.querySelector(".wb-sidebar")).toBeNull();
  });
});
