import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TotpSection } from "../settings/sections/TotpSection";
import { AUTH_STATUS_QUERY_KEY } from "../components/AuthGate";
import { I18nProvider } from "../i18n";
import { api } from "../lib/api";
import type { AuthStatus } from "../lib/contracts";

afterEach(() => { vi.restoreAllMocks(); });

describe("TotpSection 退出登录", () => {
  it("已认证时提供退出入口，成功后 AuthGate 缓存切换为未认证", async () => {
    const status: AuthStatus = { totpEnabled: true, authenticated: true, terminalAvailable: true, gateReasons: [] };
    vi.spyOn(api, "authStatus")
      .mockResolvedValueOnce(status)
      .mockResolvedValue({ ...status, authenticated: false });
    const logout = vi.spyOn(api, "logout").mockResolvedValue({ ok: true });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(AUTH_STATUS_QUERY_KEY, status);
    render(
      <I18nProvider>
        <QueryClientProvider client={queryClient}>
          <TotpSection />
        </QueryClientProvider>
      </I18nProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /退出登录|Sign out/ }));
    await waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(queryClient.getQueryData<AuthStatus>(AUTH_STATUS_QUERY_KEY)?.authenticated).toBe(false));
  });
});
