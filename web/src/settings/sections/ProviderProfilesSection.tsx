import { useState, type ReactElement } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import type { ModelInterfaceType, ModelProviderProfileView, ProviderProfilesView, WebCapability, WebProviderProfileView, WebProviderType } from "../../lib/contracts";
import { useI18n } from "../../i18n";
import { ProxySection } from "./ProxySection";
import { useConfirmDialog } from "../../components/ConfirmDialog";
import { Icon } from "../../components/Icon";

interface ModelProviderForm {
  originalId?: string;
  id: string;
  enabled: boolean;
  interfaceType: ModelInterfaceType;
  baseURL: string;
  path: string;
  authHeader: string;
  authScheme: string;
  apiKey: string;
  promptCaching: boolean;
  reasoningSummary: boolean;
  extraBody: string;
  clearApiKey: boolean;
}

const emptyModelProvider = (): ModelProviderForm => ({
  id: "",
  enabled: true,
  interfaceType: "openai-chat-completions",
  baseURL: "",
  path: "",
  authHeader: "",
  authScheme: "",
  apiKey: "",
  promptCaching: true,
  reasoningSummary: true,
  extraBody: "",
  clearApiKey: false,
});

interface ModelProviderPreset {
  name: string;
  interfaceType: ModelInterfaceType;
  baseURL: string;
  path?: string;
  authHeader?: string;
  authScheme?: string;
  codingPlan?: boolean;
}

/** 知名模型服务商预设：选择后自动填充接口类型与 Base URL，用户只需填 API Key。 */
const MODEL_PROVIDER_PRESETS: ModelProviderPreset[] = [
  { name: "阿里云百炼（通义千问）", interfaceType: "openai-chat-completions", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  { name: "Anthropic", interfaceType: "anthropic-messages", baseURL: "https://api.anthropic.com" },
  { name: "百度千帆", interfaceType: "openai-chat-completions", baseURL: "https://qianfan.baidubce.com/v2" },
  { name: "DeepSeek", interfaceType: "openai-responses", baseURL: "https://api.deepseek.com/v1" },
  { name: "Google Gemini（原生）", interfaceType: "gemini-generate-content", baseURL: "https://generativelanguage.googleapis.com/v1beta" },
  { name: "GLM Coding Plan", interfaceType: "openai-chat-completions", baseURL: "https://open.bigmodel.cn/api/coding/paas/v4", codingPlan: true },
  { name: "Kimi Coding Plan", interfaceType: "openai-chat-completions", baseURL: "https://api.kimi.com/coding/v1", codingPlan: true },
  { name: "Moonshot (Kimi)", interfaceType: "openai-chat-completions", baseURL: "https://api.moonshot.cn/v1" },
  { name: "Ollama（本地）", interfaceType: "openai-chat-completions", baseURL: "http://localhost:11434/v1" },
  { name: "OpenAI", interfaceType: "openai-responses", baseURL: "https://api.openai.com/v1" },
  { name: "OpenRouter", interfaceType: "openai-chat-completions", baseURL: "https://openrouter.ai/api/v1" },
  { name: "腾讯云", interfaceType: "openai-chat-completions", baseURL: "https://tokenhub.tencentmaas.com/v1" },
  { name: "智谱 GLM", interfaceType: "openai-chat-completions", baseURL: "https://open.bigmodel.cn/api/paas/v4" },
  // 决策模型端点（@snnh/llm-api systemone / openai-decisions）：
  { name: "阿里云百炼决策模型", interfaceType: "systemone", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1", path: "/systemone" },
  { name: "TypeSafe Jev", interfaceType: "systemone", baseURL: "https://api.typesafe.ai/v1", path: "/systemone" },
  { name: "Perplexity Decisions", interfaceType: "systemone", baseURL: "https://api.perplexity.ai/v1", path: "/decisions" },
  { name: "OpenAI Decisions", interfaceType: "openai-decisions", baseURL: "https://api.openai.com/v1" },
  { name: "Microsoft Foundry Decision", interfaceType: "systemone", baseURL: "https://YOUR-RESOURCE.services.ai.azure.com", path: "/providers/microsoft/v1/systemone", authHeader: "api-key", authScheme: "" },
];

interface WebProviderForm {
  originalId?: string;
  id: string;
  provider: WebProviderType;
  capabilities: WebCapability[];
  apiKey: string;
  searchBaseURL: string;
  fetchBaseURL: string;
  searchDepth: string;
  searchEdition: string;
  complianceScene: string;
  queryRewrite: boolean;
  searchRecency: string;
  safeSearch: boolean;
  searchSites: string;
  blockWebsites: string;
  geoCity: string;
  chunksPerDoc: string;
  resultCount: string;
  clearApiKey: boolean;
}

const emptyWebProvider = (): WebProviderForm => ({
  id: "",
  provider: "brave",
  capabilities: ["search"],
  apiKey: "",
  searchBaseURL: "",
  fetchBaseURL: "",
  searchDepth: "",
  searchEdition: "",
  complianceScene: "domestic",
  queryRewrite: false,
  searchRecency: "",
  safeSearch: false,
  searchSites: "",
  blockWebsites: "",
  geoCity: "",
  chunksPerDoc: "",
  resultCount: "",
  clearApiKey: false,
});

/** 两个分区共用的 profiles 变更通道：写回缓存、失效派生查询、busy/error 状态。 */
function useProfileOps(): {
  busy: boolean;
  error: string | undefined;
  setError(value: string | undefined): void;
  run(operation: Promise<ProviderProfilesView>, done?: () => void): void;
} {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const accepted = (view: ProviderProfilesView): void => {
    queryClient.setQueryData(["provider-profiles"], view);
    void queryClient.invalidateQueries({ queryKey: ["providers"] });
    void queryClient.invalidateQueries({ queryKey: ["models"] });
    void queryClient.invalidateQueries({ queryKey: ["settings"] });
    setError(undefined);
  };
  const run = (operation: Promise<ProviderProfilesView>, done?: () => void): void => {
    setBusy(true);
    setError(undefined);
    operation.then((view) => { accepted(view); done?.(); })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : t("保存失败", "Failed to save")))
      .finally(() => setBusy(false));
  };
  return { busy, error, setError, run };
}

const providerProfilesQuery = { queryKey: ["provider-profiles"], queryFn: () => api.providerProfiles() } as const;

/** 「模型目录」页签：模型服务商 CRUD + 连接测试 + 自定义请求体。 */
export function ModelProvidersSection(): ReactElement {
  const { t } = useI18n();
  const profiles = useQuery(providerProfilesQuery);
  const { busy, error, setError, run } = useProfileOps();
  const [modelForm, setModelForm] = useState<ModelProviderForm>(emptyModelProvider);
  const [modelFormOpen, setModelFormOpen] = useState(false);
  const [presetChoice, setPresetChoice] = useState("");
  type ConnectionTest = { status: "idle" } | { status: "pending" } | { status: "ok"; latencyMs: number; note?: string } | { status: "fail"; error: string };
  const [connectionTest, setConnectionTest] = useState<ConnectionTest>({ status: "idle" });
  const confirm = useConfirmDialog();

  if (profiles.isPending) return <p className="muted-empty panel-empty">{t("加载服务商配置…", "Loading provider profiles…")}</p>;
  if (profiles.isError || !profiles.data) return <p className="settings-error">{t("无法加载服务商配置。", "Could not load provider profiles.")}</p>;

  const editModel = (profile: ModelProviderProfileView): void => {
    setConnectionTest({ status: "idle" });
    setModelFormOpen(true);
    setModelForm({
      originalId: profile.id,
      id: profile.id,
      enabled: profile.enabled,
      interfaceType: profile.interfaceType,
      baseURL: profile.baseURL ?? "",
      path: profile.path ?? "",
      authHeader: profile.authHeader ?? "",
      authScheme: profile.authScheme ?? (profile.authHeader ? "Bearer" : ""),
      apiKey: "",
      promptCaching: profile.promptCaching !== false,
      reasoningSummary: profile.reasoningSummary !== false,
      extraBody: profile.extraBody ? JSON.stringify(profile.extraBody, null, 2) : "",
      clearApiKey: false,
    });
  };
  const saveModelProvider = (): void => {
    const id = modelForm.id.trim();
    if (!id) { setError(t("模型服务商名称不能为空", "Model provider name is required")); return; }
    let extraBody: Record<string, unknown> | null = null;
    const extraBodyText = modelForm.extraBody.trim();
    if (extraBodyText) {
      try {
        const parsed: unknown = JSON.parse(extraBodyText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        extraBody = parsed as Record<string, unknown>;
      } catch {
        setError(t("自定义请求体不是合法的 JSON 对象", "Custom request body is not a valid JSON object"));
        return;
      }
    }
    const body: Record<string, unknown> = {
      id,
      enabled: modelForm.enabled,
      interfaceType: modelForm.interfaceType,
      ...(modelForm.baseURL.trim() ? { baseURL: modelForm.baseURL.trim() } : { baseURL: null }),
      ...(modelForm.path.trim() ? { path: modelForm.path.trim() } : { path: null }),
      ...(modelForm.authHeader.trim() || modelForm.authScheme.trim()
        ? { authHeader: modelForm.authHeader.trim() || null, authScheme: modelForm.authScheme.trim() }
        : { authHeader: null, authScheme: null }),
      ...(modelForm.interfaceType === "anthropic-messages" ? { promptCaching: modelForm.promptCaching } : {}),
      ...(modelForm.interfaceType === "openai-responses" ? { reasoningSummary: modelForm.reasoningSummary } : {}),
      extraBody,
      ...(modelForm.clearApiKey ? { apiKey: null } : modelForm.apiKey.trim() ? { apiKey: modelForm.apiKey.trim() } : {}),
    };
    run(modelForm.originalId ? api.saveModelProvider(modelForm.originalId, body) : api.createModelProvider(body), () => {
      setModelForm(emptyModelProvider());
      setModelFormOpen(false);
    });
  };
  // 用表单当前值（未保存）做连接测试；编辑旧配置且 API Key 留空时会按“无 Key”测试
  const testModelConnection = (): void => {
    const id = modelForm.id.trim();
    if (!id) { setConnectionTest({ status: "fail", error: t("请先填写服务商名称", "Enter a provider name first") }); return; }
    setConnectionTest({ status: "pending" });
    api.testModelProvider({
      id,
      enabled: modelForm.enabled,
      interfaceType: modelForm.interfaceType,
      ...(modelForm.baseURL.trim() ? { baseURL: modelForm.baseURL.trim() } : {}),
      ...(modelForm.path.trim() ? { path: modelForm.path.trim() } : {}),
      ...(modelForm.authHeader.trim() ? { authHeader: modelForm.authHeader.trim() } : {}),
      ...(modelForm.authHeader.trim() || modelForm.authScheme.trim() ? { authScheme: modelForm.authScheme.trim() } : {}),
      ...(modelForm.apiKey.trim() ? { apiKey: modelForm.apiKey.trim() } : {}),
    }).then((result) => {
      setConnectionTest(result.ok
        ? { status: "ok", latencyMs: result.latencyMs ?? 0, ...(result.note ? { note: result.note } : {}) }
        : { status: "fail", error: result.error ?? t("连接测试失败", "Connection test failed") });
    }).catch((reason: unknown) => {
      setConnectionTest({ status: "fail", error: reason instanceof Error ? reason.message : t("连接测试失败", "Connection test failed") });
    });
  };
  const isDecisionInterface = (type: ModelInterfaceType): boolean => type === "systemone" || type === "openai-decisions";
  const INTERFACE_LABELS: Record<ModelInterfaceType, string> = {
    "anthropic-messages": "Anthropic Messages",
    "openai-chat-completions": "OpenAI Chat Completions",
    "openai-responses": "OpenAI Responses",
    "gemini-generate-content": "Google Gemini (generateContent)",
    "systemone": "System One（决策模型）",
    "openai-decisions": "OpenAI Decisions（决策模型）",
  };
  const modelLabel = (profile: ModelProviderProfileView): string => INTERFACE_LABELS[profile.interfaceType];

  // 表单字段变动后，之前的连接测试结果不再对应，重置为 idle
  const updateModelForm = (patch: Partial<ModelProviderForm>): void => {
    setConnectionTest({ status: "idle" });
    setModelForm((current) => ({ ...current, ...patch }));
  };

  return (
    <div className="server-settings-group">
      <h4>{t("模型服务商", "Model providers")}</h4>
      <p className="settings-note">{t("可保存多个服务商配置。启用后自动注册并拉取该服务商模型；模型选择器统一显示为 模型ID【服务商】。", "Save multiple provider profiles. Enabled profiles are registered and their models are fetched; the model picker shows Model ID (Provider).")}</p>
      {profiles.data.modelProviders.length > 0 && (
        <div className="catalog-table-wrap catalog-provider-table-wrap">
        <table className="pricing-table catalog-table catalog-provider-table">
          <thead><tr><th>{t("名称", "Name")}</th><th>{t("接口类型", "Interface")}</th><th>{t("状态", "Status")}</th><th>API Key</th><th></th></tr></thead>
          <tbody>{profiles.data.modelProviders.map((profile) => (
            <tr key={profile.id}>
              <td className="mono" data-label={t("名称", "Name")}>{profile.id}</td>
              <td data-label={t("接口类型", "Interface")}>{modelLabel(profile)}</td>
              <td data-label={t("状态", "Status")}>{profile.enabled ? t("启用", "Enabled") : t("停用", "Disabled")}</td>
              <td data-label="API Key">{profile.maskedApiKey ?? "—"}</td>
              <td className="catalog-row-actions"><button className="btn small" disabled={busy} onClick={() => editModel(profile)}>{t("编辑", "Edit")}</button>{" "}<button className="btn small" disabled={busy} onClick={() => confirm.ask({ title: t("删除模型服务商", "Delete model provider"), body: t(`删除模型服务商「${profile.id}」？`, `Delete model provider “${profile.id}”?`), confirmLabel: t("删除", "Delete"), onConfirm: () => run(api.deleteModelProvider(profile.id)) })}>{t("删除", "Delete")}</button></td>
            </tr>
          ))}</tbody>
        </table>
        </div>
      )}
      <details className="catalog-edit-form" open={modelFormOpen} onToggle={(event) => setModelFormOpen(event.currentTarget.open)}>
        <summary className="catalog-edit-summary">
          <span>{modelForm.originalId ? t("编辑模型服务商", "Edit model provider") : t("添加模型服务商", "Add model provider")}</span>
          <Icon name={modelFormOpen ? "chevron-down" : "chevron-right"} size={14} />
        </summary>
        <div className="catalog-form">
          {!modelForm.originalId && (
            <select className="input" value={presetChoice} aria-label={t("供应商预设", "Provider preset")} onChange={(event) => {
              const preset = MODEL_PROVIDER_PRESETS.find((item) => item.name === event.target.value);
              setPresetChoice("");
              if (!preset) return;
              updateModelForm({
                id: preset.name,
                interfaceType: preset.interfaceType,
                baseURL: preset.baseURL,
                path: preset.path ?? "",
                authHeader: preset.authHeader ?? "",
                authScheme: preset.authScheme ?? "",
                apiKey: "",
                clearApiKey: false,
                promptCaching: preset.interfaceType === "anthropic-messages",
              });
            }}>
              <option value="">{t("从预设选择…", "Pick a preset…")}</option>
              {MODEL_PROVIDER_PRESETS.map((preset) => (
                <option key={preset.name} value={preset.name}>{preset.name}{preset.codingPlan ? `（${t("编程套餐", "Coding Plan")}）` : ""}</option>
              ))}
            </select>
          )}
          <input className="input" value={modelForm.id} disabled={Boolean(modelForm.originalId)} placeholder={t("服务商名称", "Provider name")} onChange={(event) => updateModelForm({ id: event.target.value })} />
          <select className="input" value={modelForm.interfaceType} onChange={(event) => updateModelForm({ interfaceType: event.target.value as ModelInterfaceType })}>
            <option value="openai-chat-completions">OpenAI Chat Completions</option>
            <option value="openai-responses">OpenAI Responses</option>
            <option value="anthropic-messages">Anthropic Messages</option>
            <option value="gemini-generate-content">Google Gemini (generateContent)</option>
            <option value="systemone">System One（{t("决策模型", "decision model")}）</option>
            <option value="openai-decisions">OpenAI Decisions（{t("决策模型", "decision model")}）</option>
          </select>
          <input value={modelForm.baseURL} placeholder={t("Base URL（留空使用官方地址）", "Base URL (blank for official endpoint)")} onChange={(event) => updateModelForm({ baseURL: event.target.value })} spellCheck={false} />
          <input value={modelForm.path} placeholder={t("接口路径（可选，如 /systemone、/decisions 或 /@cf/cloudflare/{model}）", "Endpoint path (optional, e.g. /systemone, /decisions, or /@cf/cloudflare/{model})")} onChange={(event) => updateModelForm({ path: event.target.value })} spellCheck={false} />
          {isDecisionInterface(modelForm.interfaceType) && (
            <>
              <input value={modelForm.authHeader} placeholder={t("API Key 请求头（默认 authorization）", "API key header (default authorization)")} onChange={(event) => updateModelForm({ authHeader: event.target.value })} spellCheck={false} />
              <input value={modelForm.authScheme} placeholder={t("认证方案（默认 Bearer；留空仅发送 API Key）", "Auth scheme (default Bearer; blank sends the raw key)")} onChange={(event) => updateModelForm({ authScheme: event.target.value })} spellCheck={false} />
            </>
          )}
          <input type="password" value={modelForm.apiKey} placeholder={modelForm.originalId ? t("API Key（留空保留）", "API Key (blank keeps current)") : "API Key"} onChange={(event) => updateModelForm({ apiKey: event.target.value, clearApiKey: false })} autoComplete="off" />
        </div>
        <textarea
          className="extra-body-input"
          value={modelForm.extraBody}
          placeholder={t('自定义请求体（JSON，如 {"temperature": 0.7, "max_tokens": 8192}；留空不附加）', 'Custom request body (JSON, e.g. {"temperature": 0.7, "max_tokens": 8192}; blank to omit)')}
          onChange={(event) => updateModelForm({ extraBody: event.target.value })}
          spellCheck={false}
          rows={3}
        />
        <div className="settings-row">
          <label className="theme-option"><input type="checkbox" checked={modelForm.enabled} onChange={(event) => updateModelForm({ enabled: event.target.checked })} />{t("启用", "Enabled")}</label>
          {modelForm.interfaceType === "anthropic-messages" && <label className="theme-option"><input type="checkbox" checked={modelForm.promptCaching} onChange={(event) => updateModelForm({ promptCaching: event.target.checked })} />{t("提示词缓存", "Prompt caching")}</label>}
          {modelForm.interfaceType === "openai-responses" && <label className="theme-option"><input type="checkbox" checked={modelForm.reasoningSummary} onChange={(event) => updateModelForm({ reasoningSummary: event.target.checked })} />{t("Responses 思考摘要", "Responses reasoning summary")}</label>}
          {modelForm.originalId && <label className="theme-option"><input type="checkbox" checked={modelForm.clearApiKey} onChange={(event) => updateModelForm({ clearApiKey: event.target.checked, apiKey: "" })} />{t("清除 API Key", "Clear API key")}</label>}
        </div>
        <div className="dialog-actions"><button className="btn small" disabled={busy} onClick={() => { setModelForm(emptyModelProvider()); setModelFormOpen(false); setConnectionTest({ status: "idle" }); }}>{t("取消", "Cancel")}</button><button className="btn small" disabled={busy || connectionTest.status === "pending"} onClick={testModelConnection}>{connectionTest.status === "pending" ? t("测试中…", "Testing…") : t("测试连接", "Test connection")}</button><button className="btn small primary" disabled={busy} onClick={saveModelProvider}>{t("保存服务商", "Save provider")}</button></div>
        {connectionTest.status === "ok" && (
          <p className="connection-test-result ok"><Icon name="check" size={12} /> {t("连接成功", "Connection OK")} · {connectionTest.latencyMs} ms{connectionTest.note ? `（${connectionTest.note}）` : ""}</p>
        )}
        {connectionTest.status === "fail" && (
          <p className="connection-test-result fail">{connectionTest.error}</p>
        )}
      </details>
      {error && <p className="settings-error">{error}</p>}
      {confirm.dialogElement}
    </div>
  );
}

/** 「联网服务」页签：联网服务商 CRUD + search/fetch 当前配置选择 + 出站代理子区。 */
export function WebProvidersSection(): ReactElement {
  const { t } = useI18n();
  const profiles = useQuery(providerProfilesQuery);
  const { busy, error, setError, run } = useProfileOps();
  const [webForm, setWebForm] = useState<WebProviderForm>(emptyWebProvider);
  const [webFormOpen, setWebFormOpen] = useState(false);
  const confirm = useConfirmDialog();

  if (profiles.isPending) return <p className="muted-empty panel-empty">{t("加载服务商配置…", "Loading provider profiles…")}</p>;
  if (profiles.isError || !profiles.data) return <p className="settings-error">{t("无法加载服务商配置。", "Could not load provider profiles.")}</p>;

  const editWeb = (profile: WebProviderProfileView): void => {
    setWebFormOpen(true);
    setWebForm({
      originalId: profile.id,
      id: profile.id,
      provider: profile.provider,
      capabilities: [...profile.capabilities],
      apiKey: "",
      searchBaseURL: profile.searchBaseURL ?? "",
      fetchBaseURL: profile.fetchBaseURL ?? "",
      searchDepth: profile.searchDepth ?? "",
      searchEdition: profile.searchEdition ?? "",
      complianceScene: profile.complianceScene ?? "domestic",
      queryRewrite: profile.queryRewrite === true,
      searchRecency: profile.searchRecency ?? "",
      safeSearch: profile.safeSearch === true,
      searchSites: (profile.searchSites ?? []).join(", "),
      blockWebsites: (profile.blockWebsites ?? []).join(", "),
      geoCity: profile.geoCity ?? "",
      chunksPerDoc: profile.chunksPerDoc ? String(profile.chunksPerDoc) : "",
      resultCount: profile.resultCount ? String(profile.resultCount) : "",
      clearApiKey: false,
    });
  };
  const normalizedCapabilities = (provider: WebProviderType, selected: WebCapability[]): WebCapability[] =>
    provider === "jina" || provider === "tavily" || provider === "firecrawl" || provider === "exa"
      ? ["search", "fetch"]
      : provider === "scrapingbee" || provider === "scraperapi" || provider === "zenrows"
        ? ["fetch"]
        : provider === "brave" || provider === "bing" || provider === "linkup" || provider === "bocha" || provider === "searxng" || provider === "baidu"
          ? ["search"]
          : selected;
  const webCapabilities = normalizedCapabilities(webForm.provider, webForm.capabilities);
  const saveWebProvider = (): void => {
    const id = webForm.id.trim();
    if (!id) { setError(t("联网服务商名称不能为空", "Web provider name is required")); return; }
    const baidu = webForm.provider === "baidu";
    const parseSites = (value: string): string[] => value.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean);
    const chunks = Number(webForm.chunksPerDoc);
    const body: Record<string, unknown> = {
      id,
      provider: webForm.provider,
      capabilities: normalizedCapabilities(webForm.provider, webForm.capabilities),
      ...(webForm.searchBaseURL.trim() ? { searchBaseURL: webForm.searchBaseURL.trim() } : { searchBaseURL: null }),
      ...(webForm.fetchBaseURL.trim() ? { fetchBaseURL: webForm.fetchBaseURL.trim() } : { fetchBaseURL: null }),
      ...(webForm.searchDepth === "advanced" || webForm.searchDepth === "basic" ? { searchDepth: webForm.searchDepth } : { searchDepth: null }),
      ...(webForm.searchEdition === "turbo" || webForm.searchEdition === "pro" ? { searchEdition: webForm.searchEdition } : { searchEdition: null }),
      ...(baidu && webForm.searchEdition === "turbo"
        ? { complianceScene: webForm.complianceScene === "abroad" || webForm.complianceScene === "auto" ? webForm.complianceScene : "domestic" }
        : { complianceScene: null }),
      ...(baidu ? { queryRewrite: webForm.queryRewrite, safeSearch: webForm.safeSearch } : { queryRewrite: null, safeSearch: null }),
      ...(baidu && webForm.searchRecency ? { searchRecency: webForm.searchRecency } : { searchRecency: null }),
      ...(baidu && webForm.searchSites.trim() ? { searchSites: parseSites(webForm.searchSites) } : { searchSites: null }),
      ...(baidu && webForm.blockWebsites.trim() ? { blockWebsites: parseSites(webForm.blockWebsites) } : { blockWebsites: null }),
      ...(baidu && webForm.geoCity.trim() ? { geoCity: webForm.geoCity.trim() } : { geoCity: null }),
      ...(baidu && (chunks === 1 || chunks === 2 || chunks === 3) ? { chunksPerDoc: chunks } : { chunksPerDoc: null }),
      ...(webForm.resultCount.trim() && Number.isSafeInteger(Number(webForm.resultCount)) && Number(webForm.resultCount) > 0 ? { resultCount: Number(webForm.resultCount) } : { resultCount: null }),
      ...(webForm.clearApiKey ? { apiKey: null } : webForm.apiKey.trim() ? { apiKey: webForm.apiKey.trim() } : {}),
    };
    run(webForm.originalId ? api.saveWebProvider(webForm.originalId, body) : api.createWebProvider(body), () => {
      setWebForm(emptyWebProvider());
      setWebFormOpen(false);
    });
  };
  const toggleWebCapability = (capability: WebCapability): void => setWebForm((current) => ({
    ...current,
    capabilities: current.capabilities.includes(capability)
      ? current.capabilities.filter((item) => item !== capability)
      : [...current.capabilities, capability],
  }));

  return (
    <>
    <div className="server-settings-group">
      <h4>{t("联网服务商", "Web providers")}</h4>
      <p className="settings-note">{t("Search 与 Fetch 合并管理；每个配置声明能力，再分别选择当前使用的配置。", "Search and Fetch share one registry. Each profile declares capabilities, then an active profile is selected for each capability.")}</p>
      <div className="settings-grid">
        {(["search", "fetch"] as const).map((capability) => (
          <label key={capability} className="settings-field"><span>{capability === "search" ? t("联网搜索", "Web Search") : t("网页抓取", "Web Fetch")}</span>
            <select className="input" value={profiles.data.activeWeb[capability] ?? ""} onChange={(event) => run(api.selectWebProvider(capability, event.target.value || null))}>
              <option value="">{t("不启用", "Disabled")}</option>
              {profiles.data.webProviders.filter((item) => item.capabilities.includes(capability)).map((item) => <option key={item.id} value={item.id}>{item.id}</option>)}
            </select>
          </label>
        ))}
      </div>
      {profiles.data.webProviders.length > 0 && (
        <div className="catalog-table-wrap">
        <table className="pricing-table catalog-table"><thead><tr><th>{t("名称", "Name")}</th><th>{t("类型", "Type")}</th><th>{t("能力", "Capabilities")}</th><th>API Key</th><th></th></tr></thead>
          <tbody>{profiles.data.webProviders.map((profile) => <tr key={profile.id}><td className="mono">{profile.id}</td><td>{profile.provider}</td><td>{profile.capabilities.join(" + ")}</td><td>{profile.maskedApiKey ?? "—"}</td><td><button className="btn small" disabled={busy} onClick={() => editWeb(profile)}>{t("编辑", "Edit")}</button>{" "}<button className="btn small" disabled={busy} onClick={() => confirm.ask({ title: t("删除联网服务商", "Delete web provider"), body: t(`删除联网服务商「${profile.id}」？`, `Delete web provider “${profile.id}”?`), confirmLabel: t("删除", "Delete"), onConfirm: () => run(api.deleteWebProvider(profile.id)) })}>{t("删除", "Delete")}</button></td></tr>)}</tbody>
        </table>
        </div>
      )}
      <details className="catalog-edit-form" open={webFormOpen} onToggle={(event) => setWebFormOpen(event.currentTarget.open)}>
        <summary className="catalog-edit-summary">
          <span>{webForm.originalId ? t("编辑联网服务商", "Edit web provider") : t("添加联网服务商", "Add web provider")}</span>
          <Icon name={webFormOpen ? "chevron-down" : "chevron-right"} size={14} />
        </summary>
        <div className="catalog-form">
          <input className="input" value={webForm.id} disabled={Boolean(webForm.originalId)} placeholder={t("配置名称", "Profile name")} onChange={(event) => setWebForm((current) => ({ ...current, id: event.target.value }))} />
          <select className="input" value={webForm.provider} onChange={(event) => { const provider = event.target.value as WebProviderType; setWebForm((current) => ({ ...current, provider, capabilities: normalizedCapabilities(provider, current.capabilities), ...(provider === "baidu" && current.searchDepth === "basic" ? { searchDepth: "" } : {}) })); }}><option value="brave">Brave</option><option value="tavily">Tavily</option><option value="bing">Bing</option><option value="exa">Exa</option><option value="linkup">LinkUp</option><option value="bocha">Bocha</option><option value="baidu">{t("百度 AI 搜索（千帆）", "Baidu AI Search (Qianfan)")}</option><option value="searxng">SearXNG</option><option value="jina">Jina</option><option value="firecrawl">Firecrawl</option><option value="scrapingbee">ScrapingBee</option><option value="scraperapi">ScraperAPI</option><option value="zenrows">ZenRows</option><option value="custom">Custom</option></select>
          <input className="input" type="password" value={webForm.apiKey} placeholder={webForm.originalId ? t("API Key（留空保留）", "API Key (blank keeps current)") : "API Key"} onChange={(event) => setWebForm((current) => ({ ...current, apiKey: event.target.value, clearApiKey: false }))} autoComplete="off" />
        </div>
        {webForm.provider === "custom" && <div className="settings-row"><label className="theme-option"><input type="checkbox" checked={webForm.capabilities.includes("search")} onChange={() => toggleWebCapability("search")} />{t("搜索", "Search")}</label><label className="theme-option"><input type="checkbox" checked={webForm.capabilities.includes("fetch")} onChange={() => toggleWebCapability("fetch")} />{t("抓取", "Fetch")}</label></div>}
        <div className="catalog-form">
          {webForm.provider === "searxng" && <input className="input" value={webForm.searchBaseURL} placeholder={t("SearXNG 实例地址", "SearXNG instance URL")} onChange={(event) => setWebForm((current) => ({ ...current, searchBaseURL: event.target.value }))} spellCheck={false} />}
          {(webForm.provider === "custom" && webForm.capabilities.includes("search")) && <input className="input" value={webForm.searchBaseURL} placeholder={t("Search Base URL", "Search Base URL")} onChange={(event) => setWebForm((current) => ({ ...current, searchBaseURL: event.target.value }))} spellCheck={false} />}
          {(webForm.provider === "custom" && webForm.capabilities.includes("fetch")) && <input className="input" value={webForm.fetchBaseURL} placeholder={t("Fetch Base URL（含 {url}）", "Fetch Base URL (contains {url})")} onChange={(event) => setWebForm((current) => ({ ...current, fetchBaseURL: event.target.value }))} spellCheck={false} />}
          {(webForm.provider === "tavily" || webForm.provider === "linkup" || webForm.provider === "exa") && <select className="input" value={webForm.searchDepth} onChange={(event) => setWebForm((current) => ({ ...current, searchDepth: event.target.value }))}><option value="">{t("搜索深度（默认）", "Search depth (default)")}</option><option value="basic">Basic</option><option value="advanced">Advanced</option></select>}
          {webForm.provider === "baidu" && <select className="input" value={webForm.searchEdition} onChange={(event) => setWebForm((current) => ({ ...current, searchEdition: event.target.value }))}><option value="">{t("标准版（默认）", "Standard edition (default)")}</option><option value="turbo">{t("增强版 turbo（支持国内外内容）", "Turbo edition (domestic & overseas)")}</option><option value="pro">{t("旗舰版 pro（仅国内内容）", "Flagship pro (domestic only)")}</option></select>}
          {webForm.provider === "baidu" && webForm.searchEdition === "turbo" && <select className="input" value={webForm.complianceScene} onChange={(event) => setWebForm((current) => ({ ...current, complianceScene: event.target.value }))}><option value="domestic">{t("国内内容（默认）", "Domestic content (default)")}</option><option value="abroad">{t("国外内容", "Overseas content")}</option><option value="auto">{t("按 query 语言自动", "Auto by query language")}</option></select>}
          {webForm.provider === "baidu" && <label className="theme-option"><input type="checkbox" checked={webForm.queryRewrite} onChange={(event) => setWebForm((current) => ({ ...current, queryRewrite: event.target.checked }))} />{t("查询改写", "Query rewrite")}</label>}
          {webForm.provider === "baidu" && <label className="theme-option"><input type="checkbox" checked={webForm.safeSearch} onChange={(event) => setWebForm((current) => ({ ...current, safeSearch: event.target.checked }))} />{t("安全搜索", "Safe search")}</label>}
          {webForm.provider === "baidu" && <select className="input" value={webForm.searchRecency} onChange={(event) => setWebForm((current) => ({ ...current, searchRecency: event.target.value }))} aria-label={t("网页时间范围", "Page time range")}><option value="">{t("时间范围：不限", "Time range: any")}</option><option value="week">{t("最近 7 天", "Past 7 days")}</option><option value="month">{t("最近 30 天", "Past 30 days")}</option><option value="semiyear">{t("最近 180 天", "Past 180 days")}</option><option value="year">{t("最近 365 天", "Past 365 days")}</option></select>}
          {webForm.provider === "baidu" && <input className="input" value={webForm.searchSites} placeholder={t("指定站点（逗号分隔，最多 100 个）", "Only sites (comma-separated, up to 100)")} onChange={(event) => setWebForm((current) => ({ ...current, searchSites: event.target.value }))} spellCheck={false} />}
          {webForm.provider === "baidu" && <input className="input" value={webForm.blockWebsites} placeholder={t("屏蔽站点（逗号分隔，最多 20 个）", "Blocked sites (comma-separated, up to 20)")} onChange={(event) => setWebForm((current) => ({ ...current, blockWebsites: event.target.value }))} spellCheck={false} />}
          {webForm.provider === "baidu" && <input className="input" value={webForm.geoCity} placeholder={t("城市（可选，如 北京）", "City (optional, for example Beijing)")} onChange={(event) => setWebForm((current) => ({ ...current, geoCity: event.target.value }))} spellCheck={false} />}
          {webForm.provider === "baidu" && (webForm.searchEdition === "turbo" || webForm.searchEdition === "pro") && <select className="input" value={webForm.chunksPerDoc} onChange={(event) => setWebForm((current) => ({ ...current, chunksPerDoc: event.target.value }))} aria-label={t("摘要片段数", "Snippet chunks")}><option value="">{t("摘要片段数：默认", "Snippet chunks: default")}</option><option value="1">1</option><option value="2">2</option><option value="3">3</option></select>}
          {webCapabilities.includes("search") && <input className="input" value={webForm.resultCount} placeholder={t("结果数量上限（可选）", "Result count limit (optional)")} type="number" min="1" onChange={(event) => setWebForm((current) => ({ ...current, resultCount: event.target.value }))} />}
        </div>
        {webForm.originalId && <label className="theme-option"><input type="checkbox" checked={webForm.clearApiKey} onChange={(event) => setWebForm((current) => ({ ...current, clearApiKey: event.target.checked, apiKey: "" }))} />{t("清除 API Key", "Clear API key")}</label>}
        <div className="dialog-actions"><button className="btn small" disabled={busy} onClick={() => { setWebForm(emptyWebProvider()); setWebFormOpen(false); }}>{t("取消", "Cancel")}</button><button className="btn small primary" disabled={busy} onClick={saveWebProvider}>{t("保存服务商", "Save provider")}</button></div>
      </details>
      {error && <p className="settings-error">{error}</p>}
    </div>
    <ProxySection />
    {confirm.dialogElement}
    </>
  );
}
