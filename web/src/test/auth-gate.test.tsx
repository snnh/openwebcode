import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthGate } from "../components/AuthGate";
import { I18nProvider } from "../i18n";
import { api, ApiError } from "../lib/api";
import type { AuthStatus } from "../lib/contracts";

const authenticated: AuthStatus = { totpEnabled: false, authenticated: true, terminalAvailable: false, gateReasons: [] };

function renderGate(): ReturnType<typeof render> {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <I18nProvider>
      <QueryClientProvider client={queryClient}>
        <AuthGate><div>APP</div></AuthGate>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("AuthGate 启动状态", () => {
  it("认证状态未确认时不挂载 App，显示验证中占位", () => {
    vi.spyOn(api, "authStatus").mockReturnValue(new Promise<AuthStatus>(() => undefined));
    renderGate();
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.queryByText("APP")).toBeNull();
  });

  it("访问令牌 401 时给出明确的令牌失效提示", async () => {
    vi.spyOn(api, "authStatus").mockRejectedValue(new ApiError(401, "unauthorized"));
    renderGate();
    expect(await screen.findByText(/访问令牌无效|access token is invalid/i)).toBeInTheDocument();
    expect(screen.queryByText("APP")).toBeNull();
  });

  it("认证查询失败时显示可重试错误页，不在空工作台里静默发起业务请求", async () => {
    const statusSpy = vi.spyOn(api, "authStatus")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(authenticated);
    renderGate();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("APP")).toBeNull();
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("APP")).toBeInTheDocument();
  });
});
