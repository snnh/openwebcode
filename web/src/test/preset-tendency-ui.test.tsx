import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { PresetCreator } from "../settings/sections/agent-presets";
import { renderWithClient } from "./helpers/with-client";

describe("Agent 预设编辑器：询问倾向 UI", () => {
  it("仅标准形态显示询问倾向与自定义倾向风格提示词，并可恢复默认", async () => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/extensions/agent-presets/tools")) return json({ tools: [], groups: [] });
      return json({ error: "not mocked" });
    }));
    renderWithClient(<PresetCreator onSaved={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "新建预设" }));
    expect(screen.queryByLabelText("询问倾向")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("提示词形态"), { target: { value: "standard" } });
    const tendency = screen.getByLabelText("询问倾向");
    expect(tendency).toHaveValue("autonomous");
    fireEvent.change(tendency, { target: { value: "wishful" } });
    expect(screen.getByText(/仅硬阻塞时询问/)).toBeInTheDocument();
    const custom = screen.getByLabelText("倾向风格提示词（可选）");
    fireEvent.change(custom, { target: { value: "CUSTOM PARAGRAPH" } });
    expect(custom).toHaveValue("CUSTOM PARAGRAPH");
    fireEvent.click(screen.getByRole("button", { name: "恢复默认倾向提示词" }));
    expect(custom).toHaveValue("");
    fireEvent.change(screen.getByLabelText("提示词形态"), { target: { value: "minimal" } });
    expect(screen.queryByLabelText("询问倾向")).not.toBeInTheDocument();
  });
});
