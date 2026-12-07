import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QuickOpen } from "../dialogs/QuickOpen";
import { I18nProvider } from "../i18n";
import { api, ApiError } from "../lib/api";

afterEach(() => { vi.restoreAllMocks(); });

describe("QuickOpen 索引不可用", () => {
  it("回退实时文件搜索，并可从提示行启动索引重建", async () => {
    vi.spyOn(api, "workspaceFiles").mockRejectedValue(new ApiError(409, "INDEX_UNAVAILABLE"));
    vi.spyOn(api, "completePath").mockResolvedValue({ matches: [] });
    const rebuild = vi.spyOn(api, "rebuildIndex").mockResolvedValue({ accepted: true, jobId: "job-1" });
    render(
      <I18nProvider>
        <QuickOpen open sessionId="s1" onOpenFile={() => undefined} onClose={() => undefined} />
      </I18nProvider>,
    );
    expect(await screen.findByText(/索引不可用|Index unavailable/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /重建索引|Rebuild index/ }));
    await waitFor(() => expect(rebuild).toHaveBeenCalledWith("s1"));
    expect(await screen.findByText(/索引重建已启动|Index rebuild started/)).toBeInTheDocument();
  });
});
