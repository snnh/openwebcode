import { useEffect, useRef, useState, type ReactElement } from "react";
import { useTheme, type AccentPreference, type ThemePreference } from "../../theme";
import { isValidHexColor } from "../../lib/accent-color";
import { useI18n, type Language } from "../../i18n";
import { TypographySection } from "./TypographySection";
import { layout } from "../../workbench/layout";
import { useConfirmDialog } from "../../components/ConfirmDialog";
import { Segmented, SettingsCard, SettingsRow } from "../controls";

const THEME_OPTIONS: Array<{ value: ThemePreference; zh: string; en: string }> = [
  { value: "light", zh: "浅色", en: "Light" },
  { value: "dark", zh: "深色", en: "Dark" },
  { value: "system", zh: "跟随系统", en: "System" },
];

const ACCENT_OPTIONS: Array<{ value: AccentPreference; zh: string; en: string; swatch: string }> = [
  { value: "graphite", zh: "石墨", en: "Graphite", swatch: "#3d444c" },
  { value: "teal", zh: "青", en: "Teal", swatch: "#0b7285" },
  { value: "violet", zh: "紫", en: "Violet", swatch: "#6c5ce7" },
  { value: "blue", zh: "蓝", en: "Blue", swatch: "#2563eb" },
  { value: "orange", zh: "橙", en: "Orange", swatch: "#e8590c" },
  { value: "rose", zh: "玫红", en: "Rose", swatch: "#e1235c" },
  { value: "green", zh: "绿", en: "Green", swatch: "#2f9e44" },
];

export function AppearanceSection(): ReactElement {
  const { preference, setPreference, accent, setAccent } = useTheme();
  const { language, setLanguage, t } = useI18n();
  const { ask: askResetLayout, dialogElement: resetLayoutDialog } = useConfirmDialog();
  const customHex = accent.startsWith("custom:") ? accent.slice("custom:".length) : undefined;
  const colorInputRef = useRef<HTMLInputElement>(null);
  // hex 文本框草稿：合法（#rrggbb）即应用，非法保留草稿不打扰
  const [hexDraft, setHexDraft] = useState(customHex ?? "");
  // 仅在实际值变化时同步草稿；忽略大小写差异，避免合法输入被应用为小写后草稿被瞬间改写
  useEffect(() => {
    setHexDraft((previous) => (previous.toLowerCase() === (customHex ?? "").toLowerCase() ? previous : (customHex ?? "")));
  }, [customHex]);
  const normalizedHex = hexDraft.startsWith("#") ? hexDraft : `#${hexDraft}`;
  const hexInvalid = hexDraft.trim() !== "" && !isValidHexColor(normalizedHex);
  const applyHexDraft = (value: string): void => {
    setHexDraft(value);
    const normalized = value.startsWith("#") ? value : `#${value}`;
    if (isValidHexColor(normalized)) setAccent(`custom:${normalized.toLowerCase()}`);
  };
  return (
    <>
      <SettingsCard title={t("界面", "Interface")}>
        <SettingsRow label={t("语言", "Language")} description={t("语言设置立即生效并保存在本机。", "The language changes immediately and is saved on this device.")} htmlFor="setting-language">
          <select id="setting-language" className="input" value={language} aria-label={t("界面语言", "Interface language")} onChange={(event) => setLanguage(event.target.value as Language)}>
            <option value="zh-CN">简体中文</option>
            <option value="en">English</option>
          </select>
        </SettingsRow>
        <SettingsRow label={t("主题", "Theme")}>
          <Segmented
            ariaLabel={t("主题", "Theme")}
            value={preference}
            onChange={setPreference}
            options={THEME_OPTIONS.map((option) => ({ value: option.value, label: t(option.zh, option.en) }))}
          />
        </SettingsRow>
        <SettingsRow
          stack
          label={t("强调色", "Accent color")}
          description={t("影响按钮、链接与高亮；浅色/深色主题各自适配。自定义色支持任意 RGB，悬停、底色与文字色自动派生。", "Applies to buttons, links, and highlights in both themes. Custom colors accept any RGB value; hover, tint, and text colors are derived automatically.")}
        >
          <div className="accent-row" role="radiogroup" aria-label={t("强调色", "Accent color")}>
            {ACCENT_OPTIONS.map((option) => (
              <label key={option.value} className="accent-option">
                <input
                  type="radio"
                  name="accent"
                  checked={accent === option.value}
                  onChange={() => setAccent(option.value)}
                />
                <span className="accent-swatch" style={{ background: option.swatch }} />
                {t(option.zh, option.en)}
              </label>
            ))}
            {/* 自定义任意 RGB：点色卡打开原生取色器；选中后展示 hex 文本框 */}
            <label className="accent-option accent-option-custom">
              <input
                type="radio"
                name="accent"
                checked={customHex !== undefined}
                onChange={() => colorInputRef.current?.click()}
              />
              <span
                className={`accent-swatch accent-swatch-custom${customHex ? "" : " unset"}`}
                style={customHex ? { background: customHex } : undefined}
                onClick={(event) => {
                  event.preventDefault();
                  colorInputRef.current?.click();
                }}
              />
              {t("自定义", "Custom")}
              <input
                ref={colorInputRef}
                type="color"
                className="accent-color-input"
                aria-label={t("自定义强调色", "Custom accent color")}
                value={customHex ?? "#3d444c"}
                onChange={(event) => setAccent(`custom:${event.target.value}`)}
              />
            </label>
            {customHex !== undefined && (
              <>
                <input
                  type="text"
                  className={`input accent-hex-input mono${hexInvalid ? " invalid" : ""}`}
                  aria-label={t("强调色 hex 值（#rrggbb）", "Accent hex value (#rrggbb)")}
                  aria-invalid={hexInvalid}
                  value={hexDraft}
                  onChange={(event) => applyHexDraft(event.target.value)}
                  spellCheck={false}
                  maxLength={7}
                  placeholder="#rrggbb"
                />
                {hexInvalid && <span className="hex-error">{t("格式应为 #rrggbb", "Use #rrggbb")}</span>}
              </>
            )}
          </div>
        </SettingsRow>
      </SettingsCard>
      <TypographySection />
      <SettingsCard title={t("布局", "Layout")}>
        <SettingsRow label={t("复原界面布局", "Reset layout")} description={t("会话栏宽度与折叠、底部面板高度与开合保存在本机；重置后恢复默认尺寸与展开状态。", "The session rail width and collapsed state, plus bottom-panel height and visibility, are saved locally; resetting restores the default size and visibility.")}>
          <button
            type="button"
            className="btn small"
            onClick={() => askResetLayout({
              title: t("复原界面布局？", "Reset layout?"),
              body: t("会话栏、侧边栏与底部面板将回到默认尺寸和开合状态。", "The session rail, sidebar, and bottom panel will return to their default size and visibility."),
              confirmLabel: t("复原", "Reset"),
              danger: false,
              onConfirm: () => layout.resetLayout(),
            })}
          >
            {t("重置布局为默认", "Reset layout")}
          </button>
        </SettingsRow>
      </SettingsCard>
      {resetLayoutDialog}
    </>
  );
}
