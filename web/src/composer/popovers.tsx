import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode } from "react";
import type { ModelCapabilities, ModelProfile, PermissionMode } from "../lib/contracts";
import { Icon } from "../components/Icon";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ModelCapabilityBadges } from "../components/ModelCapabilityBadges";
import { useI18n } from "../i18n";
import { shortModelName } from "../lib/model-name";

/**
 * Composer 底栏的配置上弹层：权限模式（ask/acceptEdits/review/yolo）、
 * 模式开关（计划/Swarm/目标）、模型与思考程度合并选择。
 * 数据链路：选择统一经 onConfig 走 PUT /api/sessions/:id/config。
 */

/** 通用弹层：透明遮罩点击 / Esc 关闭；以触发按钮（父容器 .composer-menu）为锚 fixed 定位并 clamp 进视口。
 *  role=dialog 用于含表单控件的模型配置弹层（打开聚焦、Esc 还焦触发按钮）；role=menu 用于纯选项菜单。 */
function Popover({ open, onClose, children, role = "menu", label, className, onContentKeyDown }: {
  open: boolean;
  onClose(): void;
  children: ReactNode;
  role?: "menu" | "dialog";
  label?: string;
  className?: string;
  onContentKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}): ReactElement | null {
  const menuRef = useRef<HTMLDivElement>(null);
  // null = 尚未测量，首帧不可见（CSS visibility:hidden），测量后 fixed 定位
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  // onClose 常由调用方内联生成；放 ref 避免每次父组件重渲染都重装监听/重测位置。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const focusedRef = useRef(false);

  useEffect(() => {
    if (!open) {
      setPosition(null);
      focusedRef.current = false;
      return undefined;
    }
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    document.addEventListener("keydown", onKey);
    const update = (): void => {
      const menu = menuRef.current;
      const anchor = menu?.parentElement;
      if (!menu || !anchor) return;
      const rect = anchor.getBoundingClientRect();
      const margin = 8;
      const menuWidth = menu.offsetWidth || 320;
      const menuHeight = menu.offsetHeight || 240;
      // 纵向空间以 visualViewport 为准：iOS 键盘弹出时 innerHeight 不缩，
      // 翻转到下方的菜单会落在键盘遮挡区内
      const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
      const left = Math.min(Math.max(rect.left, margin), Math.max(margin, window.innerWidth - menuWidth - margin));
      // 默认弹在按钮上方；上方放不下时翻到下方，仍放不下则贴可视区底
      const above = rect.top - 6 - menuHeight;
      const top = above >= margin ? above : Math.min(rect.bottom + 6, Math.max(margin, viewportHeight - menuHeight - margin));
      setPosition({ left, top });
    };
    // 双帧测量：懒加载内容第二帧再校正一次
    update();
    const raf = requestAnimationFrame(update);
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    // 内容高度变化（供应商分组展开/收起、能力徽章加载）后重新贴边，避免弹层被视口裁切
    const observer = typeof ResizeObserver === "function" && menuRef.current ? new ResizeObserver(() => update()) : undefined;
    if (observer && menuRef.current) observer.observe(menuRef.current);
    return () => {
      document.removeEventListener("keydown", onKey);
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
      observer?.disconnect();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [open]);

  // 测量完成后把焦点移入 dialog（当前选中模型项优先），延迟到 anchored 定位生效后避免焦点落到 visibility:hidden 元素。
  useEffect(() => {
    if (!open || role !== "dialog" || !position || focusedRef.current) return;
    const menu = menuRef.current;
    if (!menu) return;
    const target = menu.querySelector<HTMLElement>("[data-autofocus]")
      ?? menu.querySelector<HTMLElement>('button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
    if (target) {
      target.focus({ preventScroll: true });
      // 当前模型可能位于很长的分组列表底部：focus 的 preventScroll 会保留浏览器滚到顶部，
      // 手动把选中项滚进列表视口（只调整内部滚动容器，不带动页面）。
      const scroller = target.closest<HTMLElement>(".popover-scroll");
      if (scroller) {
        const itemRect = target.getBoundingClientRect();
        const viewportRect = scroller.getBoundingClientRect();
        const padding = 8;
        if (itemRect.top < viewportRect.top + padding) {
          scroller.scrollTop -= viewportRect.top + padding - itemRect.top;
        } else if (itemRect.bottom > viewportRect.bottom - padding) {
          scroller.scrollTop += itemRect.bottom - (viewportRect.bottom - padding);
        }
      }
      focusedRef.current = true;
    }
  }, [open, role, position]);

  if (!open) return null;
  return (
    <>
      <div className="popover-overlay" aria-hidden onClick={() => onCloseRef.current()} />
      <div
        ref={menuRef}
        className={`popover-menu${className ? ` ${className}` : ""}${position ? " popover-menu-anchored" : ""}`}
        role={role}
        {...(label ? { "aria-label": label } : {})}
        style={position ? { left: position.left, top: position.top } : undefined}
        onKeyDown={onContentKeyDown}
      >
        {children}
      </div>
    </>
  );
}

/** 带勾选列的选项：dialog 内为普通按钮（aria-pressed），menu 内为 menuitemradio。 */
function MenuOption({ selected, label, description, onSelect, inDialog = false }: {
  selected: boolean;
  label: string;
  description?: string;
  onSelect(): void;
  inDialog?: boolean;
}): ReactElement {
  return (
    <button
      type="button"
      {...(inDialog
        ? { "aria-pressed": selected, ...(selected ? { "data-autofocus": "" } : {}) }
        : { role: "menuitemradio", "aria-checked": selected })}
      className={`popover-item${selected ? " selected" : ""}`}
      onClick={onSelect}
    >
      <span className="popover-item-check" aria-hidden>{selected ? <Icon name="check" size={13} /> : null}</span>
      <span className="popover-item-text">
        <span className="popover-item-label">{label}</span>
        {description ? <span className="popover-item-desc">{description}</span> : null}
      </span>
    </button>
  );
}

const PERMISSION_OPTIONS: Array<{ value: PermissionMode; label: [string, string]; description: [string, string] }> = [
  { value: "ask", label: ["逐次确认", "Confirm each"], description: ["每个工具操作都需要你手动确认；只读探查命令（head/ls/find 等）自动放行", "Every tool action requires your manual confirmation; read-only inspection commands (head/ls/find etc.) are auto-approved"] },
  { value: "acceptEdits", label: ["接受编辑", "Accept edits"], description: ["自动批准文件写入与编辑，其他工具操作仍会询问", "File writes and edits are auto-approved; other tool actions still ask"] },
  { value: "review", label: ["智能审核", "Smart review"], description: ["文件编辑直接接受；低风险命令机器放行，高危命令询问你，其余由模型审核", "File edits are accepted; low-risk commands run directly, high-risk ones ask you, and the rest go through model review"] },
  { value: "yolo", label: ["完全自主", "Full autonomy"], description: ["完全自主运行，智能体自己做决定，不再询问", "Runs fully autonomously; the agent decides on its own and never asks"] },
];

/** 权限模式弹层（disabled 由调用方控制；运行中不禁用——服务端支持运行中热切）。
 * 切到完全自主（yolo）需先过风险确认对话框。 */
export function PermissionModeMenu({ value, disabled = false, onChange }: {
  value: PermissionMode;
  disabled?: boolean;
  onChange(mode: PermissionMode): void;
}): ReactElement {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  // yolo 风险确认：勾选「我已了解风险」后确认才可点；取消/Esc/背板不提交
  const [confirmingYolo, setConfirmingYolo] = useState(false);
  const [yoloAck, setYoloAck] = useState(false);
  const current = PERMISSION_OPTIONS.find((option) => option.value === value) ?? PERMISSION_OPTIONS[0]!;
  return (
    <div className="composer-menu">
      <button
        type="button"
        className={`composer-menu-btn${open ? " open" : ""}`}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("权限模式", "Permission mode")}
        onClick={() => setOpen((v) => !v)}
      >
        {t(...current.label)}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} label={t("权限模式", "Permission mode")}>
        {PERMISSION_OPTIONS.map((option) => (
          <MenuOption
            key={option.value}
            selected={option.value === value}
            label={t(...option.label)}
            description={t(...option.description)}
            onSelect={() => {
              setOpen(false);
              if (option.value === "yolo" && value !== "yolo") {
                setYoloAck(false);
                setConfirmingYolo(true);
                return;
              }
              onChange(option.value);
            }}
          />
        ))}
      </Popover>
      <ConfirmDialog
        open={confirmingYolo}
        title={t("切换到完全自主？", "Switch to full autonomy?")}
        body={t("完全自主（yolo）将自动放行全部工具操作，智能体不再逐次征求你的确认。", "Full autonomy (yolo) auto-approves every tool action; the agent will no longer ask for your confirmation.")}
        warning={t("沙盒仍然生效：yolo 只跳过确认，不解除或扩大沙盒隔离；请只在可信任务中开启。", "The sandbox stays in effect: yolo only skips confirmations and does not lift or widen isolation. Enable it only for tasks you trust.")}
        confirmLabel={t("切换到完全自主", "Switch to full autonomy")}
        confirmDisabled={!yoloAck}
        confirmDisabledReason={yoloAck ? undefined : t("请先勾选「我已了解风险」", "Check the acknowledgement first")}
        onCancel={() => setConfirmingYolo(false)}
        onConfirm={() => {
          setConfirmingYolo(false);
          onChange("yolo");
        }}
      >
        <label className="confirm-ack">
          <input type="checkbox" checked={yoloAck} onChange={(event) => setYoloAck(event.target.checked)} />
          {t("我已了解风险", "I understand the risk")}
        </label>
      </ConfirmDialog>
    </div>
  );
}

/** 模式弹层的单个开关行（图标 + 文案 + toggle）。 */
function ModeToggle({ icon, label, description, checked, onChange }: {
  icon: "edit" | "layers" | "pin";
  label: string;
  description: string;
  checked: boolean;
  onChange(checked: boolean): void;
}): ReactElement {
  return (
    <div className={`popover-toggle${checked ? " selected" : ""}`}>
      <span className="popover-toggle-icon" aria-hidden><Icon name={icon} size={14} /></span>
      <span className="popover-item-text">
        <span className="popover-item-label">{label}</span>
        <span className="popover-item-desc">{description}</span>
      </span>
      <span className={`toggle-switch${checked ? " on" : ""}`}>
        <input
          type="checkbox"
          checked={checked}
          aria-label={label}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span className="toggle-knob" aria-hidden />
      </span>
    </div>
  );
}

/** 「模式」弹层：计划 / 目标（互斥单值 agentMode）+ Swarm（独立布尔开关）。 */
export function AgentModeMenu({ agentMode, swarmEnabled, disabled, onConfig }: {
  agentMode: "plan" | "code" | "goal" | undefined;
  swarmEnabled: boolean;
  disabled: boolean;
  onConfig(body: Record<string, unknown>): void;
}): ReactElement {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const planActive = agentMode === "plan";
  const goalActive = agentMode === "goal";
  const activeBadges = [planActive ? t("计划", "Plan") : "", goalActive ? t("目标", "Goal") : "", swarmEnabled ? "Swarm" : ""].filter(Boolean).join(" · ");
  return (
    <div className="composer-menu">
      <button
        type="button"
        className={`composer-menu-btn${open ? " open" : ""}${activeBadges ? " active" : ""}`}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("模式", "Mode")}
        onClick={() => setOpen((v) => !v)}
      >
        {t("模式", "Mode")}
        {activeBadges ? <span className="pill small accent composer-menu-badge">{activeBadges}</span> : null}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} label={t("模式", "Mode")}>
        <ModeToggle
          icon="edit"
          label={t("计划", "Plan")}
          description={t("先让智能体梳理计划，再修改文件", "Let the agent draft a plan before modifying files")}
          checked={planActive}
          onChange={(checked) => onConfig({ agentMode: checked ? "plan" : null })}
        />
        <ModeToggle
          icon="layers"
          label="Swarm"
          description={t("并行运行多个智能体，适合大范围探索", "Run multiple agents in parallel; suited for broad exploration")}
          checked={swarmEnabled}
          onChange={(checked) => onConfig({ swarmEnabled: checked })}
        />
        <ModeToggle
          icon="pin"
          label={t("目标", "Goal")}
          description={t("持续跟踪一个目标，主模型自评未完成时自动续跑（最多 10 次）", "Keep tracking a goal; auto-continue on incomplete self-evaluation (up to 10 times)")}
          checked={goalActive}
          onChange={(checked) => onConfig({ agentMode: checked ? "goal" : null })}
        />
      </Popover>
    </div>
  );
}

/** 思考档标签：关/默认/自适应 + 七档 effort（max/ultra 不翻译）。徽标与滑块共用。 */
export const THINKING_LABEL: Record<string, [string, string]> = { adaptive: ["自适应", "Adaptive"], enabled: ["默认", "Default"], disabled: ["关", "Off"] };
export const EFFORT_LABEL: Record<string, [string, string]> = {
  minimal: ["最低", "Minimal"],
  low: ["低", "Low"],
  medium: ["中", "Medium"],
  high: ["高", "High"],
  xhigh: ["极高", "Extra high"],
  max: ["max", "max"],
  ultra: ["ultra", "ultra"],
};

/** 模型 + 思考程度合并弹层：模型按供应商分组（可折叠），底部固定区为能力徽章 + 思考开关/程度滑块 + 「更多模型…」。
 *  disabled 由调用方控制；运行中不禁用——服务端允许热切模型/思考档，主循环下一 turn 生效。 */
export function ModelMenu({ current, selectableModels, selectionUnavailable, effortLevels, showEffortSlider, thinkingOn, currentEffort, defaultOnValue, thinkingBadge, thinkingControlSupported, currentServiceTier, currentReasoningMode, persistentReasoning, disabled = false, onSelectModel, onSelectThinking, onSelectServiceTier, onSelectReasoningMode, onTogglePersistentReasoning, onOpenModelSettings, capabilities }: {
  current: { provider: string; model: string };
  selectableModels: ModelProfile[];
  /** 当前会话模型不在可用清单中（provider 未配置等）：顶部固定展示一条选中态 */
  selectionUnavailable: boolean;
  /** 有效 effort 档位（模型已声明子集；未声明且对思考毫无声明时默认五档，不含 minimal/ultra）。滑块档位 = [默认, ...effortLevels] */
  effortLevels: string[];
  /** 是否显示思考强度滑块：已声明 effort，或对思考毫无声明（兜底默认档）。仅声明思考开关不显示。 */
  showEffortSlider: boolean;
  thinkingOn: boolean;
  currentEffort?: string | undefined;
  /** 滑块左端点（默认）与开关 on 的无 effort 取值（mode:enabled 或 mode:adaptive） */
  defaultOnValue: string;
  thinkingBadge?: [string, string] | undefined;
  thinkingControlSupported: boolean;
  currentServiceTier?: string | undefined;
  currentReasoningMode?: "standard" | "pro" | undefined;
  /** 当前会话是否启用 Responses 持续思考（24h 后台）。 */
  persistentReasoning?: boolean;
  disabled?: boolean;
  onSelectModel(item: ModelProfile): void;
  onSelectThinking(value: string): void;
  /** OpenAI service_tier 选择；null = 不指定。 */
  onSelectServiceTier(value: string | null): void;
  /** Responses reasoning.mode 选择；null = standard/不指定。 */
  onSelectReasoningMode(value: "standard" | "pro" | null): void;
  onTogglePersistentReasoning(checked: boolean): void;
  onOpenModelSettings(): void;
  capabilities?: ModelCapabilities | undefined;
}): ReactElement {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  // 分组折叠：默认只展开当前模型所在供应商组（单组时展开），其余收起
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const groups = useMemo(() => {
    const map = new Map<string, ModelProfile[]>();
    for (const item of selectableModels) {
      const list = map.get(item.provider) ?? [];
      list.push(item);
      map.set(item.provider, list);
    }
    return [...map.entries()];
  }, [selectableModels]);

  const stops = [THINKING_LABEL.enabled!, ...effortLevels.map((tier) => EFFORT_LABEL[tier] ?? [tier, tier])] as Array<[string, string]>;
  // 防御：effort 未命中当前声明档位（indexOf → -1）时不落入「默认」高亮（与徽标 effort 不一致），
  // 滑块端点 0 只在 thinkingOn=false 或未选 effort 时生效
  const currentIndex = currentEffort ? effortLevels.indexOf(currentEffort) : -1;
  const sliderIndex = thinkingOn && currentIndex >= 0 ? currentIndex + 1 : 0;
  const sliderDisabled = !thinkingControlSupported || !thinkingOn || persistentReasoning;
  const currentLevelText = persistentReasoning
    ? t("24h 持续", "24h persistent")
    : !thinkingOn ? t(...THINKING_LABEL.disabled!) : t(...stops[sliderIndex]!);
  const lockNoteId = "model-thinking-lock-note";
  const onDialogKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("select, input, textarea")) return;
    const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".popover-scroll .popover-item:not(.disabled)")];
    if (options.length === 0) return;
    const index = options.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = options.length - 1;
    else if (event.key === "ArrowDown") next = index < 0 ? 0 : (index + 1) % options.length;
    else next = index < 0 ? options.length - 1 : (index - 1 + options.length) % options.length;
    event.preventDefault();
    options[next]?.focus();
  };

  return (
    <div className="composer-menu">
      <button
        type="button"
        className={`composer-menu-btn model-menu-btn${open ? " open" : ""}`}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("模型与推理配置", "Model and reasoning")}
        {...(current.model ? {
          title: [
            `${current.provider}/${current.model}`,
            persistentReasoning ? t("持续思考 24h", "Persistent reasoning 24h") : null,
            currentServiceTier ? `${t("服务层级", "Service tier")} ${currentServiceTier}` : null,
            currentReasoningMode ? `${t("推理模式", "Reasoning mode")} ${currentReasoningMode === "pro" ? "Pro" : "Standard"}` : null,
          ].filter(Boolean).join(" · "),
        } : {})}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="model-menu-btn-label">
          {/* 只显模型名（provider 前缀在底部状态栏有完整展示）；思考程度文本始终完整显示，
              空间不足时被收缩省略的是模型名（model-menu-btn-name） */}
          <span className="model-menu-btn-name">
            {/* 桌面显示去掉 provider 前缀的模型 id；窄屏（≤768px）换短名，避免截成「claude-son…」 */}
            <span className="model-name-full">
              {(current.model || t("未选择模型", "No model")).includes("/")
                ? (current.model || "").split("/").pop()
                : current.model || t("未选择模型", "No model")}
            </span>
            <span className="model-name-short">{current.model ? shortModelName(current.model, 16) : t("未选择模型", "No model")}</span>
          </span>
          {thinkingBadge ? <span className="model-menu-btn-thinking"> · {t(...thinkingBadge)}</span> : null}
          {currentServiceTier ? <span className="model-menu-btn-thinking"> · {currentServiceTier}</span> : null}
          {currentReasoningMode === "pro" ? <span className="model-menu-btn-thinking"> · Pro</span> : null}
        </span>
      </button>
      <Popover open={open} onClose={() => setOpen(false)} role="dialog" label={t("模型与推理配置", "Model and reasoning")} className="model-popover" onContentKeyDown={onDialogKeyDown}>
        <div className="popover-scroll">
          <div className="popover-section">
            {selectionUnavailable && current.model ? (
              <div className="popover-item selected">
                <span className="popover-item-check" aria-hidden><Icon name="check" size={13} /></span>
                <span className="popover-item-text">
                  <span className="popover-item-label mono">{t(`${current.model}【${current.provider}】`, `${current.model} (${current.provider})`)}</span>
                  <span className="popover-item-desc">{t("当前模型不在可用清单中", "Current model is not in the available list")}</span>
                </span>
              </div>
            ) : null}
            {selectableModels.length === 0 && !current.model ? (
              <div className="popover-item disabled"><span className="popover-item-label">{t("暂无可用模型", "No model available")}</span></div>
            ) : null}
            {groups.map(([provider, items]) => {
              const isCollapsed = collapsed[provider] ?? (groups.length > 1 && !items.some((item) => item.provider === current.provider && item.id === current.model));
              return (
                <div className="popover-group" key={provider}>
                  <button
                    type="button"
                    className="popover-group-header"
                    aria-expanded={!isCollapsed}
                    onClick={() => setCollapsed((prev) => ({ ...prev, [provider]: !isCollapsed }))}
                  >
                    <span className={`popover-group-chevron${isCollapsed ? " collapsed" : ""}`} aria-hidden><Icon name="chevron-down" size={12} /></span>
                    <span className="popover-group-name">{provider}</span>
                    <span className="popover-group-count">{items.length}</span>
                  </button>
                  {!isCollapsed && items.map((item) => {
                    const selected = item.provider === current.provider && item.id === current.model;
                    return (
                      <MenuOption
                        key={`${item.provider}/${item.id}`}
                        selected={selected}
                        label={item.id}
                        inDialog
                        onSelect={() => { onSelectModel(item); setOpen(false); }}
                      />
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
        <div className="popover-fixed">
          {capabilities ? (
            <div className="popover-section">
              <span className="popover-section-label">{t("模型能力", "Model capabilities")}</span>
              <div className="popover-capabilities"><ModelCapabilityBadges capabilities={capabilities} /></div>
            </div>
          ) : null}
          <div className="popover-section popover-thinking">
            <label className="popover-thinking-row" title={persistentReasoning ? t("持续思考（24h）开启时不可调整思考", "Thinking cannot be changed while persistent reasoning (24h) is on") : undefined}>
              <span className="popover-section-label">{t("思考", "Thinking")}</span>
              <span className={`toggle-switch${thinkingOn && !persistentReasoning ? " on" : ""}`}>
                <input
                  type="checkbox"
                  checked={thinkingOn}
                  disabled={!thinkingControlSupported || persistentReasoning}
                  aria-label={t("思考", "Thinking")}
                  {...(persistentReasoning ? { "aria-describedby": lockNoteId } : {})}
                  onChange={(event) => onSelectThinking(event.target.checked ? (currentEffort ? `effort:${currentEffort}` : defaultOnValue) : "default")}
                />
                <span className="toggle-knob" aria-hidden />
              </span>
            </label>
            {persistentReasoning && (
              <p className="popover-inline-note" id={lockNoteId}>{t("持续思考（24h）开启时不可调整思考开关与档位", "Thinking cannot be changed while persistent reasoning (24h) is on")}</p>
            )}
            {showEffortSlider && (
            <div className={`thinking-slider${sliderDisabled ? " disabled" : ""}`} role="group" aria-label={t("思考程度", "Thinking effort")} {...(persistentReasoning ? { "aria-describedby": lockNoteId } : {})}>
              <div className="thinking-slider-row">
                <span className="thinking-slider-end">{t("更快", "Faster")}</span>
                <div className="thinking-cells">
                  {stops.map((label, index) => (
                    <button
                      key={label[1]}
                      type="button"
                      className={`thinking-cell${index <= sliderIndex && !sliderDisabled ? " filled" : ""}${index === sliderIndex && !sliderDisabled ? " current" : ""}`}
                      disabled={sliderDisabled}
                      aria-label={t(...label)}
                      aria-pressed={index === sliderIndex}
                      title={t(...label)}
                      onClick={() => onSelectThinking(index === 0 ? defaultOnValue : `effort:${effortLevels[index - 1]}`)}
                    />
                  ))}
                </div>
                <span className="thinking-slider-end">{t("更聪明", "Smarter")}</span>
                <span className={`thinking-slider-current${thinkingOn ? " active" : ""}`}>{currentLevelText}</span>
              </div>
            </div>
            )}
          </div>
          {(capabilities?.serviceTiers?.length || capabilities?.reasoningModes?.length || capabilities?.persistentReasoning) ? (
            <div className="popover-section popover-advanced">
              {capabilities?.serviceTiers?.length ? (
                <label className="popover-select-row">
                  <span className="popover-section-label">{t("服务层级", "Service tier")}</span>
                  <select
                    className="input"
                    aria-label={t("服务层级", "Service tier")}
                    value={capabilities.serviceTiers.includes(currentServiceTier ?? "") ? currentServiceTier ?? "" : ""}
                    onChange={(event) => onSelectServiceTier(event.target.value || null)}
                  >
                    <option value="">{t("默认", "Default")}</option>
                    {capabilities.serviceTiers.map((tier) => <option key={tier} value={tier}>{tier}</option>)}
                  </select>
                </label>
              ) : null}
              {capabilities?.reasoningModes?.length ? (
                <label className="popover-select-row">
                  <span className="popover-section-label">{t("推理模式", "Reasoning mode")}</span>
                  <select
                    className="input"
                    aria-label={t("推理模式", "Reasoning mode")}
                    value={currentReasoningMode ?? ""}
                    disabled={persistentReasoning}
                    title={persistentReasoning ? t("持续思考（24h）开启时不可调整推理模式", "Reasoning mode cannot be changed while persistent reasoning (24h) is on") : undefined}
                    {...(persistentReasoning ? { "aria-describedby": lockNoteId } : {})}
                    onChange={(event) => onSelectReasoningMode(event.target.value === "" ? null : event.target.value as "standard" | "pro")}
                  >
                    <option value="">{t("默认", "Default")}</option>
                    {capabilities.reasoningModes.map((mode) => <option key={mode} value={mode}>{mode === "pro" ? "Pro" : "Standard"}</option>)}
                  </select>
                </label>
              ) : null}
              {capabilities?.persistentReasoning ? (
                <label className="popover-check-row" title={t("24 小时持续思考；后台长任务，可能显著增加 token 与费用", "24h persistent reasoning; background long-running job that may substantially increase tokens and cost")}>
                  <span className="popover-section-label">{t("持续思考（24h）", "Persistent reasoning (24h)")}</span>
                  <span className={`toggle-switch${persistentReasoning ? " on" : ""}`}>
                    <input
                      type="checkbox"
                      checked={persistentReasoning === true}
                      aria-label={t("持续思考（24h）", "Persistent reasoning (24h)")}
                      onChange={(event) => onTogglePersistentReasoning(event.target.checked)}
                    />
                    <span className="toggle-knob" aria-hidden />
                  </span>
                </label>
              ) : null}
            </div>
          ) : null}
          <div className="popover-section popover-footer">
            <button type="button" className="popover-more" onClick={() => { onOpenModelSettings(); setOpen(false); }}>
              {t("更多模型…", "More models…")}
            </button>
          </div>
        </div>
      </Popover>
    </div>
  );
}
