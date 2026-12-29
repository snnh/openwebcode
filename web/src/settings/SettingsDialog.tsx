/**
 * 设置对话框（Phase 3 重写）：零 props 外壳，开合/深链页签读 uiStore，
 * 偏好（主题/强调色/发送键/桌面通知/会话默认）经各 store hook 自取，
 * 设置分区在 sections/ 内自取数。移动端钻取 + 未保存改动确认保留。
 * 左侧应用导航轨（navRail）刻意裁剪：导航经活动栏/移动菜单触达。
 */
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { api } from "../lib/api";
import type { SettingsTab } from "../lib/contracts";
import { useStore } from "../app/store";
import { ui, uiStore } from "../app/ui-store";
import { useSessionQuery } from "../app/queries";
import { Icon, type IconName } from "../components/Icon";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { MOBILE_BREAKPOINT, useMediaQuery } from "../hooks/use-media-query";
import { useI18n } from "../i18n";
import { SETTING_GROUP_TAB, SETTINGS_FIELD_EN } from "./sections/shared";
import { AppearanceSection } from "./sections/AppearanceSection";
import { GeneralSection } from "./sections/GeneralSection";
import { DefaultsSection } from "./sections/DefaultsSection";
import { ShortcutsSection } from "./sections/ShortcutsSection";
import { RemoteAccessSection } from "./sections/RemoteAccessSection";
import { ModelProvidersSection, WebProvidersSection } from "./sections/ProviderProfilesSection";
import { ModelSelectionSection, ModelCatalogSyncSection } from "./sections/ModelSelectionSection";
import { ContextSection } from "./sections/ContextSection";
import { ModelCatalogSection } from "./sections/ModelCatalogSection";
import { SkillsSection } from "./sections/SkillsSection";
import { ExtensionsSection } from "./sections/ExtensionsSection";
import { AgentPresetsSection } from "./sections/AgentPresetsSection";
import { PricingSection } from "./sections/PricingSection";
import { ServerSettingsFields } from "./sections/ServerSettingsFields";
import { PromptSection } from "./sections/PromptSection";
import { ServerInfoSection } from "./sections/ServerInfoSection";
import { SystemStorageSection } from "./sections/SystemStorageSection";
import { NotificationsSection } from "./sections/NotificationsSection";
import { PermissionsSection } from "./sections/PermissionsSection";

export type { SettingsTab } from "../lib/contracts";

interface SettingsTabMeta {
  id: SettingsTab;
  zh: string;
  en: string;
  descriptionZh: string;
  descriptionEn: string;
  icon: IconName;
}

const SETTINGS_GROUPS: Array<{ id: string; zh: string; en: string; tabs: SettingsTabMeta[] }> = [
  {
    id: "preferences",
    zh: "个人偏好",
    en: "Preferences",
    tabs: [
      { id: "appearance", zh: "外观", en: "Appearance", descriptionZh: "语言、主题、强调色、字体、布局与动效", descriptionEn: "Language, theme, accent, fonts, layout, and motion", icon: "sun" },
      { id: "general", zh: "通用", en: "General", descriptionZh: "输入方式与模型语言、货币、模式", descriptionEn: "Input behavior, model language, currency, and mode", icon: "settings" },
      { id: "defaults", zh: "会话默认", en: "Session defaults", descriptionZh: "新会话的默认模型、思考力度、快照与权限模式", descriptionEn: "Default model, effort, snapshot, and permission mode for new sessions", icon: "history" },
      { id: "shortcuts", zh: "快捷键", en: "Shortcuts", descriptionZh: "查看可用的键盘操作", descriptionEn: "Browse available keyboard actions", icon: "keyboard" },
    ],
  },
  {
    id: "ai-services",
    zh: "AI 与服务",
    en: "AI & services",
    tabs: [
      { id: "models", zh: "模型目录", en: "Models", descriptionZh: "模型服务商、目录同步与可用模型能力", descriptionEn: "Model providers, catalog sync, and model capabilities", icon: "layers" },
      { id: "modelSelection", zh: "模型选择", en: "Model selection", descriptionZh: "四档角色模型与参数、快速模型", descriptionEn: "Tier role models and parameters, and fast model", icon: "list" },
      { id: "context", zh: "上下文与运行", en: "Context & runtime", descriptionZh: "自动压缩、Agent 限制、附件预算与子代理并行", descriptionEn: "Auto-compaction, agent limits, attachment budget, and sub-agent parallelism", icon: "compress" },
      { id: "web", zh: "联网服务", en: "Web services", descriptionZh: "联网搜索与抓取服务商、代理与出站设置", descriptionEn: "Web search/fetch providers, proxy, and outbound settings", icon: "search" },
      { id: "pricing", zh: "模型定价", en: "Pricing", descriptionZh: "管理 token 价格、计费币种与汇率", descriptionEn: "Manage token prices, billing currencies, and exchange rates", icon: "chart" },
      { id: "prompt", zh: "提示词", en: "Prompt", descriptionZh: "查看生效顺序，配置提示词覆盖与追加指令", descriptionEn: "Review precedence and configure prompt overrides and custom instructions", icon: "wrench" },
    ],
  },
  {
    id: "capabilities",
    zh: "能力与连接",
    en: "Capabilities",
    tabs: [
      { id: "skills", zh: "技能", en: "Skills", descriptionZh: "查看内置与工作区技能", descriptionEn: "Browse built-in and workspace skills", icon: "check" },
      { id: "agentPresets", zh: "Agent 预设", en: "Agent presets", descriptionZh: "先预览再应用；每个预设都可提前编辑", descriptionEn: "Preview before applying; edit any preset ahead of time", icon: "layers" },
      { id: "extensions", zh: "扩展", en: "Extensions", descriptionZh: "安装、启用与配置扩展", descriptionEn: "Install, enable, and configure extensions", icon: "plus" },
      { id: "permissions", zh: "权限", en: "Permissions", descriptionZh: "全局放行规则与追加高危项", descriptionEn: "Global allow rules and additional high-risk items", icon: "shield" },
      { id: "remote", zh: "远程访问", en: "Remote access", descriptionZh: "检查网络暴露与访问安全", descriptionEn: "Review network exposure and access security", icon: "globe" },
    ],
  },
  {
    id: "system",
    zh: "系统",
    en: "System",
    tabs: [
      { id: "notifications", zh: "通知", en: "Notifications", descriptionZh: "桌面通知、后台任务、诊断与更新提醒", descriptionEn: "Desktop notifications, background tasks, diagnostics, and update alerts", icon: "bell" },
      { id: "info", zh: "服务信息", en: "Server info", descriptionZh: "运行状态、版本、执行器、存储与资源", descriptionEn: "Runtime status, version, executor, storage, and resources", icon: "alert" },
    ],
  },
];

const TAB_META = SETTINGS_GROUPS.flatMap((group) => group.tabs);

export function SettingsDialog(): ReactElement | null {
  const { t } = useI18n();
  const open = useStore(uiStore, (state) => state.settingsOpen);
  const deepLink = useStore(uiStore, (state) => state.settingsTab);
  const sessionId = useStore(uiStore, (state) => state.sessionId);
  // 提示词页签的「当前项目」作用域指向当前会话工作目录
  const currentSession = useSessionQuery(sessionId);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [activeTab, setActiveTab] = useState<SettingsTab>("appearance");
  // 左侧导航搜索：匹配页签标题/描述、分组名与服务设置字段标签（中英文）
  const [navQuery, setNavQuery] = useState("");
  // 移动端钻取：点设置项进入详情视图（带返回），非移动端此态无视觉效果
  const isMobile = useMediaQuery(MOBILE_BREAKPOINT);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  // 字段标签在打开时经 api.settings 拉取（不经 react-query，i18n 等无 Provider 的渲染也能工作）；失败按无字段匹配处理
  const [fieldLabels, setFieldLabels] = useState<Array<{ key: string; label: string; tab: SettingsTab }>>([]);
  // 服务设置/定价 JSON/提示词的未保存改动按来源分别登记（避免多分区共用布尔时互相覆盖）
  const dirtySourcesRef = useRef<Set<string>>(new Set());
  // 稳定的 dirty 上报回调：内联箭头会让子分区 dirty effect 在对话框每次重渲染（如确认对话框开合）时重跑
  const reportDirty = useMemo(() => {
    const make = (source: string) => (dirty: boolean): void => {
      if (dirty) dirtySourcesRef.current.add(source);
      else dirtySourcesRef.current.delete(source);
    };
    return {
      general: make("general"),
      defaults: make("defaults"),
      permissions: make("permissions"),
      remote: make("remote"),
      modelSync: make("modelSync"),
      modelSelection: make("modelSelection"),
      context: make("context"),
      web: make("web"),
      pricing: make("pricing"),
      exchange: make("exchange"),
      prompt: make("prompt"),
      systemStorage: make("systemStorage"),
    };
  }, []);
  const { ask: askConfirm, dialogElement: confirmDialogElement } = useConfirmDialog();

  useEffect(() => {
    if (!open) return;
    // 每次打开从干净状态开始（关闭时未保存改动已随分区组件卸载丢弃）
    dirtySourcesRef.current.clear();
    let cancelled = false;
    api.settings()
      .then((view) => {
        if (!cancelled) setFieldLabels(view.groups
          // 未识别分组没有对应渲染页签，不进搜索结果（否则命中后无处可跳）
          .filter((group) => SETTING_GROUP_TAB[group.id] !== undefined)
          .flatMap((group) => group.fields.map((field) => ({
            key: field.key,
            label: field.label,
            tab: SETTING_GROUP_TAB[group.id]!,
          }))));
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  // 深链：带 tab 打开时定位到对应页签；at 变化表示同一页签被重复深链，重新定位
  useEffect(() => {
    if (open && deepLink) setActiveTab(deepLink.tab);
    if (open) {
      setNavQuery("");
      // 深链直达详情（移动端钻取态）；普通打开从列表开始
      setMobileDetailOpen(Boolean(deepLink));
    }
  }, [open, deepLink]);

  if (!open) return null;

  const query = navQuery.trim().toLowerCase();
  // 字段标签命中（中英文）：按字段所在分组归属到对应页签
  const fieldHit = (tabId: SettingsTab): boolean => query !== "" && fieldLabels
    .some((field) => field.tab === tabId &&
      (field.label.toLowerCase().includes(query) || (SETTINGS_FIELD_EN[field.key]?.label ?? "").toLowerCase().includes(query)));
  const tabMatches = (tab: SettingsTabMeta, group: { zh: string; en: string }): boolean => {
    if (!query) return true;
    if (tab.zh.toLowerCase().includes(query) || tab.en.toLowerCase().includes(query)) return true;
    if (tab.descriptionZh.toLowerCase().includes(query) || tab.descriptionEn.toLowerCase().includes(query)) return true;
    if (group.zh.toLowerCase().includes(query) || group.en.toLowerCase().includes(query)) return true;
    // 服务设置字段按分组挂在各自页签下（模型目录/模型选择/通用/模型定价/服务信息/远程访问）
    if (fieldHit(tab.id)) return true;
    return false;
  };
  const visibleGroups = SETTINGS_GROUPS
    .map((group) => ({ group, tabs: group.tabs.filter((tab) => tabMatches(tab, group)) }))
    .filter((entry) => entry.tabs.length > 0);

  // 放弃未保存改动前的统一确认（服务设置 / 定价 JSON / 提示词）
  const confirmDiscard = (run: () => void): void => {
    if (dirtySourcesRef.current.size === 0) {
      run();
      return;
    }
    askConfirm({
      title: t("放弃更改", "Discard changes"),
      body: t("有未保存的更改，确定放弃？", "There are unsaved changes. Discard them?"),
      confirmLabel: t("放弃更改", "Discard changes"),
      danger: false,
      onConfirm: run,
    });
  };

  // 统一关闭入口：有未保存改动时先确认
  const requestClose = (): void => {
    confirmDiscard(() => dialogRef.current?.close());
  };

  const applySelectTab = (tab: SettingsTab): void => {
    setActiveTab(tab);
    // 移动端点项钻取进详情
    if (isMobile) setMobileDetailOpen(true);
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    // jsdom 无 scrollTo，用可选链避免抛错污染测试输出
    contentRef.current?.scrollTo?.({ top: 0, behavior: reduceMotion ? "auto" : "smooth" });
  };

  const selectTab = (tab: SettingsTab): void => {
    // 切换页签会卸载当前分区（key 重挂载），有未保存改动时先确认
    if (tab !== activeTab) {
      confirmDiscard(() => {
        dirtySourcesRef.current.clear();
        applySelectTab(tab);
      });
      return;
    }
    applySelectTab(tab);
  };

  const activeMeta = TAB_META.find((tab) => tab.id === activeTab) ?? TAB_META[0];

  return (
    <dialog
      ref={dialogRef}
      className="session-dialog settings-dialog"
      onClose={() => ui.closeSettings()}
      onCancel={(event) => {
        event.preventDefault();
        requestClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) requestClose();
      }}
    >
      <div className="settings-body">
        <header className="settings-dialog-header">
          <div className="settings-dialog-title">
            <span className="settings-title-icon"><Icon name="settings" size={18} /></span>
            <div>
              <h2>{t("设置", "Settings")}</h2>
              <p>{t("个性化 OpenWebCode，并管理模型与服务", "Personalize OpenWebCode and manage models and services")}</p>
            </div>
          </div>
          <button className="icon-btn settings-close" aria-label={t("关闭", "Close")} title={t("关闭", "Close")} onClick={requestClose}>
            <Icon name="x" size={16} />
          </button>
        </header>
        <div className={`settings-layout${mobileDetailOpen ? " detail-open" : ""}`}>
          <nav className="settings-nav" aria-label={t("设置分类", "Settings categories")}>
            <span className="settings-search-wrap">
              <Icon name="search" size={14} />
              <input
                className="input settings-search"
                value={navQuery}
                onChange={(event) => setNavQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") return;
                  event.preventDefault();
                  event.stopPropagation();
                  setNavQuery("");
                }}
                placeholder={t("搜索设置", "Search settings")}
                aria-label={t("搜索设置", "Search settings")}
              />
            </span>
            {visibleGroups.map(({ group, tabs }) => (
              <div className="settings-nav-group" key={group.id}>
                <span className="settings-nav-label">{t(group.zh, group.en)}</span>
                {tabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    data-settings-tab={tab.id}
                    className={`settings-tab${activeTab === tab.id ? " active" : ""}`}
                    aria-current={activeTab === tab.id ? "page" : undefined}
                    onClick={() => selectTab(tab.id)}
                    onKeyDown={(event) => {
                      if (!["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft"].includes(event.key)) return;
                      event.preventDefault();
                      // 只在当前搜索过滤后可见的页签之间移动，避免方向键切到被过滤掉的页签后焦点丢失
                      const visibleTabs = visibleGroups.flatMap((entry) => entry.tabs);
                      const index = visibleTabs.findIndex((item) => item.id === tab.id);
                      const offset = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1;
                      const next = visibleTabs[(index + offset + visibleTabs.length) % visibleTabs.length];
                      if (!next) return;
                      selectTab(next.id);
                      dialogRef.current?.querySelector<HTMLElement>(`[data-settings-tab="${next.id}"]`)?.focus();
                    }}
                  >
                    <span className="settings-tab-icon"><Icon name={tab.icon} size={16} /></span>
                    <span className="settings-tab-copy">
                      <span className="settings-tab-title">{t(tab.zh, tab.en)}</span>
                      <span className="settings-tab-desc">{t(tab.descriptionZh, tab.descriptionEn)}</span>
                    </span>
                    <span className="settings-tab-chevron"><Icon name="chevron-right" size={14} /></span>
                  </button>
                ))}
              </div>
            ))}
            {query && visibleGroups.length === 0 && <p className="muted-empty settings-nav-empty">{t("无匹配", "No matches")}</p>}
          </nav>
          <main className="settings-content">
            <header className="settings-content-header">
              <button
                type="button"
                className="icon-btn settings-back"
                aria-label={t("返回设置列表", "Back to settings list")}
                title={t("返回设置列表", "Back to settings list")}
                onClick={() => setMobileDetailOpen(false)}
              >
                <Icon name="chevron-left" size={16} />
              </button>
              <span className="settings-section-icon"><Icon name={activeMeta.icon} size={18} /></span>
              <div>
                <h3 id="settings-section-title">{t(activeMeta.zh, activeMeta.en)}</h3>
                <p>{t(activeMeta.descriptionZh, activeMeta.descriptionEn)}</p>
              </div>
            </header>
            <div ref={contentRef} className="settings-panel" key={activeTab} aria-labelledby="settings-section-title">
          {activeTab === "appearance" && (
            <section>
              <AppearanceSection />
            </section>
          )}
          {activeTab === "general" && (
            <section>
              <GeneralSection onDirtyChange={reportDirty.general} />
            </section>
          )}
          {activeTab === "defaults" && (
            <section>
              <p className="settings-note">{t("新建会话时使用的默认模型、思考力度与快照方式；可在新建会话对话框中单独覆盖。", "Default model, effort, and snapshot mode for new sessions; each can still be overridden in the new-session dialog.")}</p>
              <ServerSettingsFields
                showGroup={(groupId) => groupId === "defaults"}
                onDirtyChange={reportDirty.defaults}
                fieldGroups={[
                  { title: t("模型与推理", "Model & reasoning"), keys: ["defaultModel", "defaultEffort"] },
                  { title: t("快照", "Snapshots"), keys: ["defaultSnapshotMode", "snapshotBackend"] },
                ]}
              />
              <DefaultsSection />
            </section>
          )}
          {activeTab === "shortcuts" && (
            <section>
              <ShortcutsSection />
            </section>
          )}
          {activeTab === "permissions" && (
            <section>
              <PermissionsSection onDirtyChange={reportDirty.permissions} />
            </section>
          )}
          {activeTab === "remote" && (
            <section>
              <RemoteAccessSection onDirtyChange={reportDirty.remote} />
            </section>
          )}
          {activeTab === "models" && (
            <section>
              <ModelProvidersSection />
              <ModelCatalogSection />
              <ModelCatalogSyncSection onDirtyChange={reportDirty.modelSync} />
            </section>
          )}
          {activeTab === "modelSelection" && (
            <section>
              <ModelSelectionSection onDirtyChange={reportDirty.modelSelection} />
            </section>
          )}
          {activeTab === "context" && (
            <section>
              <ContextSection onDirtyChange={reportDirty.context} />
            </section>
          )}
          {activeTab === "web" && (
            <section>
              <ServerSettingsFields
                showGroup={(groupId) => groupId === "webSearch"}
                onDirtyChange={reportDirty.web}
                fieldGroups={[
                  { title: t("联网模式", "Network mode"), keys: ["webSearchMode", "offlineMode"] },
                  { title: t("出站请求", "Outbound requests"), keys: ["userAgent"] },
                ]}
              />
              <WebProvidersSection />
            </section>
          )}
          {activeTab === "skills" && (
            <section>
              <SkillsSection />
            </section>
          )}
          {activeTab === "extensions" && (
            <section>
              <ExtensionsSection />
            </section>
          )}
          {activeTab === "agentPresets" && <AgentPresetsSection />}
          {activeTab === "pricing" && (
            <section>
              <PricingSection onDirtyChange={reportDirty.pricing} />
              <ServerSettingsFields
                showGroup={(groupId) => groupId === "exchangeRate"}
                onDirtyChange={reportDirty.exchange}
              />
            </section>
          )}
          {activeTab === "prompt" && (
            <section>
              <PromptSection {...(currentSession.data?.cwd ? { sessionCwd: currentSession.data.cwd } : {})} onDirtyChange={reportDirty.prompt} onOpenAgentPresets={() => selectTab("agentPresets")} />
            </section>
          )}
          {activeTab === "notifications" && (
            <section>
              <NotificationsSection />
            </section>
          )}
          {activeTab === "info" && (
            <section>
              <ServerInfoSection />
              <h4>{t("系统与存储", "System and storage")}</h4>
              <SystemStorageSection onDirtyChange={reportDirty.systemStorage} />
            </section>
          )}
            </div>
            <div className="dialog-actions settings-actions">
              <button className="btn" onClick={requestClose}>{t("完成", "Done")}</button>
            </div>
          </main>
        </div>
      </div>
      {confirmDialogElement}
    </dialog>
  );
}
