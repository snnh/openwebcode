import type { ReactElement } from "react";
import { useI18n } from "../../i18n";
import { ServerSettingsFields } from "./ServerSettingsFields";

/** 「权限」页签：全局放行规则与追加高危命令/工具（对所有会话生效）。 */
export function PermissionsSection({ onDirtyChange }: { onDirtyChange?(dirty: boolean): void }): ReactElement {
  const { t } = useI18n();
  return (
    <>
      <p className="settings-note">
        {t(
          "这些规则对所有会话生效；会话内的 allow_always 规则优先。追加高危项只扩大强制确认范围，内置高危基线不可关闭。",
          "These rules apply to every session; session-level allow_always rules take precedence. High-risk additions only widen forced confirmation; the built-in baseline cannot be disabled.",
        )}
      </p>
      <ServerSettingsFields
        showGroup={(groupId) => groupId === "permissions"}
        onDirtyChange={onDirtyChange}
        cardTitle={t("全局权限策略", "Global permission policy")}
        fieldGroups={[
          { title: t("放行规则", "Allow rules"), keys: ["permissionGlobalRules"], description: t("只放行可信操作；显式规则可覆盖高危分类。", "Only allow trusted operations; explicit rules can override high-risk classification.") },
          { title: t("追加高危项", "Additional high-risk items"), keys: ["permissionHighRiskCommands", "permissionHighRiskTools"], description: t("命中后强制人工确认（YOLO 除外）。", "Matches force human confirmation (except YOLO).") },
        ]}
      />
    </>
  );
}
