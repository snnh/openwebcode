import { useEffect, useRef, useState, type ReactElement } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import type { ModelProfile } from "../../lib/contracts";
import { ModelCapabilityBadges } from "../../components/ModelCapabilityBadges";
import { Icon } from "../../components/Icon";
import { useI18n } from "../../i18n";
import { formatDateTime } from "../../lib/format";
import { useConfirmDialog } from "../../components/ConfirmDialog";

const THINKING_LABEL: Record<string, [string, string]> = { adaptive: ["自适应", "Adaptive"], enabled: ["开启", "Enabled"], disabled: ["关闭", "Disabled"] };
const THINKING_OPTIONS = ["adaptive", "enabled", "disabled"] as const;
const EFFORT_OPTIONS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
const MODALITY_OPTIONS = ["text", "image", "video", "audio"] as const;
const MODALITY_LABEL: Record<string, [string, string]> = { text: ["文本", "Text"], image: ["图片", "Image"], video: ["视频", "Video"], audio: ["音频", "Audio"] };
const REASONING_MODE_OPTIONS = ["standard", "pro"] as const;
/** 思考方式声明（模型目录可编辑；未声明时 openai 兼容路径只发 effort、anthropic 按模型名推断）。 */
const THINKING_STYLE_OPTIONS = ["", "thinking", "enable_thinking", "effort_only", "fixed", "extended", "adaptive"] as const;
const THINKING_STYLE_LABEL: Record<string, [string, string]> = {
  thinking: ["thinking:{type} 参数", "thinking:{type} param"],
  enable_thinking: ["enable_thinking 参数", "enable_thinking param"],
  effort_only: ["仅力度（无开关）", "effort only"],
  fixed: ["固定思考（不可关）", "always-on thinking"],
  extended: ["Anthropic extended（budget）", "Anthropic extended (budget)"],
  adaptive: ["Anthropic adaptive", "Anthropic adaptive"],
};
const UNSPECIFIED_LABEL: [string, string] = ["默认", "Default"];

interface ModelEditForm {
  id: string;
  provider: string;
  originalProvider: string;
  contextWindow: string;
  thinking: string[];
  effort: string[];
  modalities: string[];
  imageOutput: boolean;
  tools: boolean;
  thinkingStyle: string;
  reasoningContent: boolean;
  responsesEncryptedReplay: boolean;
  /** 逗号/空白分隔编辑；保存时拆分为数组。空串 = 清空声明。 */
  serviceTiers: string;
  reasoningModes: string[];
  persistentReasoning: boolean;
  background: boolean;
  decision: boolean;
}

export function ModelCatalogSection(): ReactElement {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const models = useQuery({ queryKey: ["models"], queryFn: api.models });
  const syncStatus = useQuery({ queryKey: ["model-sync-status"], queryFn: api.modelSyncStatus });
  const providerProfiles = useQuery({ queryKey: ["provider-profiles"], queryFn: api.providerProfiles });
  const enabledProviders = providerProfiles.data?.modelProviders.filter((item) => item.enabled).map((item) => item.id) ?? [];
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ id: "", provider: "", contextWindow: "" });
  const [editing, setEditing] = useState<ModelEditForm | null>(null);
  const editFormRef = useRef<HTMLDivElement>(null);
  const editingOpen = editing !== null;
  useEffect(() => {
    // 编辑表单位于长表格下方：进入编辑态时滚动到可见位置，否则窄屏钻取布局下双击看似无反应
    if (editingOpen) editFormRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [editingOpen]);
  useEffect(() => {
    if (!editingOpen) return undefined;
    // 表单外按 Esc 同样取消编辑，并阻止事件继续关闭设置对话框
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      // 编辑态可能有删除确认等嵌套对话框：Esc 先交给内层（原生 dialog cancel），不能抢走。
      const target = event.target instanceof Element ? event.target : null;
      const ownerDialog = target?.closest("dialog") ?? null;
      const settingsDialog = target?.closest("dialog.settings-dialog") ?? null;
      if (ownerDialog && ownerDialog !== settingsDialog) return;
      if (document.querySelector("dialog.confirm-dialog[open]")) return;
      event.preventDefault();
      event.stopPropagation();
      setEditing(null);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [editingOpen]);

  const invalidate = (): void => {
    void queryClient.invalidateQueries({ queryKey: ["models"] });
    void queryClient.invalidateQueries({ queryKey: ["model-sync-status"] });
    void queryClient.invalidateQueries({ queryKey: ["settings"] });
  };

  const refresh = (): void => {
    setBusy(true);
    setNotice(undefined);
    setError(undefined);
    api.refreshModels()
      .then((report) => {
        invalidate();
        const base = t(`新增 ${report.added} 个 · API 目录共 ${report.total} 个`, `${report.added} added · ${report.total} total from APIs`);
        if (report.errors.length > 0) setError(t(`${base}；部分失败：${report.errors.join("；")}`, `${base}; some failed: ${report.errors.join("; ")}`));
        else setNotice(base);
      })
      .catch((refreshError: unknown) => setError(refreshError instanceof Error ? refreshError.message : t("刷新失败", "Refresh failed")))
      .finally(() => setBusy(false));
  };

  const syncRemote = (): void => {
    setBusy(true);
    setNotice(undefined);
    setError(undefined);
    api.syncModels()
      .then((result) => {
        if (!result.ok) {
          setError(result.error || t("远程模型目录同步失败", "Remote model catalog sync failed"));
          return;
        }
        invalidate();
        const updatedAt = formatDateTime(result.updatedAt, locale);
        setNotice(t(`已同步 ${result.count} 个远程模型 · ${updatedAt}`, `Synced ${result.count} remote models · ${updatedAt}`));
      })
      .catch((syncError: unknown) => setError(syncError instanceof Error ? syncError.message : t("远程模型目录同步失败", "Remote model catalog sync failed")))
      .finally(() => setBusy(false));
  };

  const addManual = (): void => {
    const id = form.id.trim();
    if (!id) {
      setError(t("模型 id 不能为空", "Model ID cannot be empty"));
      return;
    }
    const contextWindow = form.contextWindow.trim() ? Number(form.contextWindow) : undefined;
    if (contextWindow !== undefined && (!Number.isSafeInteger(contextWindow) || contextWindow < 1)) {
      setError(t("上下文窗口必须是正整数", "Context window must be a positive integer"));
      return;
    }
    setBusy(true);
    setError(undefined);
    api.saveModel(id, { ...(form.provider.trim() ? { provider: form.provider.trim() } : {}), ...(contextWindow ? { contextWindow } : {}) })
      .then(() => {
        setForm({ id: "", provider: "", contextWindow: "" });
        setNotice(t(`已保存手动模型 ${id}`, `Saved manual model ${id}`));
        invalidate();
      })
      .catch((saveError: unknown) => setError(saveError instanceof Error ? saveError.message : t("保存失败", "Failed to save")))
      .finally(() => setBusy(false));
  };

  const confirm = useConfirmDialog();

  const removeManual = (id: string, provider: string): void => {
    confirm.ask({
      title: t("删除模型", "Delete model"),
      body: t(`删除手动模型「${id}【${provider}】」？`, `Delete manual model “${id} (${provider})”?`),
      confirmLabel: t("删除", "Delete"),
      onConfirm: () => {
        setBusy(true);
        setError(undefined);
        api.deleteModel(id, provider)
          .then(() => {
            setNotice(t(`已删除 ${id}`, `Deleted ${id}`));
            invalidate();
          })
          .catch((removeError: unknown) => setError(removeError instanceof Error ? removeError.message : t("删除失败", "Delete failed")))
          .finally(() => setBusy(false));
      },
    });
  };

  // 双击行进入编辑态：API/内置来源的模型保存后成为手动覆盖（list 合并时手动优先）
  const startEdit = (model: ModelProfile): void => {
    setNotice(undefined);
    setError(undefined);
    setEditing({
      id: model.id,
      provider: model.provider,
      originalProvider: model.provider,
      contextWindow: String(model.contextWindow),
      thinking: [...model.capabilities.thinking],
      effort: [...model.capabilities.effort],
      modalities: [...model.capabilities.modalities],
      // The fallback keeps the editor safe while an older local catalog is being upgraded.
      imageOutput: model.capabilities.imageOutput ?? false,
      tools: model.capabilities.tools,
      // 未声明时按 server 默认（非 gpt/claude 回传开）
      reasoningContent: model.capabilities.reasoningContent ?? true,
      // 未声明时按 server 默认（gpt/o 系加密回放开，其余关）
      responsesEncryptedReplay: model.capabilities.responsesEncryptedReplay ?? false,
      thinkingStyle: model.capabilities.thinkingStyle ?? "",
      serviceTiers: (model.capabilities.serviceTiers ?? []).join(", "),
      reasoningModes: [...(model.capabilities.reasoningModes ?? [])],
      persistentReasoning: model.capabilities.persistentReasoning === true,
      background: model.capabilities.background === true,
      decision: model.capabilities.decision === true,
    });
  };

  const cancelEdit = (): void => setEditing(null);

  const toggleCapability = (key: "thinking" | "effort" | "modalities" | "reasoningModes", value: string): void => {
    setEditing((prev) => {
      if (!prev) return prev;
      const selected = prev[key];
      return { ...prev, [key]: selected.includes(value) ? selected.filter((item) => item !== value) : [...selected, value] };
    });
  };

  const saveEdit = (): void => {
    if (!editing) return;
    const contextWindow = editing.contextWindow.trim() ? Number(editing.contextWindow) : undefined;
    if (contextWindow !== undefined && (!Number.isSafeInteger(contextWindow) || contextWindow < 1)) {
      setError(t("上下文窗口必须是正整数", "Context window must be a positive integer"));
      return;
    }
    setBusy(true);
    setError(undefined);
    api.saveModel(editing.id, {
      ...(editing.provider.trim() ? { provider: editing.provider.trim() } : {}),
      originalProvider: editing.originalProvider,
      ...(contextWindow ? { contextWindow } : {}),
      capabilities: {
        thinking: editing.thinking as ModelProfile["capabilities"]["thinking"],
        effort: editing.effort as ModelProfile["capabilities"]["effort"],
        modalities: editing.modalities as ModelProfile["capabilities"]["modalities"],
        imageOutput: editing.imageOutput,
        tools: editing.tools,
        reasoningContent: editing.reasoningContent,
        responsesEncryptedReplay: editing.responsesEncryptedReplay,
        // 空串 = 用户主动清除声明（服务端不回落到内置默认）
        ...(editing.thinkingStyle ? { thinkingStyle: editing.thinkingStyle as ModelProfile["capabilities"]["thinkingStyle"] } : { thinkingStyle: "" }),
        serviceTiers: editing.serviceTiers.split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean),
        reasoningModes: editing.reasoningModes as NonNullable<ModelProfile["capabilities"]["reasoningModes"]>,
        persistentReasoning: editing.persistentReasoning,
        background: editing.background,
        decision: editing.decision,
      },
    })
      .then(() => {
        setEditing(null);
        setNotice(t(`已保存模型 ${editing.id}`, `Saved model ${editing.id}`));
        invalidate();
      })
      .catch((saveError: unknown) => setError(saveError instanceof Error ? saveError.message : t("保存失败", "Failed to save")))
      .finally(() => setBusy(false));
  };

  const renderCapGroup = (title: string, options: readonly string[], selected: string[], key: "thinking" | "effort" | "modalities" | "reasoningModes", labels?: Record<string, [string, string]>): ReactElement => (
    <div className="capability-row">
      <span className="capability-title">{title}</span>
      {options.map((option) => (
        <label key={option}>
          <input type="checkbox" checked={selected.includes(option)} onChange={() => toggleCapability(key, option)} />
          {labels?.[option] ? t(...labels[option]!) : option}
        </label>
      ))}
    </div>
  );

  if (models.isPending) return <p className="muted-empty panel-empty">{t("加载中…", "Loading…")}</p>;
  if (models.isError || !models.data) return <p className="panel-error" role="alert">{t("无法加载模型目录。", "Could not load the model catalog.")}</p>;

  return (
    <>
      <p className="settings-note">{t("从已配置凭据的 provider 拉取模型列表；未知模型按内置元数据库保守成档。手动条目永不被刷新覆盖。双击行可编辑模型能力（API/内置模型保存后成为手动覆盖）。", "Fetch models from providers with configured credentials. Unknown models receive conservative built-in metadata; refresh never overwrites manual entries. Double-click a row to edit capabilities.")}</p>
      {syncStatus.data?.updatedAt && <p className="settings-note">{t(
        `上次同步：${formatDateTime(syncStatus.data.updatedAt, locale)} · ${syncStatus.data.count} 个远程模型`,
        `Last synced: ${formatDateTime(syncStatus.data.updatedAt, locale)} · ${syncStatus.data.count} remote models`,
      )}</p>}
      <div className="dialog-actions catalog-actions">
        <button className="btn small" disabled={busy} onClick={syncRemote}>{busy ? t("同步中…", "Syncing…") : t("立即同步", "Sync now")}</button>
        <button className="btn small" disabled={busy} onClick={refresh}>{busy ? t("处理中…", "Working…") : t("刷新模型目录", "Refresh catalog")}</button>
      </div>
      {notice && <p className="settings-note">{notice}</p>}
      {error && <p className="settings-error" role="alert">{error}</p>}
      <div className="catalog-table-wrap">
      <table className="pricing-table catalog-table">
        <thead>
          <tr><th></th><th>{t("模型", "Model")}</th><th>{t("服务商", "Provider")}</th><th>{t("上下文", "Context")}</th><th>{t("能力", "Capabilities")}</th></tr>
        </thead>
        <tbody>
          {models.data.map((model) => {
            // 能力/思考/力度合并为一列：徽标为主，思考与力度以小字附行呈现
            const hasBadges = model.capabilities.modalities.includes("image") || model.capabilities.modalities.includes("video") || model.capabilities.modalities.includes("audio") || Boolean(model.capabilities.imageOutput) || model.capabilities.decision === true;
            // 思考以控制类型描述：可开关 → 仅开关；带力度档位 → 强度调节（档位内联括号）；声明 adaptive → 自适应
            const thinkingModes: string[] = [];
            if (model.capabilities.thinking.includes("enabled") || model.capabilities.thinking.includes("disabled")) thinkingModes.push(t("仅开关", "Toggle only"));
            if (model.capabilities.effort.length > 0) {
              const levels = model.capabilities.effort.join(t("、", ", "));
              thinkingModes.push(t(`强度调节（${levels}）`, `Effort control (${levels})`));
            }
            if (model.capabilities.thinking.includes("adaptive")) thinkingModes.push(t("自适应", "Adaptive"));
            const thinkingText = thinkingModes.join(t("、", ", "));
            return (
            <tr key={`${model.provider}\u0000${model.id}`} title={t("双击编辑", "Double-click to edit")} onDoubleClick={() => startEdit(model)}>
              <td>
                <button className="icon-btn" aria-label={t("编辑", "Edit")} disabled={busy} onClick={() => startEdit(model)}><Icon name="edit" size={13} /></button>
                {model.source === "manual" && <button className="icon-btn" aria-label={t("删除", "Delete")} title={t("删除", "Delete")} disabled={busy} onClick={() => removeManual(model.id, model.provider)}><Icon name="trash" size={13} /></button>}
              </td>
              <td className="mono">{model.displayName ?? model.id}</td>
              <td>{model.provider}</td>
              <td className="mono">{model.contextWindow.toLocaleString(locale)}</td>
              <td>
                <ModelCapabilityBadges capabilities={model.capabilities} empty="hidden" />
                {thinkingText && <div className="catalog-cap-sub">{t("思考：", "Thinking: ")}{thinkingText}</div>}
                {!hasBadges && !thinkingText && <span className="capability-none">—</span>}
              </td>
            </tr>
            );
          })}
        </tbody>
      </table>
      </div>
      {editing ? (
        <div className="catalog-edit-form" ref={editFormRef}>
          <h4>{t("编辑模型", "Edit model")} <span className="mono">{editing.id}</span></h4>
          <div className="catalog-form">
            <input className="input" value={editing.id} disabled aria-label={t("模型 id", "Model ID")} spellCheck={false} />
            <select
              className="input"
              value={editing.provider}
              onChange={(event) => setEditing((prev) => prev && { ...prev, provider: event.target.value })}
              aria-label={t("服务商", "Provider")}
            >
              {!enabledProviders.includes(editing.provider) && <option value={editing.provider}>{editing.provider}</option>}
              {enabledProviders.map((provider) => <option key={provider} value={provider}>{provider}</option>)}
            </select>
            <input
              className="input"
              value={editing.contextWindow}
              placeholder={t("上下文窗口", "Context window")}
              onChange={(event) => setEditing((prev) => prev && { ...prev, contextWindow: event.target.value })}
              aria-label={t("上下文窗口", "Context window")}
              inputMode="numeric"
            />
          </div>
          {renderCapGroup(t("思考", "Thinking"), THINKING_OPTIONS, editing.thinking, "thinking", THINKING_LABEL)}
          <div className="capability-row">
            <span className="capability-title">{t("思考方式（后端参数）", "Thinking style (backend param)")}</span>
            <select
              className="input"
              value={editing.thinkingStyle}
              aria-label={t("思考方式", "Thinking style")}
              onChange={(event) => setEditing((prev) => prev && { ...prev, thinkingStyle: event.target.value })}
            >
              {THINKING_STYLE_OPTIONS.map((option) => (
                <option key={option} value={option}>
                  {option === "" ? t(...UNSPECIFIED_LABEL) : t(...THINKING_STYLE_LABEL[option]!)}
                </option>
              ))}
            </select>
          </div>
          {renderCapGroup(t("力度", "Effort"), EFFORT_OPTIONS, editing.effort, "effort")}
          {renderCapGroup(t("输入", "Input"), MODALITY_OPTIONS, editing.modalities, "modalities", MODALITY_LABEL)}
          {renderCapGroup(t("推理模式", "Reasoning mode"), REASONING_MODE_OPTIONS, editing.reasoningModes, "reasoningModes", { standard: ["标准", "Standard"], pro: ["Pro", "Pro"] })}
          <div className="capability-row">
            <span className="capability-title">{t("服务层级", "Service tiers")}</span>
            <input
              className="input"
              value={editing.serviceTiers}
              placeholder={t("如 fast, priority（逗号分隔）", "e.g. fast, priority (comma separated)")}
              aria-label={t("服务层级", "Service tiers")}
              onChange={(event) => setEditing((prev) => prev && { ...prev, serviceTiers: event.target.value })}
              spellCheck={false}
            />
          </div>
          <div className="capability-row">
            <span className="capability-title">{t("持久思考 / 后台任务", "Persistent reasoning / background")}</span>
            <label>
              <input
                type="checkbox"
                checked={editing.persistentReasoning}
                onChange={(event) => setEditing((prev) => prev && { ...prev, persistentReasoning: event.target.checked })}
              />
              {t("持久思考（24h）", "Persistent reasoning (24h)")}
            </label>
            <label>
              <input
                type="checkbox"
                checked={editing.background}
                onChange={(event) => setEditing((prev) => prev && { ...prev, background: event.target.checked })}
              />
              {t("后台任务", "Background jobs")}
            </label>
          </div>
          <div className="capability-row">
            <span className="capability-title">{t("图片输出", "Image output")}</span>
            <label className="theme-option">
              <input
                type="checkbox"
                aria-label={t("图片输出", "Image output")}
                checked={editing.imageOutput}
                onChange={(event) => setEditing((prev) => prev && { ...prev, imageOutput: event.target.checked })}
              />
              {t("支持", "Supported")}
            </label>
          </div>
          <div className="capability-row">
            <span className="capability-title">{t("模型类型", "Model kind")}</span>
            <label className="theme-option">
              <input
                type="checkbox"
                aria-label={t("决策模型", "Decision model")}
                checked={editing.decision}
                onChange={(event) => setEditing((prev) => prev && { ...prev, decision: event.target.checked })}
              />
              {t("决策模型（不参与对话）", "Decision model (not for chat)")}
            </label>
          </div>
          <div className="capability-row">
            <span className="capability-title">{t("工具", "Tools")}</span>
            <label className="theme-option">
              <input
                type="checkbox"
                checked={editing.tools}
                onChange={(event) => setEditing((prev) => prev && { ...prev, tools: event.target.checked })}
              />
              {t("启用", "Enabled")}
            </label>
          </div>
          <div className="capability-row">
            <span className="capability-title">{t("思维链回传", "Reasoning replay")}</span>
            <label>
              <input
                type="checkbox"
                aria-label={t("思维链回传", "Reasoning replay")}
                checked={editing.reasoningContent}
                onChange={(event) => setEditing((prev) => prev && { ...prev, reasoningContent: event.target.checked })}
              />
              {t("回传 reasoning_content", "Replay reasoning_content")}
            </label>
          </div>
          <div className="capability-row">
            <span className="capability-title">{t("加密思维链回放（官方 OpenAI Responses）", "Encrypted reasoning replay (official OpenAI Responses)")}</span>
            <label>
              <input
                type="checkbox"
                aria-label={t("加密思维链回放（官方 OpenAI Responses）", "Encrypted reasoning replay (official OpenAI Responses)")}
                checked={editing.responsesEncryptedReplay}
                onChange={(event) => setEditing((prev) => prev && { ...prev, responsesEncryptedReplay: event.target.checked })}
              />
              {t("include encrypted_content 回放", "Replay encrypted_content")}
            </label>
          </div>
          <div className="dialog-actions">
            <button className="btn small" disabled={busy} onClick={cancelEdit}>{t("取消（Esc）", "Cancel (Esc)")}</button>
            <button className="btn small primary" disabled={busy} onClick={saveEdit}>{busy ? t("保存中…", "Saving…") : t("保存模型", "Save model")}</button>
          </div>
        </div>
      ) : (
        <div className="catalog-form">
          <input
            className="input"
            value={form.id}
            placeholder={t("模型 id（如 gpt-4o）", "Model ID (for example, gpt-4o)")}
            onChange={(event) => setForm((prev) => ({ ...prev, id: event.target.value }))}
            aria-label={t("模型 id", "Model ID")}
            spellCheck={false}
          />
          <select
            className="input"
            value={form.provider}
            onChange={(event) => setForm((prev) => ({ ...prev, provider: event.target.value }))}
            aria-label={t("服务商", "Provider")}
          >
            <option value="">{t("选择服务商", "Select provider")}</option>
            {enabledProviders.map((provider) => <option key={provider} value={provider}>{provider}</option>)}
          </select>
          <input
            className="input"
            value={form.contextWindow}
            placeholder={t("上下文窗口（可选）", "Context window (optional)")}
            onChange={(event) => setForm((prev) => ({ ...prev, contextWindow: event.target.value }))}
            aria-label={t("上下文窗口", "Context window")}
            inputMode="numeric"
          />
          <button className="btn small" disabled={busy} onClick={addManual}>{t("添加手动模型", "Add manual model")}</button>
        </div>
      )}
      {confirm.dialogElement}
    </>
  );
}
