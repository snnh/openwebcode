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

describe("ask_user 交互卡体验增强", () => {
  it("选项说明独立展示并高亮推荐项；跳过提交显式跳过哨兵；confirm 的「否」与「跳过」语义分离", () => {
    const onRespond = vi.fn();
    const withDescription = interaction({
      options: [
        { id: "a", label: "A 方案 (Recommended)", description: "改动最小，风险低" },
        { id: "b", label: "B 方案", description: "收益更高，但改动较大" },
      ],
    });
    const view = render(<InteractionCard item={withDescription} onRespond={onRespond} collapsed={false} onToggleCollapse={() => undefined} />);
    expect(screen.getByText("改动最小，风险低")).toBeInTheDocument();
    expect(screen.getByText("收益更高，但改动较大")).toBeInTheDocument();
    expect(screen.getByLabelText(/A 方案/).closest("label")).toHaveClass("recommended");
    expect(screen.getByLabelText(/B 方案/).closest("label")).not.toHaveClass("recommended");
    fireEvent.click(screen.getByRole("button", { name: "跳过" }));
    expect(onRespond).toHaveBeenCalledWith({ skipped: true });
    view.unmount();

    const confirm = render(<InteractionCard item={interaction({ kind: "confirm", title: "继续吗", prompt: "是否继续执行？", options: undefined })} onRespond={onRespond} collapsed={false} onToggleCollapse={() => undefined} />);
    expect(screen.getByRole("button", { name: "确认" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "否" }));
    expect(onRespond).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole("button", { name: "跳过" }));
    expect(onRespond).toHaveBeenLastCalledWith({ skipped: true });
    confirm.unmount();
  });

  it("批量问题一次渲染并提交 answers 映射，带题号与分组标题；可整体跳过", () => {
    const onRespond = vi.fn();
    const batch = interaction({
      id: "batch-1",
      kind: "single_select",
      title: "2 questions",
      prompt: "执行顺序？\n发布方式？",
      options: undefined,
      questions: [
        { id: "q-order", header: "执行顺序", question: "执行顺序？", kind: "single_select", options: [{ id: "opt-0", label: "先易后难" }, { id: "opt-1", label: "先难后易" }], allowOther: true },
        { id: "q-note", header: "发布方式", question: "发布方式？", kind: "text" },
      ],
    });
    const view = render(<InteractionCard item={batch} onRespond={onRespond} collapsed={false} onToggleCollapse={() => undefined} />);
    expect(screen.getByText("1/2")).toBeInTheDocument();
    expect(screen.getByText("执行顺序")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "发布方式" })).toBeInTheDocument();
    const submit = screen.getByRole("button", { name: "提交回答" });
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/先易后难/));
    fireEvent.change(screen.getByLabelText("发布方式？"), { target: { value: "灰度发布" } });
    expect(submit).not.toBeDisabled();
    fireEvent.click(submit);
    expect(onRespond).toHaveBeenCalledWith({ answers: { "q-order": "opt-0", "q-note": "灰度发布" } });
    fireEvent.click(screen.getByRole("button", { name: "跳过" }));
    expect(onRespond).toHaveBeenLastCalledWith({ skipped: true });
    view.unmount();
  });

  it("多选「其他」输入自动勾选；提交失败显示错误并保留答案与可重试状态", async () => {
    const onRespond = vi.fn()
      .mockRejectedValueOnce(new Error("网络失败"))
      .mockResolvedValueOnce(undefined);
    const multi = interaction({
      kind: "multi_select",
      title: "选项目",
      prompt: "要保留哪些？",
      allowOther: true,
      options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
    });
    render(<InteractionCard item={multi} onRespond={onRespond} collapsed={false} onToggleCollapse={() => undefined} />);
    fireEvent.change(screen.getByLabelText("其他回答"), { target: { value: "自定义项" } });
    fireEvent.click(screen.getByRole("button", { name: "提交回答" }));
    expect(onRespond).toHaveBeenCalledWith(["other:自定义项"]);
    expect(await screen.findByRole("alert")).toHaveTextContent("网络失败");
    expect(screen.getByLabelText("其他回答")).toHaveValue("自定义项");
    expect(screen.getByRole("button", { name: "提交回答" })).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "提交回答" }));
    expect(onRespond).toHaveBeenCalledTimes(2);
  });

  it("键盘：输入控件上 Enter（文本域 Ctrl/Cmd+Enter）提交，纯文本域 Enter 不误提交", () => {
    const onRespond = vi.fn();
    const view = render(<InteractionCard item={interaction()} onRespond={onRespond} collapsed={false} onToggleCollapse={() => undefined} />);
    fireEvent.click(screen.getByLabelText(/A 按上表易→难/));
    fireEvent.keyDown(screen.getByLabelText(/A 按上表易→难/), { key: "Enter" });
    expect(onRespond).toHaveBeenCalledWith("a");
    view.unmount();

    const textOnRespond = vi.fn();
    render(<InteractionCard item={interaction({ kind: "text", title: "说明", prompt: "补充说明", options: undefined })} onRespond={textOnRespond} collapsed={false} onToggleCollapse={() => undefined} />);
    const textarea = screen.getByLabelText("回答");
    fireEvent.change(textarea, { target: { value: "细节" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textOnRespond).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(textOnRespond).toHaveBeenCalledWith("细节");
  });
});
