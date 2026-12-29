import type { ReactElement } from "react";
import type { PermissionMode } from "../../lib/contracts";
import { useSessionDefaults, setSessionDefaults } from "../../app/prefs-store";
import { useI18n } from "../../i18n";
import { SettingsCard, SettingsRow } from "../controls";

const PERMISSION_OPTIONS: Array<{ value: PermissionMode | ""; zh: string; en: string }> = [
  { value: "", zh: "不预设", en: "Not set" },
  { value: "ask", zh: "每次确认", en: "Ask every time" },
  { value: "acceptEdits", zh: "接受编辑", en: "Accept edits" },
  { value: "review", zh: "智能审核", en: "Smart review" },
  { value: "yolo", zh: "YOLO", en: "YOLO" },
];

export function DefaultsSection(): ReactElement {
  const { t } = useI18n();
  const defaults = useSessionDefaults();
  const setDefaults = setSessionDefaults;
  return (
    <SettingsCard title={t("默认权限模式（本机）", "Default permission mode (this browser)")}>
      <SettingsRow label={t("默认权限模式", "Default permission mode")} description={t("新建会话对话框预填的权限模式，保存在本机；模型、思考力度与快照方式在下方服务端默认中配置。", "Permission mode prefilled in the new-session dialog and saved on this device; model, effort, and snapshot defaults are configured below as server defaults.")}>
        <select
          className="input"
          aria-label={t("默认权限模式", "Default permission mode")}
          value={defaults.permissionMode ?? ""}
          onChange={(event) => setDefaults({ ...defaults, permissionMode: (event.target.value || undefined) as PermissionMode | undefined })}
        >
          {PERMISSION_OPTIONS.map((option) => <option key={option.value} value={option.value}>{t(option.zh, option.en)}</option>)}
        </select>
      </SettingsRow>
    </SettingsCard>
  );
}
