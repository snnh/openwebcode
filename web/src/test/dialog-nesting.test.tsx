import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { NewSessionDialog } from "../components/NewSessionDialog";
import { api } from "../lib/api";
import type { SandboxCapabilities } from "../lib/contracts";
import { makeModelProfile } from "./helpers/fixtures";
import { renderWithClient } from "./helpers/with-client";

const capabilities: SandboxCapabilities = {
  platform: "linux",
  appcontainer: false,
  jobobject: false,
  off: true,
  wsb: { available: false, reason: "测试环境" },
  bindLink: { available: false, reason: "测试环境" },
  bwrap: { available: true },
};
const noop = (): void => undefined;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(api, "sandboxCapabilities").mockResolvedValue(capabilities);
  vi.spyOn(api, "managedWorkspaceCapability").mockResolvedValue({ platform: "linux", backends: [] });
  vi.spyOn(api, "browseRoots").mockResolvedValue({ roots: ["/workspace"] });
  vi.spyOn(api, "browseDirectory").mockResolvedValue({ path: "/workspace", parent: null, entries: [{ name: "src", isDir: true, isSymlink: false }] });
});

/** 外层 dialog 上挂 onClose/onCancel，验证内层 dialog 的关闭请求不会把外层一起关掉。 */
function renderNested(child: ReactNode) {
  const outerClose = vi.fn();
  const outerCancel = vi.fn();
  render(
    <dialog onClose={outerClose} onCancel={outerCancel}>
      {child}
    </dialog>,
  );
  return { outerClose, outerCancel };
}

describe("嵌套 dialog：内层关闭不能连带外层", () => {
  it("确认框的 cancel/close 冒泡不触发外层 dialog 的 onCancel/onClose", async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const { outerClose, outerCancel } = renderNested(
      <ConfirmDialog open title="删除模型" body="确认删除？" confirmLabel="删除" onCancel={onCancel} onConfirm={onConfirm} />,
    );
    const inner = document.querySelector("dialog.confirm-dialog");
    expect(inner).not.toBeNull();
    fireEvent(inner!, new Event("cancel", { bubbles: true, cancelable: true }));
    expect(outerCancel).not.toHaveBeenCalled();
    fireEvent(inner!, new Event("close", { bubbles: true }));
    await waitFor(() => expect(onCancel).toHaveBeenCalled());
    expect(outerClose).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("目录浏览器的 cancel/close 不关闭外层「新建会话」", async () => {
    const onClose = vi.fn();
    renderWithClient(
      <NewSessionDialog
        open
        providers={["p"]}
        models={[makeModelProfile({ id: "m1", provider: "p" })]}
        onClose={onClose}
        onCreate={noop}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "浏览…" }));
    await waitFor(() => expect(document.querySelector("dialog.dir-browser")).not.toBeNull());
    const browser = document.querySelector("dialog.dir-browser");
    fireEvent(browser!, new Event("cancel", { bubbles: true, cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent(browser!, new Event("close", { bubbles: true }));
    await waitFor(() => expect(document.querySelector("dialog.dir-browser")).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector("dialog.new-session-dialog")).not.toBeNull();
  });
});
