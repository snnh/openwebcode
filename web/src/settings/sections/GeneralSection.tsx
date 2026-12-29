import type { ReactElement } from "react";
import { useSendKey, setSendKey } from "../../app/prefs-store";
import { useI18n } from "../../i18n";
import { ServerSettingsFields } from "./ServerSettingsFields";
import { Segmented, SettingsCard, SettingsRow } from "../controls";

export function GeneralSection({ onDirtyChange }: {
  onDirtyChange?(dirty: boolean): void;
}): ReactElement {
  const { t } = useI18n();
  const sendKey = useSendKey();
  return (
    <>
      <SettingsCard title={t("输入", "Input")}>
        <SettingsRow label={t("发送方式", "Send shortcut")}>
          <Segmented
            ariaLabel={t("发送方式", "Send shortcut")}
            value={sendKey}
            onChange={(value) => setSendKey(value)}
            options={[
              { value: "enter", label: t("Enter 发送", "Enter") },
              { value: "ctrl-enter", label: t("Ctrl+Enter 发送", "Ctrl+Enter") },
            ]}
          />
        </SettingsRow>
      </SettingsCard>
      <ServerSettingsFields
        showGroup={(groupId) => groupId === "general"}
        note={["模型回复的默认语言、计费币种与 Chat 模式开关（界面语言在「外观」页签切换，两者相互独立）。", "Default language for model replies, the billing currency, and the Chat mode toggle (the interface language is switched in the Appearance tab; the two are independent)."]}
        cardTitle={t("模型语言、货币与模式", "Model language, currency, and mode")}
        onDirtyChange={onDirtyChange}
      />
    </>
  );
}