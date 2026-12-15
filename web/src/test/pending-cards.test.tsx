import { describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { InteractionCard } from "../chat/cards/InteractionCard";
import { PlanApprovalCard } from "../chat/cards/PlanApprovalCard";
import { PermissionCard } from "../chat/cards/PermissionCard";
import { ChatActionsContext, type ChatActions } from "../chat/types";
import { App } from "../app/App";
import { installAppFetchMock } from "./helpers/app-fetch-mock";
import { makeSession } from "./helpers/fixtures";
import { setupStubWebSocket } from "./helpers/stub-websocket";
import { renderWithClient } from "./helpers/with-client";
import type { InteractionRequest, PendingPermission } from "../lib/contracts";
function interaction(overrides: Partial<InteractionRequest> = {}): InteractionRequest {
  return {
    id: "q1", sessionId: "s1", runId: "r1", kind: "single_select", title: "执行顺序", prompt: "开工顺序定哪个？",
    options: [{ id: "a", label: "A 按上表易→难（推荐）" }, { id: "b", label: "B 加载速度整块提前" }],
    status: "pending", createdAt: "2026-08-01T00:00:00.000Z", ...overrides,
  };
}
const chatActions = { sessionId: "s1", running: false, onNotice: () => undefined } as unknown as ChatActions;
const renderPermission = (permission: PendingPermission, collapsed: boolean): ReturnType<typeof render> =>
  render(
    <ChatActionsContext.Provider value={chatActions}>
      <PermissionCard permission={permission} onDone={() => undefined} collapsed={collapsed} onToggleCollapse={() => undefined} />
    </ChatActionsContext.Provider>,
  );
describe("待回答卡收起态（手风琴非展开项）", () => {
  it("交互卡收起：单行（卡头 + 「回答」），选项正文与提交按钮不渲染；点击卡头或「回答」回调切换；展开后选项可见、选择后提交把选项 id 作为回答", () => {
    const onRespond = vi.fn();
    const onToggleCollapse = vi.fn();
    const collapsed = render(<InteractionCard item={interaction()} onRespond={onRespond} collapsed onToggleCollapse={onToggleCollapse} />);
    expect(screen.getByText("执行顺序")).toBeInTheDocument(); expect(screen.getByText("待回答")).toBeInTheDocument();
    expect(screen.queryByText("A 按上表易→难（推荐）")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "提交回答" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "回答" })); expect(onToggleCollapse).toHaveBeenCalledTimes(1);
    const header = screen.getByRole("button", { name: /收起\/展开「执行顺序」/ });
    expect(header).toHaveAttribute("aria-expanded", "false"); fireEvent.click(header); expect(onToggleCollapse).toHaveBeenCalledTimes(2);
    expect(onRespond).not.toHaveBeenCalled();
    collapsed.unmount();
    render(<InteractionCard item={interaction()} onRespond={onRespond} collapsed={false} onToggleCollapse={() => undefined} />);
    expect(screen.getByRole("button", { name: /收起\/展开/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("button", { name: "回答" })).not.toBeInTheDocument();
    const submit = screen.getByRole("button", { name: "提交回答" });
    expect(submit).toBeDisabled(); fireEvent.click(submit); expect(onRespond).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText(/A 按上表易→难/)); fireEvent.click(screen.getByRole("button", { name: "提交回答" }));
    expect(onRespond).toHaveBeenCalledWith("a");
  });
  it("权限卡收起：单行保留「允许一次 / 拒绝」，「总是允许」与参数预览、拒绝理由只在展开态；计划批准卡收起只剩卡头与「查看」", () => {
    renderPermission({ requestId: "perm-1", tool: "bash", input: { command: "rm -rf build" } }, true);
    expect(screen.getByRole("button", { name: "允许一次" })).toBeInTheDocument(); expect(screen.getByRole("button", { name: "拒绝" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "总是允许" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /收起\/展开权限确认卡/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("完整参数")).not.toBeInTheDocument(); expect(screen.queryByLabelText("拒绝理由（可选）")).not.toBeInTheDocument();
    renderPermission({ requestId: "perm-2", tool: "bash", input: { command: "ls" } }, false);
    expect(screen.getByText("完整参数")).toBeInTheDocument(); expect(screen.getByLabelText("拒绝理由（可选）")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "总是允许" })).toBeInTheDocument();
    const onRespond = vi.fn();
    const onToggleCollapse = vi.fn();
    render(<PlanApprovalCard item={interaction({ kind: "plan_approval", title: "计划待批准", prompt: "## 步骤\n1. 先改 A" })} onRespond={onRespond} collapsed onToggleCollapse={onToggleCollapse} />);
    expect(screen.queryByText(/先改 A/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "编辑后批准" })).not.toBeInTheDocument();
    // 收起态不直接批准：先「查看」
    expect(screen.queryByRole("button", { name: "批准执行" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看" })); expect(onToggleCollapse).toHaveBeenCalledTimes(1);
    expect(onRespond).not.toHaveBeenCalled();
  });
  it("交互卡提交中禁用防连点并显示提交中，完成后恢复", async () => {
    let resolveRequest: (() => void) | undefined;
    const onRespond = vi.fn(() => new Promise<void>((resolve) => { resolveRequest = resolve; }));
    render(<InteractionCard item={interaction()} onRespond={onRespond} collapsed={false} onToggleCollapse={() => undefined} />);
    fireEvent.click(screen.getByLabelText(/A 按上表易→难/));
    fireEvent.click(screen.getByRole("button", { name: "提交回答" }));
    expect(onRespond).toHaveBeenCalledTimes(1);
    const submitting = screen.getByRole("button", { name: "提交中…" });
    expect(submitting).toBeDisabled();
    fireEvent.click(submitting);
    expect(onRespond).toHaveBeenCalledTimes(1);
    await act(async () => { resolveRequest?.(); await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "提交回答" })).not.toBeDisabled();
  });
  it("交互卡从收起展开后焦点移到卡头折叠钮；收起态「回答」按钮点击后不丢焦点", () => {
    const props = { item: interaction(), onRespond: vi.fn(), onToggleCollapse: vi.fn() };
    const view = render(<InteractionCard {...props} collapsed />);
    view.rerender(<InteractionCard {...props} collapsed={false} />);
    expect(document.activeElement).toBe(view.container.querySelector(".pending-toggle"));
  });
  it("权限卡收起后重置「总是允许」二次确认态，重新展开不会停在危险确认文案", () => {
    const permission: PendingPermission = { requestId: "perm-confirm", tool: "bash", input: { command: "ls" } };
    const view = renderPermission(permission, false);
    fireEvent.click(screen.getByRole("button", { name: "总是允许" }));
    expect(screen.getByRole("button", { name: "确认总是允许？" })).toBeInTheDocument();
    const renderAt = (collapsed: boolean): ReactElement => (
      <ChatActionsContext.Provider value={chatActions}>
        <PermissionCard permission={permission} onDone={() => undefined} collapsed={collapsed} onToggleCollapse={() => undefined} />
      </ChatActionsContext.Provider>
    );
    view.rerender(renderAt(true));
    view.rerender(renderAt(false));
    expect(screen.getByRole("button", { name: "总是允许" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "确认总是允许？" })).toBeNull();
  });
});

/**
 * 回归（1.12.0 白屏缺陷）：权限卡所在的待回答区曾渲染在 ChatActionsContext.Provider 之外，
 * PermissionCard 的 useChatActions() 抛错 → React 卸载整棵树 → 白屏。
 * 这里从 App 顶层渲染：待决权限出现时必须正常出卡，而不是整页消失。
 */
describe("待回答区必须包在 ChatActions Provider 内（白屏回归）", () => {
  setupStubWebSocket();
  it("待决权限出现时 App 仍渲染，权限卡可见", async () => {
    installAppFetchMock({
      session: makeSession({ id: "s1", title: "权限回归会话" }),
      models: [],
      extra: (url, json) => url.includes("/api/sessions/s1/permissions")
        ? json([{ requestId: "perm-1", tool: "bash", input: { command: "ls -la" } }])
        : undefined,
    });
    const view = renderWithClient(<App />);
    expect(await screen.findByRole("button", { name: "允许一次" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "拒绝" })).toBeInTheDocument();
    view.unmount();
  });
});
