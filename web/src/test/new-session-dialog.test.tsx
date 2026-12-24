import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { NewSessionDialog, type NewSessionValues } from "../components/NewSessionDialog";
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
const model = makeModelProfile({ id: "m1", provider: "p" });
const noop = (): void => undefined;

function renderDialog(overrides: { providers?: string[]; models?: typeof model[]; onCreate?: (values: NewSessionValues) => void } = {}) {
  return renderWithClient(
    <NewSessionDialog
      open
      providers={overrides.providers ?? ["p"]}
      models={overrides.models ?? [model]}
      onClose={noop}
      onCreate={overrides.onCreate ?? noop}
    />,
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(api, "sandboxCapabilities").mockResolvedValue(capabilities);
  vi.spyOn(api, "managedWorkspaceCapability").mockResolvedValue({ platform: "linux", backends: [] });
});

describe("新建会话对话框", () => {
  it("字段区是普通 div 滚动容器，不是 Chromium 下无法滚动的 fieldset", async () => {
    renderDialog();
    const body = document.querySelector(".session-dialog-body");
    expect(body).not.toBeNull();
    // Chromium 的 fieldset 在移动端不会建立可滚动区域：overflow:auto 不生效，
    // 内容会溢出到操作栏下方。这里锁住结构，避免回归成 fieldset。
    expect(body?.tagName).toBe("DIV");
    expect(body).not.toHaveAttribute("inert");
    await waitFor(() => expect(api.sandboxCapabilities).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "创建" })).toBeInTheDocument();
  });

  it("决策模型不进入新建会话的模型选择", async () => {
    const decisionModel = makeModelProfile({
      id: "decision-model",
      provider: "p",
      capabilities: { ...model.capabilities, decision: true },
    });
    renderDialog({ models: [decisionModel] });
    expect(screen.getByText(/已启用的服务商尚无可用模型/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "创建" })).toBeDisabled();
    await waitFor(() => expect(api.managedWorkspaceCapability).toHaveBeenCalled());
  });

  it("没有可用 Provider 时整个字段区 inert（保留原先 disabled fieldset 的禁用语义）", async () => {
    renderDialog({ providers: [], models: [] });
    const body = document.querySelector(".session-dialog-body");
    expect(body).toHaveAttribute("inert");
    expect(screen.getByText("还没有可用的 Provider")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "创建" })).toBeDisabled();
    await waitFor(() => expect(api.managedWorkspaceCapability).toHaveBeenCalled());
  });
});
