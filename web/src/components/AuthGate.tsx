import { useEffect, type ReactElement, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, api, onUnauthorized } from "../lib/api";
import type { AuthStatus } from "../lib/contracts";
import { useI18n } from "../i18n";
import { LoginPage } from "./LoginPage";

export const AUTH_STATUS_QUERY_KEY = ["auth-status"] as const;

/**
 * TOTP 登录门禁（提交⑥）：启动时查询 /api/auth/status，totpEnabled 且未认证时
 * 以全屏登录页替换主界面（App 不挂载，WS 与业务查询都不会发起）。
 * 运行期任意 API 返回 401（如服务端重启后票据失效）也统一回落到登录页。
 */
export function AuthGate({ children }: { children: ReactNode }): ReactElement {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: AUTH_STATUS_QUERY_KEY, queryFn: api.authStatus, retry: false, staleTime: 5 * 60_000 });
  useEffect(() => onUnauthorized(() => {
    queryClient.setQueryData<AuthStatus>(AUTH_STATUS_QUERY_KEY, (previous) =>
      previous ? { ...previous, authenticated: false } : previous);
  }), [queryClient]);
  // 认证状态未确认前不挂载 App：避免先发起一批必然 401 的请求/WS 连接，
  // 也让 access-token 被拒时显示可重试的错误页，而不是一个空工作台。
  if (status.isPending) {
    return (
      <div className="login-page">
        <div className="login-card" role="status" aria-live="polite">
          <h1 className="login-title">OpenWebCode</h1>
          <p className="login-subtitle">{t("正在验证登录状态…", "Checking sign-in status…")}</p>
        </div>
      </div>
    );
  }
  if (status.isError && status.data === undefined) {
    const unauthorized = status.error instanceof ApiError && status.error.status === 401;
    return (
      <div className="login-page">
        <div className="login-card" role="alert">
          <h1 className="login-title">OpenWebCode</h1>
          <p className="login-subtitle">
            {unauthorized
              ? t("访问令牌无效或已过期，请使用带有效访问令牌的链接重新打开。", "The access token is invalid or expired. Reopen the app with a valid access-token link.")
              : t("无法连接服务，请确认服务已启动并重试。", "Cannot reach the server. Make sure it is running and try again.")}
          </p>
          <button className="btn primary login-submit" type="button" onClick={() => void status.refetch()}>
            {t("重试", "Retry")}
          </button>
        </div>
      </div>
    );
  }
  if (status.data?.totpEnabled && !status.data.authenticated) {
    return (
      <LoginPage
        onAuthenticated={() => {
          queryClient.setQueryData<AuthStatus>(AUTH_STATUS_QUERY_KEY, (previous) =>
            previous ? { ...previous, authenticated: true } : previous);
          // 登录成功：重新拉取全部业务数据（未认证期间这些查询要么未发起要么 401）
          void queryClient.invalidateQueries();
        }}
      />
    );
  }
  return <>{children}</>;
}
