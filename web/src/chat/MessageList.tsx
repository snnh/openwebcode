import { Fragment, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import type { ChatMessage, LiveSubagentRun } from "../lib/contracts";
import { isSubagentToolCallName } from "../lib/subagent-runs";
import { useI18n } from "../i18n";
import { formatDateTime } from "../lib/format";
import { Icon } from "../components/Icon";
import { MemoMessageCard } from "./MessageCard";
import { shellCommandOf } from "../lib/shell-messages";
import { ProcessFold } from "./ProcessFold";
import { LiveStream } from "./LiveStream";
import { RunErrorCard } from "./cards/RunErrorCard";
import { LiveActivityBar } from "./cards/LiveActivityBar";
import { ConversationSearchBar, findMatches, highlightArticle, unwrapSearchMarks } from "./search";
import { CONVERSATION_SEARCH_EVENT, type MessageListProps } from "./types";
import { createScrollFollower, type ScrollFollower } from "./scroll-controller";
import { buildRenderItems, buildToolResultIndex, insertCompactionMarkers, insertProducedFiles, isFullyPairedToolMessage, turnOf } from "./message-groups";
import { CompactionRow } from "./cards/CompactionRow";
import { ProducedFilesRow } from "./cards/ProducedFilesRow";

/** 提取消息内 subagent/spawn_swarm（含历史旧名 spawn_task）工具调用关联的实时子代理运行（无则 undefined，保持 memo 稳定） */
function liveRunsForMessage(
  message: ChatMessage,
  liveByCallId: ReadonlyMap<string, LiveSubagentRun[]>,
): LiveSubagentRun[] | undefined {
  let runs: LiveSubagentRun[] | undefined;
  for (const block of message.content) {
    if (block.type !== "tool_call" || !isSubagentToolCallName(block.name) || !block.id) continue;
    const matched = liveByCallId.get(block.id);
    if (!matched) continue;
    if (!runs) runs = [];
    for (const run of matched) if (!runs.includes(run)) runs.push(run);
  }
  return runs;
}

/** 工具结果索引按值比较：消息数组重建但工具配对/结果引用未变时复用旧对象，避免击穿 MemoMessageCard。 */
function sameToolIndex(a: ReturnType<typeof buildToolResultIndex>, b: ReturnType<typeof buildToolResultIndex>): boolean {
  const aStatus = Object.keys(a.status);
  if (aStatus.length !== Object.keys(b.status).length) return false;
  for (const key of aStatus) if (a.status[key] !== b.status[key]) return false;
  if (a.paired.size !== b.paired.size) return false;
  for (const id of a.paired) if (!b.paired.has(id)) return false;
  const aBlocks = Object.keys(a.blocks);
  if (aBlocks.length !== Object.keys(b.blocks).length) return false;
  for (const key of aBlocks) if (a.blocks[key] !== b.blocks[key]) return false;
  return true;
}

/**
 * 聊天滚动区：消息列表 + 流式区 + 权限卡 + 活动条 + 搜索 + 分页哨兵 + 回到底部。
 *
 * 与旧 ExecutionTrack 的关键差异（三个滚动 bug 的根治）：
 * ① 废弃 JS 虚拟化（spacer/估算高/测量），改纯流式布局 + CSS content-visibility；
 *    吸底改由 scroll-controller 掌管——只有 following 时内容变化才吸底，上滚阅读绝不拽回。
 * ② 前插历史用 preparePrepend/applyPrepend 按 scrollHeight 差值锚定，视口不跳。
 * ③ 会话内搜索不再包/拆 <mark> 之外没有其他 DOM 写——高亮仍由布局效果统一施加，
 *    但跳转仅在「查询/当前命中变化」时（scrollKey 去重），用户手动滚动不拽回。
 */
export function MessageList({
  session,
  cleared,
  compactions,
  hasMoreMessages,
  loadingMore,
  onLoadMore,
  streamBlocks,
  runError,
  liveActivity,
  liveSubagents,
  running,
  visible = true,
  onRetryRun,
  retryPending,
  scrollToBottomSignal,
}: MessageListProps): ReactElement {
  const { t, locale } = useI18n();
  const trackRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const followerRef = useRef<ScrollFollower | null>(null);
  if (followerRef.current === null) followerRef.current = createScrollFollower();
  const [following, setFollowing] = useState(true);

  const messages = session.messages;

  // ===== 滚动跟随接线：attach/detach 一次，following 变化经订阅进 React 状态（仅布尔翻转，非每帧） =====
  useEffect(() => {
    const follower = followerRef.current!;
    const el = trackRef.current;
    if (!el) return undefined;
    follower.attach(el);
    const unsubscribe = follower.onFollowingChange(setFollowing);
    return () => {
      unsubscribe();
      follower.detach();
    };
  }, []);

  // 内容变化 → 通知控制器（仅 following 时吸底；effect 内直接调，不做任何 setState）
  // visible=false（标签互斥隐藏）时暂停；恢复可见时本 effect 重跑，following 则重新贴底
  useEffect(() => {
    if (!visible) return;
    followerRef.current!.notifyContentChanged();
  }, [visible, messages.length, streamBlocks]);

  // 待回答区出现新卡：把列表滚到底（问题来自最近的对话，滚到底才能看清上下文）。
  // 信号由 ChatView 递增下发，0/undefined 表示未请求，避免首帧无谓滚动。
  useEffect(() => {
    if (!scrollToBottomSignal) return;
    followerRef.current!.scrollToBottom();
  }, [scrollToBottomSignal]);

  // ===== 会话切换：restore 滚动位置或贴底；卸载/再切换前 remember =====
  useLayoutEffect(() => {
    const el = trackRef.current;
    const follower = followerRef.current!;
    if (el) {
      const target = follower.restore(session.id);
      el.scrollTop = target === "bottom" ? el.scrollHeight : target;
    }
    return () => follower.remember(session.id);
  }, [session.id]);

  // ===== 分页：顶部哨兵 + 前插锚定 =====
  const firstMessageId = messages[0]?.id;
  const prevFirstMessageIdRef = useRef(firstMessageId);
  const prependPendingRef = useRef(false);

  const handleLoadMore = useCallback((): void => {
    if (loadingMore || !hasMoreMessages) return;
    followerRef.current!.preparePrepend();
    prependPendingRef.current = true;
    onLoadMore();
  }, [loadingMore, hasMoreMessages, onLoadMore]);

  // 前插完成后（首项 id 变化）按高度差补偿滚动，视口不跳
  useLayoutEffect(() => {
    if (prevFirstMessageIdRef.current === firstMessageId) return;
    prevFirstMessageIdRef.current = firstMessageId;
    if (prependPendingRef.current) {
      prependPendingRef.current = false;
      followerRef.current!.applyPrepend();
    }
  }, [firstMessageId]);

  // 加载结束但未发生前插（失败/空页）：收尾恢复 overflow-anchor（scrollTop 数值上不变）
  useLayoutEffect(() => {
    if (loadingMore || !prependPendingRef.current) return;
    prependPendingRef.current = false;
    followerRef.current!.applyPrepend();
  }, [loadingMore]);

  // 哨兵入视即加载更早消息（无 IntersectionObserver 的环境由下方按钮兜底）
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === "undefined") return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) handleLoadMore();
      },
      { root: trackRef.current, rootMargin: "400px 0px 0px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [handleLoadMore]);

  // ===== 分组与配对表 =====
  const turns = useMemo(() => turnOf(messages), [messages]);
  // 全会话工具结果索引：跨消息把 tool_result 并入调用行（结果在独立 tool 消息里）。
  // 记住上一次索引对象，结构未变时返回同一引用（值比较），避免每次 messages 引用变化
  // 都让 MemoMessageCard 的 previous.toolIndex === next.toolIndex 比较失败而全列表重渲。
  const toolIndexRef = useRef<ReturnType<typeof buildToolResultIndex> | undefined>(undefined);
  const toolIndex = useMemo(() => {
    const next = buildToolResultIndex(messages);
    const previous = toolIndexRef.current;
    if (previous && sameToolIndex(previous, next)) return previous;
    toolIndexRef.current = next;
    return next;
  }, [messages]);
  // 实时子代理按 toolCallId 建一次索引：渲染每条消息时 O(1) 查表，避免 O(消息数 × 运行数)
  const liveSubagentsByCall = useMemo(() => {
    const index = new Map<string, LiveSubagentRun[]>();
    for (const run of Object.values(liveSubagents)) {
      const list = index.get(run.toolCallId);
      if (list) list.push(run);
      else index.set(run.toolCallId, [run]);
    }
    return index;
  }, [liveSubagents]);
  // clear 分隔线定位：
  // - 优先按 uptoMessageId 锚定（/clear 时刻最后一条活动路径消息）：在窗口内 findIndex+1 即
  //   分隔线位置（其后的消息属于「清空之后」），与分页偏移无关、不受分支/retry 离路径消息
  //   穿插影响；边界消息在未加载的早期历史里（-1）时不渲染，加载更早消息后自然就位。
  // - 旧 ledger（无 uptoMessageId）回退绝对下标换算：uptoIndex 是全量历史绝对下标，
  //   session.messages 是分页尾部窗口，需减去页偏移换算成窗口内下标。
  const pageOffset = Math.max(0, (session.messageCount ?? messages.length) - messages.length);
  const clearedLocal = cleared
    ? cleared.uptoMessageId
      ? (() => {
          const index = messages.findIndex((message) => message.id === cleared.uptoMessageId!);
          return index < 0 ? -1 : index + 1;
        })()
      : cleared.uptoIndex - pageOffset
    : undefined;
  const items = useMemo(
    () => {
      const base = buildRenderItems(messages, { foldProcess: !running, toolIndex, ...(clearedLocal !== undefined ? { clearedLocal } : {}) });
      if (!compactions || compactions.length === 0) return insertProducedFiles(base, messages);
      // 检查点定位与 clear 分隔线同口径：
      // - 优先按 uptoMessageId 锚定（分页窗口/分支/inj: 注入消息都不会让位置漂移）；
      //   锚点不在窗口内时按服务端 compactionIndexIn 语义放在顶部（不裁剪任何已加载消息）。
      // - 旧账本无 id 时回退绝对值下标减页偏移，运行中占位（uptoIndex<0）落尾部。
      const marks = compactions.map((marker) => {
        let position: number;
        if (marker.uptoIndex < 0) {
          position = messages.length;
        } else if (marker.uptoMessageId) {
          const index = messages.findIndex((message) => message.id === marker.uptoMessageId);
          position = index < 0 ? 0 : index + 1;
        } else {
          position = Math.min(Math.max(marker.uptoIndex - pageOffset, 0), messages.length);
        }
        return { position, marker };
      });
      return insertProducedFiles(insertCompactionMarkers(base, marks, messages.length), messages);
    },
    [messages, running, clearedLocal, compactions, pageOffset, toolIndex],
  );

  // ===== 会话内搜索（Ctrl+F）：状态留在本层 =====
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeMatch, setActiveMatch] = useState(0);
  const [focusSignal, setFocusSignal] = useState(0);

  // 命令动作经 window 事件打开（命令体系不感知 React 状态；已打开时递增 focusSignal 重新聚焦）
  useEffect(() => {
    const open = (): void => {
      setSearchOpen(true);
      setFocusSignal((value) => value + 1);
    };
    window.addEventListener(CONVERSATION_SEARCH_EVENT, open);
    return () => window.removeEventListener(CONVERSATION_SEARCH_EVENT, open);
  }, []);

  // 切换会话时重置搜索
  useEffect(() => {
    setSearchOpen(false);
    setQuery("");
    setActiveMatch(0);
  }, [session.id]);

  const deferredQuery = useDeferredValue(query);
  const matches = useMemo(() => findMatches(messages, deferredQuery), [messages, deferredQuery]);
  const currentMatch = matches.length === 0 ? 0 : Math.min(activeMatch, matches.length - 1);

  // 高亮：不动 React 渲染，layout effect 内对 article 文本节点包/拆 <mark>（content-visibility 下 DOM 常驻可达）。
  // MutationObserver 兜底 Markdown 懒加载换壳；自身包/拆 mark 的变动被过滤，不会自激。
  // scrollIntoView 仅在「查询或当前命中变化」时执行（scrollKeyRef 去重），用户手动滚动不被拽回。
  const scrollKeyRef = useRef("");
  useLayoutEffect(() => {
    const root = trackRef.current;
    if (!root) return undefined;
    const applyHighlights = (): void => {
      unwrapSearchMarks(root);
      for (const element of Array.from(root.querySelectorAll(".conv-search-active"))) element.classList.remove("conv-search-active");
      if (!searchOpen || !query || matches.length === 0) return;
      const articleByMessageId = new Map<string, Element>();
      for (const element of Array.from(root.querySelectorAll("article[data-message-id]"))) {
        const id = element.getAttribute("data-message-id");
        if (id) articleByMessageId.set(id, element);
      }
      const active = matches[currentMatch];
      const activeByMessage = new Map<string, number>();
      for (const match of matches) if (!activeByMessage.has(match.messageId)) activeByMessage.set(match.messageId, -1);
      if (active) activeByMessage.set(active.messageId, active.occurrence);
      for (const [messageId, activeOccurrence] of activeByMessage) {
        const article = articleByMessageId.get(messageId);
        if (!article) continue;
        highlightArticle(article, deferredQuery, activeOccurrence);
        if (activeOccurrence >= 0) article.classList.add("conv-search-active");
      }
    };
    applyHighlights();
    if (!searchOpen || !query || matches.length === 0) return undefined;
    const active = matches[currentMatch];
    if (active) {
      const scrollKey = `${deferredQuery}#${currentMatch}`;
      if (scrollKeyRef.current !== scrollKey) {
        scrollKeyRef.current = scrollKey;
        const target = root.querySelector(`article[data-message-id="${active.messageId}"]`);
        // jsdom 无 scrollIntoView，测试环境跳过
        if (target && typeof target.scrollIntoView === "function") target.scrollIntoView({ block: "center" });
      }
    }
    const observer = new MutationObserver((records) => {
      const foreign = records.some((record) =>
        Array.from(record.addedNodes).some((node) => node instanceof HTMLElement && !node.matches("mark.conv-search-hit")));
      if (foreign) applyHighlights();
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [searchOpen, query, deferredQuery, matches, currentMatch]);

  // ===== 渲染 =====
  // clear 分隔线与压缩检查点行同视觉族：图标 + 文案，清空时间经 title 悬浮可见
  const divider = (
    <div
      className="context-cleared-divider"
      role="separator"
      {...(cleared ? { title: formatDateTime(cleared.at, locale) } : {})}
    >
      <Icon name="compress" size={11} />
      {t("上下文已清空（历史保留）", "Context cleared (history retained)")}
    </div>
  );

  const renderMessage = (index: number, showDivider: boolean): ReactNode => {
    const message = messages[index]!;
    // 全部结果已配对到调用行的 tool 消息：不渲染卡片（只保留可能落在该位置的 clear 分隔线）
    if (isFullyPairedToolMessage(message, toolIndex)) {
      return <Fragment key={message.id}>{showDivider && clearedLocal === index ? divider : null}</Fragment>;
    }
    const liveRuns = liveRunsForMessage(message, liveSubagentsByCall);
    // shell 快捷命令的结果卡（user `!cmd` + tool_result 配对）附「发给 agent」按钮：命令文本取自前一条 user 消息
    const shellCmd = message.role === "tool" ? shellCommandOf(messages[index - 1]) : undefined;
    return (
      <Fragment key={message.id}>
        {showDivider && clearedLocal === index && divider}
        <MemoMessageCard
          message={message}
          turn={turns[index] ?? 0}
          toolIndex={toolIndex}
          {...(liveRuns ? { liveSubagents: liveRuns } : {})}
          {...(shellCmd !== undefined ? { shellCmd } : {})}
        />
      </Fragment>
    );
  };

  return (
    <div className={`chat-track-wrap${!following ? " has-scroll-bottom" : ""}${searchOpen ? " has-conversation-search" : ""}`}>
      <div className="chat-track" ref={trackRef}>
        {hasMoreMessages && <div className="chat-top-sentinel" ref={sentinelRef} aria-hidden />}
        {loadingMore && <div className="chat-loading-row">{t("加载中…", "Loading…")}</div>}
        {hasMoreMessages && !loadingMore && typeof IntersectionObserver === "undefined" && (
          <div className="load-more-bar">
            <button className="load-more-btn" onClick={handleLoadMore}>
              {t("加载更早的消息", "Load earlier messages")}
            </button>
          </div>
        )}
        {messages.length === 0 && streamBlocks.length === 0 && (
          <p className="muted-empty track-empty">{t("还没有消息。在下方描述要完成的任务，开始第一项作业。", "No messages yet. Describe a task below to start your first job.")}</p>
        )}
        {items.map((item) => {
          if (item.kind === "message") return renderMessage(item.index, item.showDivider);
          if (item.kind === "compaction") return <CompactionRow key={item.marker.id} marker={item.marker} />;
          if (item.kind === "files") return <ProducedFilesRow key={`files-${item.turn}`} files={item.files} />;
          // 连续过程消息段 → 单个默认折叠组；clear 分隔线落在段首时外置到折叠组之前，避免折进折叠区不可见
          const startId = messages[item.start]!.id;
          const children: ReactNode[] = [];
          for (let index = item.start; index < item.end; index += 1) {
            children.push(renderMessage(index, clearedLocal !== index));
          }
          return (
            <Fragment key={`fold-${startId}`}>
              {clearedLocal === item.start && divider}
              <ProcessFold toolCalls={item.toolCalls} results={item.results} failed={item.failed}>
                {children}
              </ProcessFold>
            </Fragment>
          );
        })}
        {clearedLocal === messages.length && messages.length > 0 && divider}
        {runError && (
          <RunErrorCard
            error={runError}
            {...(onRetryRun ? { onRetryRun } : {})}
            {...(retryPending !== undefined ? { retryPending } : {})}
          />
        )}
        {streamBlocks.length > 0 && <LiveStream blocks={streamBlocks} turn={turns.at(-1) ?? 0} />}
        {liveActivity && <LiveActivityBar activity={liveActivity} />}
      </div>
      {searchOpen && (
        <ConversationSearchBar
          query={query}
          onQueryChange={(value) => {
            setQuery(value);
            setActiveMatch(0);
          }}
          current={currentMatch}
          total={matches.length}
          onNext={() => {
            if (matches.length > 0) setActiveMatch((currentMatch + 1) % matches.length);
          }}
          onPrev={() => {
            if (matches.length > 0) setActiveMatch((currentMatch - 1 + matches.length) % matches.length);
          }}
          onClose={() => {
            scrollKeyRef.current = "";
            setSearchOpen(false);
          }}
          focusSignal={focusSignal}
          {...(hasMoreMessages ? { loadedOnly: true } : {})}
        />
      )}
      {!following && (
        <button
          className="scroll-bottom"
          aria-label={t("回到底部", "Jump to bottom")}
          onClick={() => followerRef.current!.scrollToBottom(true)}
        >
          <Icon name="arrow-down" size={13} /> <span className="scroll-bottom-label">{t("回到底部", "Jump to bottom")}</span>
        </button>
      )}
    </div>
  );
}
