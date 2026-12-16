import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { PromptSection } from "../settings/sections/PromptSection";
import { renderWithClient } from "./helpers/with-client";
import type { PromptOverrideView } from "../lib/contracts";

const view: PromptOverrideView = {
  builtinBase: "CLASSIC PI BASE",
  standardIdentity: "You are an AI agent powered by OpenWebCode.",
  standardBase: "STANDARD DEFAULT BASE",
  builtinInitPrompt: "INIT PROMPT",
  builtinCompactOverviewPrompt: "COMPACT OVERVIEW",
  builtinCompactToolcallsPrompt: "COMPACT TOOLCALLS",
  promptVersion: "v1",
  identityOverride: null,
  baseOverride: null,
  customAppend: null,
  subAgentAppend: null,
  initOverride: null,
  compactOverviewOverride: null,
  compactToolcallsOverride: null,
};

describe("设置 → 提示词页", () => {
  it("展示预设置先的生效顺序与标准/经典基线；可跳转 Agent 预设并按作用域保存覆盖", async () => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    let saved: Record<string, unknown> | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/prompt") && init?.method === "PUT") {
        saved = JSON.parse(String(init.body)) as Record<string, unknown>;
        return json({ ok: true });
      }
      if (url.includes("/api/prompt")) return json(view);
      return json({ error: "not mocked" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const onOpenAgentPresets = vi.fn();
    const onDirtyChange = vi.fn();
    renderWithClient(
      <PromptSection sessionCwd="/work/demo" onDirtyChange={onDirtyChange} onOpenAgentPresets={onOpenAgentPresets} />,
    );

    expect(await screen.findByText("内置标准预设基线（默认预设）")).toBeInTheDocument();
    expect(screen.getByText("内置经典基线（PI vv1）")).toBeInTheDocument();
    expect(screen.getByText(/Agent 预设 > 本页覆盖 > 内置经典基线/)).toBeInTheDocument();
    expect(screen.getByText(/提示词不是安全边界/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "前往 Agent 预设编辑默认提示词" }));
    expect(onOpenAgentPresets).toHaveBeenCalledOnce();

    const save = screen.getByRole("button", { name: "保存" });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText("基线覆盖"), { target: { value: "CUSTOM BASE" } });
    expect(save).not.toBeDisabled();
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(save);
    await waitFor(() => expect(saved).toMatchObject({ scope: "global", baseOverride: "CUSTOM BASE", identityOverride: null }));
    expect(await screen.findByText("已保存")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /当前项目/ }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input).includes("scope=project&cwd=%2Fwork%2Fdemo"))).toBe(true));
    expect(screen.getByRole("button", { name: "恢复内置基线" })).toBeInTheDocument();
  });
});
