/**
 * 待回答卡（ask_user 交互卡 / 权限确认卡 / 计划审批卡）的展开记忆与手风琴规则。
 *
 * 主列（.wb-main）`overflow: hidden` 且不滚动，这些卡又是消息列表之外的兄弟节点：
 * 高度无上限时卡片底部（选项/提交按钮）与 Composer 会被直接裁掉且滚不到。护栏在 CSS
 * （.pending-zone / .pending-body 限高内滚），这里只负责「同时只展开一张 + 可收起 + 记忆」：
 * - 默认展开队列最早的未回答卡，其余收成一行摘要（点摘要即展开它、原展开卡自动收起）；
 * - 收起当前展开卡 = 把当前这批待回答卡全部收起（手风琴语义下再展开任意一张即可恢复）；
 * - 用户的选择按卡片 id 记在 sessionStorage（本会话有效，切标签/刷新不丢）；
 * - 新出现的卡（从未被收起过的 id）默认展开。
 */
import { useCallback, useMemo, useRef } from "react";
import { createStore, useStore } from "../../app/store";

/** 单个会话的展开记忆：open 为唯一展开的卡片 id；closed 为被用户收起过的卡片 id */
interface PendingSession {
  open?: string;
  closed: Record<string, true>;
}

export interface PendingCardsState {
  cards: Record<string, PendingSession>;
}

const STORAGE_KEY = "owc-pending-cards";

/** sessionStorage 反序列化（纯函数）：坏数据/旧版本格式一律按「无记忆」处理，不抛错 */
export function parsePendingCards(raw: string | null): PendingCardsState {
  if (!raw) return { cards: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { cards: {} };
    const cards = (parsed as { cards?: unknown }).cards;
    if (!cards || typeof cards !== "object" || Array.isArray(cards)) return { cards: {} };
    return { cards: cards as Record<string, PendingSession> };
  } catch {
    return { cards: {} };
  }
}

function load(): PendingCardsState {
  try {
    return parsePendingCards(window.sessionStorage.getItem(STORAGE_KEY));
  } catch {
    return { cards: {} };
  }
}

export const pendingCardsStore = createStore<PendingCardsState>(load());

function persist(): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(pendingCardsStore.get()));
  } catch {
    // 隐私模式/配额满：记忆失效不影响本会话内的展开状态
  }
}

/**
 * 当前应展开的卡片 id（纯函数，便于单测）：
 * 显式展开且未被收起 → 用它；否则取最早的「从未被收起过」的卡片；全被收起过 → undefined（全部收起）。
 */
export function resolveExpandedId(entry: PendingSession | undefined, ids: readonly string[]): string | undefined {
  if (entry?.open && ids.includes(entry.open) && !entry.closed[entry.open]) return entry.open;
  return ids.find((id) => !entry?.closed[id]);
}

/** 点击收起/展开后的新记忆（纯函数）：收起当前展开卡 = 收起整批；展开某张 = 只展开它 */
export function nextPendingSession(entry: PendingSession | undefined, ids: readonly string[], id: string): PendingSession {
  const closed = { ...entry?.closed };
  if (resolveExpandedId(entry, ids) === id) {
    for (const pending of ids) closed[pending] = true;
    return { closed };
  }
  delete closed[id];
  return { open: id, closed };
}

export const pendingCards = {
  /** 收起/展开某张卡（ids 为当前会话全部待回答卡片 id，稳定顺序） */
  toggle(sessionId: string, ids: readonly string[], id: string): void {
    pendingCardsStore.set((state) => ({
      cards: { ...state.cards, [sessionId]: nextPendingSession(state.cards[sessionId], ids, id) },
    }));
    persist();
  },
  /** 会话删除：清掉该会话记忆 */
  forgetSession(sessionId: string): void {
    pendingCardsStore.set((state) => {
      if (!(sessionId in state.cards)) return {};
      const { [sessionId]: _removed, ...remaining } = state.cards;
      return { cards: remaining };
    });
    persist();
  },
};

/**
 * 待回答区（.pending-zone）的高度上限（px）：「会话区可用高度（移动端再与真实可视高度取小）
 * 扣掉实测 chrome 高度（顶栏 / 标签条 / Composer，按真实 DOM 量，不拍常数）」之后，
 * 按比例分给待回答区，其余留给消息列表（对话区保底见下）。
 *
 * 上限加在**容器**上而不是卡内容上：卡片能折叠成一行，所以不必把卡内容强行截断
 * （截断处正好落在选项中间，观感很差）。卡内容因此永远完整渲染，超出的部分由容器整体
 * 滚动，操作行（提交回答 / 允许一次）吸附容器底部常驻可见。
 *
 * 桌面（半屏）：比例 0.5 + 保底 200px —— 做权限决定时仍看得到上下文。
 * 移动端（mobile=true）：比例 0.65 + 保底 120px —— 窄屏没有并排看的空间，
 * 上下文留一条即可；长选项列表要能一眼看到多个选项，否则只能盲选。
 */
/** 待回答区最多占可用高度的比例 */
const PENDING_RATIO = 0.5;
const PENDING_RATIO_MOBILE = 0.65;
/** 对话区（消息列表 / 子代理线程）保底高度：待回答区再大也不能把它挤到 0 */
const PENDING_CONVERSATION_FLOOR = 200;
const PENDING_CONVERSATION_FLOOR_MOBILE = 120;
/** 待回答区最小可用高度（空间极小时仍保证卡头与操作行可滚到） */
const PENDING_MIN = 120;
const PENDING_MIN_MOBILE = 168;

/**
 * 待回答区高度上限：
 * - 空间充足（按比例分配后对话区仍 ≥ 保底）时取「可用高度 × 比例」；
 * - 空间不足（软键盘弹出等）时让出保底，仍不低于最小可用高度；
 * - 极端矮屏下与旧行为一致：不小于最小可用高度（容器自身可滚，Composer 不被挤出去）。
 */
export function pendingZoneMaxHeight(options: PendingZoneMaxHeightInput): number {
  const { workbenchHeight, viewportHeight, chromeHeight = 0, mobile = false } = options;
  // chrome 未能量到（首帧/异常布局）时用保守预留，避免把 Composer 挤出可视区
  const chrome = chromeHeight > 0 ? chromeHeight : (mobile ? PENDING_CHROME_FALLBACK_MOBILE : PENDING_CHROME_FALLBACK);
  // 软键盘弹出时 window.innerHeight 不缩小，会话区高度可能大于真实可视高度：取小兜底
  const usable = Math.max(0, Math.min(workbenchHeight, viewportHeight) - chrome);
  const floor = mobile ? PENDING_CONVERSATION_FLOOR_MOBILE : PENDING_CONVERSATION_FLOOR;
  const minPending = mobile ? PENDING_MIN_MOBILE : PENDING_MIN;
  const ratio = mobile ? PENDING_RATIO_MOBILE : PENDING_RATIO;
  // 按比例分完仍能给对话区留下保底，才按比例走；否则整块让给对话区、只留最小可用高度
  const limit = usable * (1 - ratio) >= floor ? Math.floor(usable * ratio) : Math.max(usable - floor, minPending);
  return Math.max(minPending, Math.min(usable, limit));
}

export interface PendingZoneMaxHeightInput {
  /** 会话区（.workbench）可用高度 */
  workbenchHeight: number;
  /** 真实可视高度（移动端取 visualViewport.height） */
  viewportHeight: number;
  /** 实测 chrome 高度：会话区内除待回答区与标签面板外的所有兄弟节点（顶栏/标签条/Composer） */
  chromeHeight?: number;
  mobile?: boolean;
}

/** chrome 高度未量到时的保守预留（桌面：顶栏 + 标签条 + Composer） */
export const PENDING_CHROME_FALLBACK = 180;
/** chrome 高度未量到时的保守预留（移动端） */
const PENDING_CHROME_FALLBACK_MOBILE = 150;

export interface PendingAccordion {
  /** 当前展开的卡片 id；undefined 表示全部收起 */
  expandedId: string | undefined;
  isExpanded(id: string): boolean;
  toggle(id: string): void;
}

/** React 绑定：某会话待回答卡的展开状态（ids 需稳定引用，顺序即「队列最早在前」） */
export function usePendingAccordion(sessionId: string, ids: readonly string[]): PendingAccordion {
  const entry = useStore(pendingCardsStore, (state) => state.cards[sessionId]);
  const expandedId = useMemo(() => resolveExpandedId(entry, ids), [entry, ids]);
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const toggle = useCallback((id: string): void => pendingCards.toggle(sessionId, idsRef.current, id), [sessionId]);
  return {
    expandedId,
    isExpanded: (id: string) => id === expandedId,
    toggle,
  };
}
