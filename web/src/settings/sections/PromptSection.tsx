import { useEffect, useState, type ReactElement } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { useI18n } from "../../i18n";
import { SettingsCard } from "../controls";

type Scope = "global" | "project";

/** 七个配置面的文本框值（空串 = 该面无覆盖）。 */
interface FaceValues {
  identityOverride: string;
  baseOverride: string;
  customAppend: string;
  subAgentAppend: string;
  initOverride: string;
  compactOverviewOverride: string;
  compactToolcallsOverride: string;
}

const EMPTY_FACES: FaceValues = {
  identityOverride: "",
  baseOverride: "",
  customAppend: "",
  subAgentAppend: "",
  initOverride: "",
  compactOverviewOverride: "",
  compactToolcallsOverride: "",
};

/**
 * 设置 → 提示词：按面配置全局/项目覆盖。
 * 页面先解释预设与覆盖的生效顺序（默认标准预设自带身份/基线，不能在本页覆盖掉它），
 * 再按「身份与基线 / 追加指令 / 命令与压缩」分组编辑；底部保存与一键清空当前作用域。
 */
export function PromptSection({ onDirtyChange, sessionCwd, onOpenAgentPresets }: {
  onDirtyChange?(dirty: boolean): void;
  sessionCwd?: string;
  onOpenAgentPresets?(): void;
}): ReactElement {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  // 当前项目 cwd：优先调用方传入；默认取会话列表首项（与 App 默认选中首个会话一致）。
  // 无会话或会话无 cwd 时项目作用域禁用。
  const sessions = useQuery({ queryKey: ["sessions"], queryFn: api.sessions, enabled: sessionCwd === undefined });
  const projectCwd = sessionCwd ?? sessions.data?.[0]?.cwd;
  const [scope, setScope] = useState<Scope>("global");
  const prompt = useQuery({
    queryKey: ["prompt-override", scope, projectCwd ?? ""],
    queryFn: () => api.promptOverride(scope === "project" ? { scope, cwd: projectCwd! } : { scope: "global" }),
    enabled: scope === "global" || Boolean(projectCwd),
  });
  const [faces, setFaces] = useState<FaceValues>(EMPTY_FACES);
  // 已保存基线：dirty = 文本框偏离基线（保存/恢复成功后基线同步推进）；按作用域+cwd 键控初始化
  const [savedBaseline, setSavedBaseline] = useState<FaceValues>(EMPTY_FACES);
  const [loadedKey, setLoadedKey] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();

  const scopeKey = `${scope}:${projectCwd ?? ""}`;
  useEffect(() => {
    if (!prompt.data || loadedKey === scopeKey) return;
    const loaded: FaceValues = {
      identityOverride: prompt.data.identityOverride ?? "",
      baseOverride: prompt.data.baseOverride ?? "",
      customAppend: prompt.data.customAppend ?? "",
      subAgentAppend: prompt.data.subAgentAppend ?? "",
      initOverride: prompt.data.initOverride ?? "",
      compactOverviewOverride: prompt.data.compactOverviewOverride ?? "",
      compactToolcallsOverride: prompt.data.compactToolcallsOverride ?? "",
    };
    setFaces(loaded);
    setSavedBaseline(loaded);
    setLoadedKey(scopeKey);
  }, [prompt.data, loadedKey, scopeKey]);

  const dirty = loadedKey === scopeKey && JSON.stringify(faces) !== JSON.stringify(savedBaseline);
  const hasSavedOverride = Object.values(savedBaseline).some((value) => value.trim() !== "");

  // 向上汇报 dirty，供对话框关闭/切换页签前确认
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const save = async (values: FaceValues): Promise<void> => {
    setSaving(true);
    setNotice(undefined);
    setError(undefined);
    const nullable = (value: string): string | null => (value.trim() === "" ? null : value);
    try {
      await api.savePromptOverride({
        scope,
        ...(scope === "project" && projectCwd ? { cwd: projectCwd } : {}),
        identityOverride: nullable(values.identityOverride),
        baseOverride: nullable(values.baseOverride),
        customAppend: nullable(values.customAppend),
        subAgentAppend: nullable(values.subAgentAppend),
        initOverride: nullable(values.initOverride),
        compactOverviewOverride: nullable(values.compactOverviewOverride),
        compactToolcallsOverride: nullable(values.compactToolcallsOverride),
      });
      void queryClient.invalidateQueries({ queryKey: ["prompt-override"] });
      setSavedBaseline(values);
      setFaces(values);
      setNotice(t("已保存", "Saved"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const setFace = (key: keyof FaceValues) => (event: { target: { value: string } }) =>
    setFaces((previous) => ({ ...previous, [key]: event.target.value }));

  const data = prompt.data;
  return (
    <div className="prompt-section">
      <SettingsCard
        title={t("作用域与生效顺序", "Scope and precedence")}
        description={t("项目级配置写入 <工作目录>/.owc/，逐面覆盖全局；留空表示该面无覆盖。", "Project-level settings live in <workspace>/.owc/ and override global settings face by face; leave a field empty for no override.")}
      >
        <div className="prompt-scope-bar">
          <div className="prompt-scope-actions" role="group" aria-label={t("提示词覆盖作用域", "Prompt override scope")}>
            <button
              type="button"
              aria-pressed={scope === "global"}
              className={scope === "global" ? "btn small primary" : "btn small"}
              onClick={() => setScope("global")}
            >
              {t("全局", "Global")}
            </button>
            <button
              type="button"
              aria-pressed={scope === "project"}
              className={scope === "project" ? "btn small primary" : "btn small"}
              disabled={!projectCwd}
              onClick={() => setScope("project")}
            >
              {projectCwd ? t(`当前项目（${projectCwd}）`, `Current project (${projectCwd})`) : t("当前项目", "Current project")}
            </button>
          </div>
          {!projectCwd && (
            <p className="muted">{t("没有可用会话（或会话缺少工作目录），项目作用域不可用。", "No session available (or the session has no working directory); the project scope is unavailable.")}</p>
          )}
        </div>
        <ul className="prompt-precedence">
          <li>
            <b>{t("身份行 / 基线提示词", "Identity / base prompt")}</b>
            <span>{t("Agent 预设 > 本页覆盖 > 内置经典基线。默认标准预设已自带身份与基线；要修改默认标准提示词请在「Agent 预设」编辑，本页覆盖主要对经典模式或未提供该项的预设生效。", "Agent preset > this page's override > built-in classic baseline. The default standard preset supplies its own identity and baseline; edit it under Agent presets. Overrides here mainly apply to classic mode or presets that omit the face.")}</span>
          </li>
          <li>
            <b>{t("追加指令 / 子代理附加指令", "Custom / sub-agent instructions")}</b>
            <span>{t("始终追加在安全约束或子代理提示之后；项目作用域覆盖全局。", "Always appended after the safety boundary or sub-agent prompt; project scope overrides global.")}</span>
          </li>
          <li>
            <b>{t("/init 与压缩提示词", "/init and compaction prompts")}</b>
            <span>{t("本页覆盖 > Agent 预设 > 内置；项目作用域覆盖全局。", "This page's override > Agent preset > built-in; project scope overrides global.")}</span>
          </li>
        </ul>
        <p className="prompt-note">
          {t("提示词不是安全边界：plan 模式、权限与沙箱由服务独立强制，不受此处覆盖影响。", "The prompt is not a security boundary: plan mode, permissions, and sandbox are enforced independently and are unaffected by these overrides.")}
        </p>
        {onOpenAgentPresets && (
          <div className="prompt-preset-link">
            <button type="button" className="btn small" onClick={onOpenAgentPresets}>
              {t("前往 Agent 预设编辑默认提示词", "Edit default prompt in Agent presets")}
            </button>
          </div>
        )}
      </SettingsCard>

      <SettingsCard
        title={t("身份与基线", "Identity and baseline")}
        description={t("Agent 预设有对应字段时优先于本页覆盖。", "Agent preset values take precedence whenever the preset defines them.")}
      >
        <label className="settings-field">
          <span>{t("身份行", "Identity line")}</span>
          <textarea
            className="input"
            rows={2}
            value={faces.identityOverride}
            placeholder={t("留空则使用 Agent 预设身份或默认身份行（Agent 预设优先）", "Leave empty to use the Agent preset identity or the default identity line (Agent preset wins)")}
            onChange={setFace("identityOverride")}
          />
        </label>
        <label className="settings-field">
          <span>{t("基线覆盖", "Baseline override")}</span>
          <textarea
            className="input"
            rows={6}
            value={faces.baseOverride}
            placeholder={t("留空则使用 Agent 预设基线或内置经典基线（Agent 预设优先）", "Leave empty to use the Agent preset baseline or the built-in classic baseline (Agent preset wins)")}
            onChange={setFace("baseOverride")}
          />
        </label>
        {data?.standardBase ? (
          <details className="prompt-builtin">
            <summary>{t("内置标准预设基线（默认预设）", "Built-in standard preset baseline (default preset)")}</summary>
            {data.standardIdentity && <pre className="prompt-builtin-text">{data.standardIdentity}</pre>}
            <pre className="prompt-builtin-text">{data.standardBase}</pre>
          </details>
        ) : null}
        {data ? (
          <details className="prompt-builtin">
            <summary>{t(`内置经典基线（PI v${data.promptVersion}）`, `Built-in classic baseline (PI v${data.promptVersion})`)}</summary>
            <pre className="prompt-builtin-text">{data.builtinBase}</pre>
          </details>
        ) : null}
      </SettingsCard>

      <SettingsCard
        title={t("追加指令", "Custom instructions")}
        description={t("这些内容始终追加，不会被 Agent 预设覆盖。", "Always appended; Agent preset values never replace them.")}
      >
        <label className="settings-field">
          <span>{t("追加指令", "Custom instructions")}</span>
          <textarea
            className="input"
            rows={6}
            value={faces.customAppend}
            placeholder={t("追加到安全约束之后的自定义指令", "Custom instructions appended after safety constraints")}
            onChange={setFace("customAppend")}
          />
        </label>
        <label className="settings-field">
          <span>{t("子代理附加指令", "Sub-agent instructions")}</span>
          <textarea
            className="input"
            rows={4}
            value={faces.subAgentAppend}
            placeholder={t("拼入所有子代理系统提示的附加指令", "Extra instructions appended to every sub-agent system prompt")}
            onChange={setFace("subAgentAppend")}
          />
        </label>
      </SettingsCard>

      <SettingsCard
        title={t("命令与压缩提示词", "Command and compaction prompts")}
        description={t("覆盖 /init 与压缩系统提示；优先级为本页覆盖 > Agent 预设 > 内置。", "Override /init and compaction system prompts; precedence is this page's override > Agent preset > built-in.")}
      >
        <label className="settings-field">
          <span>{t("/init 提示词", "/init prompt")}</span>
          <textarea
            className="input"
            rows={4}
            value={faces.initOverride}
            placeholder={t("留空则依次回退到 Agent 预设的 /init 提示词与内置 /init 探查提示词", "Leave empty to fall back to the Agent preset /init prompt, then the built-in /init exploration prompt")}
            onChange={setFace("initOverride")}
          />
        </label>
        {data?.builtinInitPrompt ? (
          <details className="prompt-builtin">
            <summary>{t("内置 /init 提示词", "Built-in /init prompt")}</summary>
            <pre className="prompt-builtin-text">{data.builtinInitPrompt}</pre>
          </details>
        ) : null}
        <label className="settings-field">
          <span>{t("压缩提示词（概览）", "Compaction prompt (overview)")}</span>
          <textarea
            className="input"
            rows={4}
            value={faces.compactOverviewOverride}
            placeholder={t("留空则使用 Agent 预设或内置概览压缩系统提示", "Leave empty to use the Agent preset or built-in overview compaction prompt")}
            onChange={setFace("compactOverviewOverride")}
          />
        </label>
        {data?.builtinCompactOverviewPrompt ? (
          <details className="prompt-builtin">
            <summary>{t("内置压缩提示词（概览）", "Built-in compaction prompt (overview)")}</summary>
            <pre className="prompt-builtin-text">{data.builtinCompactOverviewPrompt}</pre>
          </details>
        ) : null}
        <label className="settings-field">
          <span>{t("压缩提示词（工具调用）", "Compaction prompt (tool calls)")}</span>
          <textarea
            className="input"
            rows={4}
            value={faces.compactToolcallsOverride}
            placeholder={t("留空则使用 Agent 预设或内置工具调用压缩系统提示", "Leave empty to use the Agent preset or built-in tool-call compaction prompt")}
            onChange={setFace("compactToolcallsOverride")}
          />
        </label>
        {data?.builtinCompactToolcallsPrompt ? (
          <details className="prompt-builtin">
            <summary>{t("内置压缩提示词（工具调用）", "Built-in compaction prompt (tool calls)")}</summary>
            <pre className="prompt-builtin-text">{data.builtinCompactToolcallsPrompt}</pre>
          </details>
        ) : null}
      </SettingsCard>

      <div className="prompt-save-row">
        <div className="dialog-actions">
          <button type="button" className="btn primary" disabled={saving || !dirty} onClick={() => void save(faces)}>
            {saving ? t("保存中…", "Saving…") : t("保存", "Save")}
          </button>
          <button type="button" className="btn" disabled={saving || !hasSavedOverride} onClick={() => void save(EMPTY_FACES)}>
            {t("恢复内置基线", "Restore built-in baseline")}
          </button>
        </div>
        {dirty && <span className="prompt-dirty">{t("有未保存修改", "Unsaved changes")}</span>}
        {notice ? <p className="notice">{notice}</p> : null}
        {error ? <p className="error">{error}</p> : null}
      </div>
    </div>
  );
}
