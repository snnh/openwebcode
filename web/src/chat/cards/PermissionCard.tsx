import { useEffect, useRef, useState, type ReactElement } from "react";
import { api } from "../../lib/api";
import { summarizeToolInput } from "../../lib/tool-format";
import { CodeBlock } from "../../components/Markdown";
import { Icon } from "../../components/Icon";
import { useI18n } from "../../i18n";
import { useChatActions, type PermissionCardProps } from "../types";

/**
 * 待决权限卡：允许一次 / 总是允许（3 秒内二次确认）/ 拒绝（可附理由）。
 * 先完成 HTTP 响应再 onDone 恢复挂起工具；sessionId 经 ChatActions 获取。
 * 收起态只留卡头 + 操作按钮：参数预览与「总是允许」的二次确认仍在展开态，操作按钮不被挤出可视区。
 */
export function PermissionCard({ permission, onDone, onError, collapsed = false, onToggleCollapse }: PermissionCardProps): ReactElement {
  const { t } = useI18n();
  const { sessionId } = useChatActions();
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  // 「总是允许」需二次确认：第一次点击进入确认态，3 秒内再点才生效
  const [confirmAlways, setConfirmAlways] = useState(false);
  // 二次确认时可选「全局」：写入服务端全局放行规则，对所有会话生效
  const [globalAlways, setGlobalAlways] = useState(false);
  const confirmTimer = useRef<number | undefined>(undefined);
  const titleId = `permission-title-${permission.requestId}`;

  // 展开时**不抢焦点**：用户多半正在 Composer 里打字，把焦点移到「允许一次」会让下一个空格/回车
  // 直接变成批准。读屏由待回答区的 assertive live region 播报；键盘用户经 Tab / F6 进入本卡。
  // 收起时结束“总是允许”的二次确认态，避免再次展开后按钮仍停在危险确认文案。
  useEffect(() => {
    if (collapsed) {
      if (confirmTimer.current) {
        window.clearTimeout(confirmTimer.current);
        confirmTimer.current = undefined;
      }
      setConfirmAlways(false);
      setGlobalAlways(false);
    }
    return () => {
      if (confirmTimer.current) {
        window.clearTimeout(confirmTimer.current);
        confirmTimer.current = undefined;
      }
    };
  }, [collapsed]);

  const cancelConfirm = (): void => {
    if (confirmTimer.current) window.clearTimeout(confirmTimer.current);
    setConfirmAlways(false);
    setGlobalAlways(false);
  };

  const decide = (decision: "allow" | "allow_always" | "allow_always_global" | "deny"): void => {
    setPending(true);
    api.respondPermission(sessionId, { requestId: permission.requestId, decision, ...(reason ? { reason } : {}) })
      .then(() => onDone(permission.requestId))
      .catch(() => {
        onError?.(t("权限响应失败，请重试", "Permission response failed. Try again."));
      })
      .finally(() => setPending(false));
  };

  const clickAllowAlways = (): void => {
    if (!confirmAlways) {
      setConfirmAlways(true);
      confirmTimer.current = window.setTimeout(() => setConfirmAlways(false), 3000);
      return;
    }
    const decision = globalAlways ? "allow_always_global" : "allow_always";
    cancelConfirm();
    decide(decision);
  };

  const summary = summarizeToolInput(permission.input);
  // 收起态：单行（标题 + 允许一次 / 拒绝）；「总是允许」与参数预览只在展开态出现
  const actions = (
    <div className={`permission-actions${collapsed ? " compact" : ""}`}>
      <button className="btn small primary" disabled={pending} onClick={() => { cancelConfirm(); decide("allow"); }}>{t("允许一次", "Allow once")}</button>
      {!collapsed && (
        <button className={`btn small${confirmAlways ? " danger" : ""}`} disabled={pending} onClick={clickAllowAlways}
          {...(permission.tool === "bash" ? { title: t("对 bash 命令按词边界前缀生效：允许「npm test」将同时放行「npm test -- --watch」等追加参数的调用", "For bash this applies as a word-boundary prefix: allowing \"npm test\" also allows calls with extra arguments like \"npm test -- --watch\"") } : {})}>
          {confirmAlways ? t("确认总是允许？", "Confirm always allow?") : t("总是允许", "Always allow")}
        </button>
      )}
      <button className="btn small danger" disabled={pending} onClick={() => { cancelConfirm(); decide("deny"); }}>{t("拒绝", "Deny")}</button>
    </div>
  );
  return (
    <article
      className={`permission-card pending-block${collapsed ? " collapsed" : ""}`}
      role="group"
      aria-labelledby={titleId}
      aria-busy={pending || undefined}
      onKeyDown={(event) => {
        // Esc 退出「总是允许」的 3 秒确认态；非确认态下是无害空操作
        if (event.key === "Escape") cancelConfirm();
      }}
    >
      <div className="pending-head">
        {onToggleCollapse && (
          <button
            type="button"
            className="pending-toggle pending-toggle-icon"
            aria-expanded={!collapsed}
            aria-label={t("收起/展开权限确认卡", "Collapse or expand the permission card")}
            onClick={onToggleCollapse}
          >
            <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={12} />
          </button>
        )}
        <h2 id={titleId} className="pending-title">{t("允许执行", "Allow")} <b className="mono">{permission.tool}</b>{t(" 吗？", "?")}</h2>
        <span className="pending-flag">{t("待回答", "Waiting")}</span>
        {collapsed && actions}
      </div>
      {!collapsed && (
        <div className="pending-body">
          {summary && <p className="tool-summary mono" title={summary}>{summary}</p>}
          <details className="tool-detail">
            <summary>{t("完整参数", "Full parameters")}</summary>
            <CodeBlock lang="json" code={JSON.stringify(permission.input, null, 2)} />
          </details>
          <input
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder={t("拒绝理由（可选）", "Reason for denial (optional)")}
            aria-label={t("拒绝理由（可选）", "Reason for denial (optional)")}
          />
        </div>
      )}
      {confirmAlways && (
        <label className="permission-global-scope">
          <input type="checkbox" checked={globalAlways} onChange={(event) => setGlobalAlways(event.target.checked)} />
          {t("对所有会话生效（写入全局放行规则）", "Apply to all sessions (adds a global allow rule)")}
        </label>
      )}
      {!collapsed && actions}
    </article>
  );
}
