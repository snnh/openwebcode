import { useEffect, useState, type ReactElement } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import type { ExtensionInfo } from "../../lib/contracts";
import { useI18n } from "../../i18n";
import { ExtensionConfigForm, parseConfigSchema, type ExtensionConfigField } from "./ExtensionConfigForm";
import { useConfirmDialog } from "../../components/ConfirmDialog";

const OFFICIAL_EXTENSION_EN: Record<string, { name: string; description: string }> = {
  "context-saver": { name: "Context Saver", description: "Rolling eviction, context entry management, and selective context (pin/exclude)." },
  "attention-optimizer": { name: "Attention Optimizer", description: "Copies critical constraints and the current task into a context anchor to reduce lost-in-the-middle effects." },
  "content-lens": { name: "Content Lens", description: "Translates messages and explains selected text without adding content to the model context." },
  "pdf-to-image": { name: "PDF to Image", description: "Converts PDF pages into image attachments for models that support image input." },
  "session-format-upgrade": { name: "Session Format Upgrade", description: "Offline upgrade of legacy sessions to the latest message format (OpenAI Responses thinking replay fields). Manual trigger, session locked while upgrading, backup before write." },
  "timeline": { name: "Timeline", description: "Experimental task tree with weighted progress, cross-turn plans, task discussions, and revision history; enabled by default and works alongside Todo." },
  "dsh-sync": { name: "dsh Sync", description: "Two-way sync of model configuration and sessions with the dsh (DeepSeek Harness) data directory — manual trigger, diff preview, per-item selection." },
};

/** 官方扩展配置字段的英文文案（schema 内嵌中文 title/description，英文界面按字段路径覆盖） */
const OFFICIAL_FIELD_EN: Record<string, Record<string, { title: string; description?: string }>> = {
  "attention-optimizer": {
    mode: { title: "Anchor mode", description: "bottomOnly appends a reference anchor after the last message; full also injects a stable-constraint anchor at the top — more effective but uses more context." },
    anchorBudget: { title: "Anchor budget (chars)", description: "Character cap for copied anchor content; lower-scored entries are dropped beyond it. Clamped to 256–12000." },
  },
  "compact-vault": {
    keepTail: { title: "Tail messages kept", description: "Most recent messages excluded from compaction and archiving." },
    chunkSize: { title: "Messages per archive chunk", description: "Smaller chunks give a finer index but more archive files." },
    recallMaxTokens: { title: "Recall output cap (tokens)", description: "Maximum tokens returned by a single recall_memory call." },
  },
  "content-lens": {
    targetLang: { title: "Target language", description: "Output language for translation and explanations, e.g. zh-CN, en, ja." },
    translate: { title: "Translation", description: "How message translation is triggered, plus the glossary." },
    mode: { title: "Trigger", description: "manual: translate via the button; auto: translate assistant messages automatically; off: hide the translate entry." },
    glossary: { title: "Glossary", description: "Fixed translations, one per line as \"source=target\"." },
  },
  "pdf-to-image": {
    maxPages: { title: "Max pages", description: "Maximum PDF pages converted per attachment, also bounded by the attachment slot limit." },
    dpi: { title: "Render DPI", description: "Page rendering resolution; higher is sharper but larger. Capped at 300." },
    maxDimension: { title: "Longest edge (px)", description: "Pixel cap for the longest output edge; larger pages are scaled down. Capped at 2048." },
  },
  "timeline": {
    allowTodo: { title: "Keep Todo tools", description: "Keep todo_write alongside Timeline; on by default. The standard preset excludes todo_write via its tool allowlist." },
    reminderIterations: { title: "Progress reminder interval (iterations)", description: "Remind the agent after this many iterations without a successful task update." },
    maxTasks: { title: "Max tasks per tree", description: "Upper bound for tasks in one tree." },
    maxTrees: { title: "Max trees per session", description: "Upper bound for task trees in one session." },
    progressDecimals: { title: "Progress decimals", description: "Decimal places shown for progress percentages." },
    autoOpenPanel: { title: "Auto-open Timeline panel", description: "Open the bottom Timeline panel when the first task tree appears on viewports wider than 768px." },
    reportMaxTokens: { title: "Report output cap (tokens)", description: "Maximum output tokens for a manually generated progress report." },
    reportIntervalMinutes: { title: "Automatic report interval (minutes)", description: "Generate an automatic report after a run when this many minutes have passed; stops once the task tree is fully done (resumes if tasks are reopened); 0 disables it. Requires a fast model." },
  },
  "dsh-sync": {
    dshHome: { title: "dsh data directory", description: "The dsh data directory (defaults to ~/.dsh)." },
    profile: { title: "dsh profile", description: "Model configuration is read from profiles/<profile>/cordis.patch.yml (defaults to web)." },
  },
};

/** 英文界面下按字段 key 覆盖 schema 自带的中文 title/description（递归嵌套组） */
function localizeConfigFields(
  fields: ExtensionConfigField[] | null,
  overrides: Record<string, { title: string; description?: string }> | undefined,
): ExtensionConfigField[] | null {
  if (!fields || !overrides) return fields;
  return fields.map((field) => localizeField(field, overrides));
}

function localizeField(
  field: ExtensionConfigField,
  overrides: Record<string, { title: string; description?: string }>,
): ExtensionConfigField {
  const override = overrides[field.key];
  return {
    ...field,
    ...(override ? { title: override.title } : {}),
    ...(override?.description ? { description: override.description } : {}),
    ...(field.children ? { children: field.children.map((child) => localizeField(child, overrides)) } : {}),
  };
}

function ExtensionRow({ extension }: { extension: ExtensionInfo }): ReactElement {
  const { t, language } = useI18n();
  const queryClient = useQueryClient();
  const [json, setJson] = useState(() => JSON.stringify(extension.config, null, 2));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [upgradeResult, setUpgradeResult] = useState<{ upgraded: number; total: number; skipped: string[]; failed: Array<{ id: string; error: string }>; backups: string[] }>();
  const displayName = language === "en" ? (OFFICIAL_EXTENSION_EN[extension.id]?.name ?? extension.name) : extension.name;
  const displayDescription = language === "en" ? (OFFICIAL_EXTENSION_EN[extension.id]?.description ?? extension.description) : extension.description;
  const parsedFields = parseConfigSchema(extension.configSchema);
  const configFields = language === "en" ? localizeConfigFields(parsedFields, OFFICIAL_FIELD_EN[extension.id]) : parsedFields;
  const confirm = useConfirmDialog();

  useEffect(() => setJson(JSON.stringify(extension.config, null, 2)), [extension.config]);

  const update = (body: { enabled?: boolean; config?: Record<string, unknown> }): void => {
    setBusy(true);
    setError(undefined);
    api.configureExtension(extension.id, body)
      .then(() => void queryClient.invalidateQueries({ queryKey: ["extensions"] }))
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : t("扩展更新失败", "Extension update failed")))
      .finally(() => setBusy(false));
  };

  const saveConfig = (): void => {
    try {
      const value = JSON.parse(json) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(t("配置必须是 JSON 对象", "Configuration must be a JSON object"));
      update({ config: value as Record<string, unknown> });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("配置 JSON 无效", "Invalid configuration JSON"));
    }
  };

  return (
    <article className="extension-card">
      <header>
        <div>
          <strong>{displayName}</strong>
          <span className="mono">{extension.id} · v{extension.version}</span>
        </div>
        <label className="extension-switch">
          <input type="checkbox" checked={extension.enabled} disabled={busy} onChange={(event) => update({ enabled: event.target.checked })} />
          {extension.enabled ? t("已启用", "Enabled") : t("已停用", "Disabled")}
        </label>
      </header>
      <p>{displayDescription}</p>
      <div className="extension-badges">
        {extension.builtIn && <span className="pill small">{t("官方内置", "Official")}</span>}
        <span className={`pill small${extension.status === "running" ? " ok" : extension.status === "error" ? " danger" : ""}`}>{extension.status === "running" ? t("运行中", "Running") : extension.status === "disabled" ? t("已停用", "Disabled") : t("异常", "Error")}</span>
        {extension.permissions.map((permission) => <span key={permission} className="pill small">{permission}</span>)}
      </div>
      {extension.id === "context-saver" && <p className="settings-note">{t("驱逐策略与选择性上下文按会话配置，请在底部“上下文”面板中调整。", "Eviction policy and selective context are configured per session in the Context panel.")}</p>}
      {extension.id === "session-format-upgrade" && (
        <div className="settings-note">
          <p>{t("旧会话（缺少 OpenAI Responses 思维链回放字段）在 DeepSeek 思维模式下续跑会 400。升级为最新格式：仅补缺失字段、原有内容不变；升级前自动备份可回滚；升级期间对应会话锁定不可使用；运行中的会话自动跳过。", "Legacy sessions (missing OpenAI Responses thinking-replay fields) fail with 400 on DeepSeek thinking mode. Upgrade to the latest format: only missing fields are added, existing content is untouched; backed up before writing (rollback-able); the session is locked while upgrading; running sessions are skipped.")}</p>
          <div className="settings-inline-form">
            <button className="btn small" disabled={busy || !extension.enabled} onClick={() => {
              confirm.ask({
                title: t("升级全部旧会话", "Upgrade all legacy sessions"),
                body: t("将升级所有旧格式会话（仅补充缺失的回放字段，不改变消息内容），每个会话升级前自动备份，可回滚。确认执行？", "All legacy-format sessions will be upgraded (only missing replay fields are added; message content is unchanged). Each session is backed up first and can be rolled back. Continue?"),
                confirmLabel: t("升级", "Upgrade"),
                onConfirm: () => {
                  setBusy(true); setError(undefined); setUpgradeResult(undefined);
                  api.upgradeAllSessionFormats()
                    .then((result) => setUpgradeResult(result))
                    .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : t("升级失败", "Upgrade failed")))
                    .finally(() => setBusy(false));
                },
              });
            }}>{busy ? t("升级中…", "Upgrading…") : t("升级全部旧会话", "Upgrade all legacy sessions")}</button>
          </div>
          {upgradeResult && (
            <p>
              {upgradeResult.upgraded > 0
                ? t(`已升级 ${upgradeResult.upgraded} 个会话（累计变更 ${upgradeResult.total} 块）。`, `Upgraded ${upgradeResult.upgraded} session(s), ${upgradeResult.total} block(s) changed.`)
                : t("无需升级：所有会话已是最新格式。", "Nothing to upgrade: all sessions are already up to date.")}
              {upgradeResult.skipped.length > 0 && t(` 跳过 ${upgradeResult.skipped.length} 个（运行中/锁定）。`, ` Skipped ${upgradeResult.skipped.length} (running/locked).`)}
              {upgradeResult.failed.length > 0 && t(` 失败 ${upgradeResult.failed.length} 个。`, ` ${upgradeResult.failed.length} failed.`)}
              {upgradeResult.backups.length > 0 && t(" 备份文件：", " Backups: ") + upgradeResult.backups.join(", ")}
            </p>
          )}
          {upgradeResult && upgradeResult.failed.length > 0 && (
            // 失败原因逐条展示：只给计数无法定位是哪个会话、为何失败（损坏/占用/IO）
            <ul className="settings-note">
              {upgradeResult.failed.map((item) => <li key={item.id}>{`${item.id}: ${item.error}`}</li>)}
            </ul>
          )}
        </div>
      )}
      {extension.id !== "context-saver" && (configFields ? (
        <details>
          <summary>{t("配置", "Configuration")}</summary>
          <ExtensionConfigForm extension={extension} fields={configFields} busy={busy} onSave={(config) => update({ config })} />
        </details>
      ) : Object.keys(extension.config).length > 0 && (
        <details>
          <summary>{t("配置 JSON", "Configuration JSON")}</summary>
          <textarea className="extension-json mono" rows={7} value={json} disabled={busy} onChange={(event) => setJson(event.target.value)} spellCheck={false} />
          <button className="btn small" disabled={busy} onClick={saveConfig}>{busy ? t("保存中…", "Saving…") : t("保存配置", "Save configuration")}</button>
        </details>
      ))}
      {!extension.builtIn && (
        <button className="btn small danger" disabled={busy} onClick={() => {
          confirm.ask({
            title: t("卸载扩展", "Uninstall extension"),
            body: t(`卸载扩展 ${displayName}？其配置会一并删除。`, `Uninstall ${displayName}? Its configuration will also be deleted.`),
            confirmLabel: t("卸载", "Uninstall"),
            onConfirm: () => {
              setBusy(true); setError(undefined);
              api.uninstallExtension(extension.id)
                .then(() => void queryClient.invalidateQueries({ queryKey: ["extensions"] }))
                .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : t("卸载失败", "Uninstall failed")))
                .finally(() => setBusy(false));
            },
          });
        }}>{t("卸载扩展", "Uninstall extension")}</button>
      )}
      {extension.error && <p className="settings-error">{extension.error}</p>}
      {error && <p className="settings-error">{error}</p>}
      {confirm.dialogElement}
    </article>
  );
}

export function ExtensionsSection(): ReactElement {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const extensions = useQuery({ queryKey: ["extensions"], queryFn: api.extensions });
  const [installPath, setInstallPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const confirm = useConfirmDialog();
  if (extensions.isPending) return <p className="muted-empty panel-empty">{t("正在连接 Extension Host…", "Connecting to Extension Host…")}</p>;
  if (extensions.isError || !extensions.data) return <p className="muted-empty panel-empty">{t("无法加载扩展清单。", "Could not load extensions.")}</p>;
  return (
    <>
      <p className="settings-note">{t("扩展运行于独立 Extension Host 子进程；单个钩子超时 5 秒后跳过。v1 扩展是可信代码，安装即代表允许其 manifest 中声明的权限。", "Extensions run in a separate Extension Host process; hooks are skipped after a five-second timeout. v1 extensions are trusted code, and installation grants the permissions declared in their manifest.")}</p>
      <div className="extension-list">{extensions.data.map((extension) => <ExtensionRow key={extension.id} extension={extension} />)}</div>
      <h4>{t("安装本地扩展", "Install local extension")}</h4>
      <p className="settings-note">{t("选择包含 manifest.json 和 index.js 的绝对目录；安装后复制到数据目录 extensions/。", "Enter the absolute path to a directory containing manifest.json and index.js. It will be copied into the data directory's extensions folder.")}</p>
      <div className="settings-inline-form">
        <input className="input" value={installPath} onChange={(event) => setInstallPath(event.target.value)} placeholder="D:\\path\\owc-ext-example" spellCheck={false} />
        <button className="btn small" disabled={busy || !installPath.trim()} onClick={() => {
          confirm.ask({
            title: t("安装扩展", "Install extension"),
            body: t("v1 扩展会作为可信代码在独立进程中运行。确认信任并安装此目录中的代码？", "v1 extensions run as trusted code in a separate process. Trust and install the code in this directory?"),
            confirmLabel: t("安装", "Install"),
            danger: false,
            onConfirm: () => {
              setBusy(true); setError(undefined);
              api.installExtension(installPath.trim())
                .then(() => { setInstallPath(""); void queryClient.invalidateQueries({ queryKey: ["extensions"] }); })
                .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : t("安装失败", "Installation failed")))
                .finally(() => setBusy(false));
            },
          });
        }}>{busy ? t("安装中…", "Installing…") : t("安装", "Install")}</button>
      </div>
      {error && <p className="settings-error">{error}</p>}
      {confirm.dialogElement}
    </>
  );
}
