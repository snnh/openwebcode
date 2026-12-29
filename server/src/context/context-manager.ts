/**
 * 上下文核心：账本持久化、视图构建与增量缓存、预算与压缩记录。
 * 类型定义在 ./context-types.ts，纯函数/常量在 ./context-ledger-ops.ts（本文件重导出对外 API）。
 * 驱逐与条目管理（context-saver 扩展能力）在 ../extensions/context-saver/，经 transactLedger 事务入口操作账本。
 */
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { writeUtf8Atomically } from "../atomic-file.js";
import { isMissing, readTextFileInsideRoot } from "../fs-utils.js";
import { isCacheEntryIdle } from "../cache-policy.js";
import type { ChatMessage } from "../sessions/types.js";
import { type Currency } from "./model-profile.js";
import type {
  BudgetUpdate,
  ContextLedger,
  ContextSelection,
  ContextSegmentBreakdown,
  ContextBuildStats,
  ContextView,
  BuildViewOptions,
  ViewFragment,
  ViewBuildCache,
  LedgerCacheEntry,
  TurnLedger,
  RecordedCost,
} from "./context-types.js";
import {
  computeStructuralKey,
  entrySignature,
  buildFragment,
  applyProcessEviction,
  normalizeLedger,
  aggregateEvicted,
  applyUsage,
  clearIndexIn,
  compactionIndexIn,
  renderCompaction,
  enforceImageBudget,
  estimateFragmentTokens,
  measureFragment,
  emptySegments,
  addSegments,
} from "./context-ledger-ops.js";
import { cacheLimits } from "../cache-limits.js";


/**
 * 文件字节 → 堆字节换算系数（与 session-store 的 HEAP_BYTES_PER_FILE_BYTE 同口径，实测 3.11×）。
 * 视图/账本缓存的字节上限统一在 cache-limits.ts 中定义（contextViewBytes / contextLedgerBytes）。
 */
const LEDGER_HEAP_BYTES_PER_FILE_BYTE = 3;

/**
 * 视图缓存条目 weight（堆字节估算）：token ≈ 4 字符原文 × 2 字节 = 8 字节/token，
 * 加每个 sourceId 的固定结构开销 512 字节（数组槽 + 消息 id 字符串对象 + 片段索引）。
 * 口径只需在多个会话之间可比，不追求精确；totalTokens 构建时已有，零额外遍历。
 */
function estimateViewCacheWeight(totalTokens: number, sourceIdCount: number): number {
  return totalTokens * 8 + sourceIdCount * 512;
}

/**
 * 账本缓存条目 weight（堆字节估算）：size 是已有的文件指纹字段，JSON.parse 后常驻 ≈ 文件 3×
 * （同 session-store 口径），加每条 LedgerEntry 的 256 字节结构开销（对象头 + 若干短字符串）。
 * 不做精确遍历——weight 只用于相对比较与上限兜底。
 */
function estimateLedgerCacheWeight(entry: LedgerCacheEntry): number {
  // size < 0 表示「文件不存在」的负缓存条目（见 loadLedger），不产生堆字节
  return Math.max(0, entry.size) * LEDGER_HEAP_BYTES_PER_FILE_BYTE + entry.ledger.entries.length * 256;
}

export class ContextManager {
  private static readonly operations = new Map<string, Promise<void>>();
  private static readonly viewCaches = new Map<string, ViewBuildCache>();
  private static readonly ledgerCaches = new Map<string, LedgerCacheEntry>();
  /** 两个静态缓存的累计权重：与逐出/丢弃严格同步维护（同 session-store 纪律）。 */
  private static viewCacheBytes = 0;
  private static ledgerCacheBytes = 0;

  constructor(private readonly sessionRoot: string) {}

  /** 读取账本。命中缓存时返回规范副本本身——调用方必须只读；突变请走各变更方法。 */
  async load(): Promise<ContextLedger> {
    return (await this.loadLedger()).ledger;
  }

  /**
   * 只读**快照**：账本的深克隆（结构化克隆），供跨进程/扩展分发使用。
   *
   * 与 {@link load} 的区别：`load()` 命中缓存时返回规范副本**本身**（调用方须只读、不得序列化后原地改），
   * 而本方法保证调用方拿到的是独立副本，可安全地经 IPC 送出或就地改写（如 `sessions.getLedger`）。
   */
  async getLedger(): Promise<ContextLedger> {
    return structuredClone((await this.loadLedger()).ledger);
  }

  /**
   * 读取 ledger + 预算好的 buildView 缓存键。磁盘事实只在指纹（size/mtime/ctime）
   * 变化时重读；命中返回缓存持有的规范副本本身（只读约定，不再逐次克隆），
   * save 仍是唯一提交点。
   */
  private async loadLedger(): Promise<{ ledger: ContextLedger; ledgerKey: string }> {
    const target = path.join(this.sessionRoot, "ledger.json");
    const cached = ContextManager.ledgerCaches.get(this.sessionRoot);
    if (cached) {
      const info = await stat(target).catch((error: unknown) => {
        if (isMissing(error)) return undefined;
        throw error;
      });
      const hit = cached.size < 0
        ? info === undefined
        : info !== undefined && info.size === cached.size && info.mtimeMs === cached.mtimeMs && info.ctimeMs === cached.ctimeMs;
      if (hit) {
        ContextManager.touchLedgerCache(this.sessionRoot, cached);
        return { ledger: cached.ledger, ledgerKey: cached.ledgerKey };
      }
    }
    let value: Partial<ContextLedger> = {};
    let fingerprint = { size: -1, mtimeMs: -1, ctimeMs: -1 };
    try {
      value = JSON.parse(await readFile(target, "utf8")) as Partial<ContextLedger>;
      const info = await stat(target);
      fingerprint = { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    const ledger = normalizeLedger(value);
    const entry: LedgerCacheEntry = { ledger, ...fingerprint, ledgerKey: computeStructuralKey(ledger), lastAccess: Date.now() };
    ContextManager.touchLedgerCache(this.sessionRoot, entry);
    return { ledger, ledgerKey: entry.ledgerKey };
  }

  /** 突变路径专用：规范副本的深克隆，改完经 save 提交（自载自存的既有纪律）。 */
  private async loadMutable(): Promise<ContextLedger> {
    return structuredClone((await this.loadLedger()).ledger);
  }

  async save(ledger: ContextLedger): Promise<void> {
    await mkdir(this.sessionRoot, { recursive: true });
    const target = path.join(this.sessionRoot, "ledger.json");
    // 紧凑序列化：ledger.json 只被机器读取（面板经 REST 拿结构化数据）；
    // 读取侧 JSON.parse 天然兼容存量美化格式。
    await writeUtf8Atomically(target, `${JSON.stringify(ledger)}\n`);
    // 落盘即提交点：重 stat 更新缓存主本。调用方让渡 ledger 所有权——主本直接持有
    // 该对象（省一次全量克隆），落盘后再原地改它会污染缓存（全部调用方均 save 后即只读）。
    const info = await stat(target);
    ContextManager.touchLedgerCache(this.sessionRoot, {
      ledger,
      size: info.size,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      ledgerKey: computeStructuralKey(ledger),
      lastAccess: Date.now(),
    });
  }

  /** LRU 接触（账本缓存）：刷新活跃时间 → 移到最新位 → 先按条数、再按累计堆字节逐出最旧。
   *  权重由已有字段派生（size/entries.length），不在条目上冗余存一份。 */
  private static touchLedgerCache(sessionRoot: string, entry: LedgerCacheEntry): void {
    entry.lastAccess = Date.now();
    // drop 内部同步扣减权重记账（先删后插，避免同一 key 的旧条目权重被漏扣）
    ContextManager.dropLedgerCache(sessionRoot);
    ContextManager.ledgerCaches.set(sessionRoot, entry);
    ContextManager.ledgerCacheBytes += estimateLedgerCacheWeight(entry);
    ContextManager.evictLedgerOverflow();
  }

  /** LRU 接触（视图缓存）：纪律同 touchLedgerCache（字节上限兜住主克隆累积）。 */
  private static touchViewCache(sessionRoot: string, cache: ViewBuildCache): void {
    cache.lastAccess = Date.now();
    ContextManager.dropViewCache(sessionRoot);
    ContextManager.viewCaches.set(sessionRoot, cache);
    ContextManager.viewCacheBytes += cache.weight;
    ContextManager.evictViewOverflow();
  }

  /** 条数/字节双重上限逐出最旧；字节上限下至少保留最新一条（正在用的会话优先，
   *  否则单个超限视图会被反复逐出→全量重建）。 */
  private static evictLedgerOverflow(): void {
    while (ContextManager.ledgerCaches.size > cacheLimits().contextLedgers
      || (ContextManager.ledgerCacheBytes > cacheLimits().contextLedgerBytes && ContextManager.ledgerCaches.size > 1)) {
      ContextManager.dropLedgerCache(ContextManager.ledgerCaches.keys().next().value!);
    }
  }

  private static evictViewOverflow(): void {
    while (ContextManager.viewCaches.size > cacheLimits().contextViews
      || (ContextManager.viewCacheBytes > cacheLimits().contextViewBytes && ContextManager.viewCaches.size > 1)) {
      ContextManager.dropViewCache(ContextManager.viewCaches.keys().next().value!);
    }
  }

  /** 丢弃单个账本缓存条目；权重记账必须与 Map 同步，故统一走这里。 */
  private static dropLedgerCache(sessionRoot: string): void {
    const entry = ContextManager.ledgerCaches.get(sessionRoot);
    if (!entry) return;
    ContextManager.ledgerCacheBytes -= estimateLedgerCacheWeight(entry);
    ContextManager.ledgerCaches.delete(sessionRoot);
  }

  private static dropViewCache(sessionRoot: string): void {
    const cache = ContextManager.viewCaches.get(sessionRoot);
    if (!cache) return;
    ContextManager.viewCacheBytes -= cache.weight;
    ContextManager.viewCaches.delete(sessionRoot);
  }

  /** 按当前模式上限立即裁剪视图/账本缓存（模式切换/压缩时调用）；返回逐出条数。 */
  static trimCaches(): number {
    const before = ContextManager.viewCaches.size + ContextManager.ledgerCaches.size;
    ContextManager.evictViewOverflow();
    ContextManager.evictLedgerOverflow();
    return before - (ContextManager.viewCaches.size + ContextManager.ledgerCaches.size);
  }

  /** 释放全部视图/账本缓存（二级内存压缩/诊断用）；下一次 buildView 自动重建。 */
  static clearCaches(): number {
    const before = ContextManager.viewCaches.size + ContextManager.ledgerCaches.size;
    ContextManager.viewCaches.clear();
    ContextManager.ledgerCaches.clear();
    ContextManager.viewCacheBytes = 0;
    ContextManager.ledgerCacheBytes = 0;
    return before;
  }

  /** 内存归因：视图/账本缓存的条数与估算堆字节（只读统计）。 */
  static cacheStats(): { viewEntries: number; viewBytes: number; ledgerEntries: number; ledgerBytes: number } {
    return {
      viewEntries: ContextManager.viewCaches.size,
      viewBytes: ContextManager.viewCacheBytes,
      ledgerEntries: ContextManager.ledgerCaches.size,
      ledgerBytes: ContextManager.ledgerCacheBytes,
    };
  }

  /** 空闲清扫：按 cache-policy 的统一 TTL 释放长时间未访问的视图/账本缓存，返回逐出条数。 */
  static sweepIdleCaches(now: number = Date.now()): number {
    let evicted = 0;
    for (const [sessionRoot, cache] of ContextManager.viewCaches) {
      if (!isCacheEntryIdle(cache.lastAccess, now)) continue;
      ContextManager.dropViewCache(sessionRoot);
      evicted += 1;
    }
    for (const [sessionRoot, entry] of ContextManager.ledgerCaches) {
      if (!isCacheEntryIdle(entry.lastAccess, now)) continue;
      ContextManager.dropLedgerCache(sessionRoot);
      evicted += 1;
    }
    return evicted;
  }

  /** 会话删除/归档时释放该 sessionRoot 的视图与账本缓存（operations 串行链已自清，不用管）。 */
  static discardSession(sessionRoot: string): void {
    ContextManager.dropViewCache(sessionRoot);
    ContextManager.dropLedgerCache(sessionRoot);
  }

  async buildView(messages: ChatMessage[], options?: BuildViewOptions, turn?: TurnLedger): Promise<ContextView> {
    const startedAt = performance.now();
    let ledger: ContextLedger;
    let ledgerKey: string;
    if (turn) {
      // 轮级句柄：复用 beginTurn 的工作副本，不再逐方法重读；轮内 key 相关字段不变。
      ledger = turn.working;
      ledgerKey = turn.ledgerKey ??= computeStructuralKey(ledger);
    } else {
      ({ ledger, ledgerKey } = await this.loadLedger());
    }
    const selection: ContextSelection = { pins: options?.selection?.pins ?? [], excludes: options?.selection?.excludes ?? [] };
    const pinnedIds = new Set(selection.pins);
    const compacted = ledger.compacted;
    // 活动段模式：段首即边界消息（加载层 getActive 已按边界裁剪），uptoIndex ≡ 1 裁掉段首；
    // 段外更旧的边界记录不参与定位（其 uptoIndex 在段空间无意义，id 也必然不命中）。
    // 防御：段首 id 与声明边界不符（回退整表后忘摘标记等误用）时忽略段模式，按整表语义计算。
    const segment = options?.segmentBoundary && messages[0]?.id === options.segmentBoundary.uptoMessageId
      ? options.segmentBoundary
      : undefined;
    // 压缩边界优先按消息 id 锚定（同清空边界的双空间定位）；边界消息离活动路径
    // （用户在边界之下分叉）时不裁剪任何消息——按 uptoIndex 下标会把新分支内容错误地藏起来；
    // 旧记录无 uptoMessageId 时回退 uptoIndex 下标语义（compactionIndexIn 内部处理）。
    const compactedIndex = segment
      ? (segment.kind === "compacted" ? 1 : 0)
      : compacted ? compactionIndexIn(messages, compacted) : 0;
    // 清空边界优先按消息 id 锚定：buildView 的输入数组既可能是活动路径（agent 主循环）
    // 也可能是全量 JSONL（REST context 视图），id 定位自动适配两个空间；边界消息不在
    // 数组中（罕见：消息被外部截断）或旧 ledger 无 id 时回退 uptoIndex 下标语义。
    const clearedIndex = segment
      ? (segment.kind === "cleared" ? 1 : 0)
      : ledger.cleared ? clearIndexIn(messages, ledger.cleared) : 0;
    // 压缩和清空都裁剪消息前缀；较新的边界获胜。clear 覆盖压缩时不得重新注入旧摘要。
    const uptoIndex = segment ? 1 : Math.max(compactedIndex, clearedIndex);

    // 增量复用（§4.4）：结构键覆盖压缩/清空/驱逐模式，选择键覆盖 pin/排除配置，
    // 前缀校验挡会话恢复截断；驱逐条目走片段级失效（entrySignatures 逐片段比对），
    // 滚动驱逐每轮新增条目不再触发整表全量重建。缓存只复用计算，产出与全量重建一致。
    // ledgerKey（结构键）随 ledger 内存缓存预算，仅落盘变更时重算（见 loadLedger/save）。
    const selectionKey = JSON.stringify(selection);

    const cached = ContextManager.viewCaches.get(this.sessionRoot);
    let incremental = false;
    let header: ViewFragment | undefined;
    let fragments: ViewFragment[] | undefined;
    let sourceIds: string[] | undefined;
    let entrySignatures: string[] | undefined;
    let total = 0;
    let pinnedTokens = 0;
    let segments: ContextSegmentBreakdown | undefined;
    let master: ChatMessage[] | undefined;
    // 增量缓存必须同时满足：结构键/选择键一致、前缀未变，且缓存对应的裁剪起点仍等于
    // 本次 uptoIndex（sourceIds.length - fragments.length = 上次的 uptoIndex）。否则
    // 裁剪起点漂移后 cached.fragments.length 仍按旧窗口计数，messages[uptoIndex + i]
    // 会越界成 undefined（如分支切换后 /clear 边界失配）。
    const cachedUptoIndex = cached ? cached.sourceIds.length - cached.fragments.length : -1;
    if (!options?.forceFullRebuild && cached
        && cached.ledgerKey === ledgerKey && cached.selectionKey === selectionKey
        && cachedUptoIndex === uptoIndex
        && cached.sourceIds.length <= messages.length
        && cached.sourceIds.every((id, index) => messages[index]!.id === id)) {
      // 追加消息含图片时，图像预算的占位替换会回溯到前缀，必须全量重建。
      const appended = messages.slice(cached.sourceIds.length);
      if (!appended.some((message) => message.content.some((block) => block.type === "image"))) {
        ContextManager.touchViewCache(this.sessionRoot, cached);
        header = cached.header;
        const byMessage = new Map(ledger.entries.map((entry) => [entry.messageId, entry]));
        // 片段级失效：与缓存逐片段比对驱逐条目签名，只重建签名变化的片段
        // （从原始消息重建——缓存片段的 message 已是替换后形态，不能二次变换）。
        const signatures: string[] = [];
        let fragmentsChanged = false;
        for (let i = 0; i < cached.fragments.length; i += 1) {
          const signature = entrySignature(byMessage.get(messages[uptoIndex + i]!.id));
          signatures.push(signature);
          if (signature !== cached.entrySignatures[i]) fragmentsChanged = true;
        }
        if (!fragmentsChanged && appended.length === 0) {
          // 纯缓存命中：共享缓存数组，只读复用不展开，避免每轮纯命中 O(n) 三次展开。
          // segments 除外——调用方会原地累加 stats.segments（agent-runner 的 repo map 段），必须拷贝隔离缓存主本。
          fragments = cached.fragments;
          sourceIds = cached.sourceIds;
          entrySignatures = cached.entrySignatures;
          total = cached.totalTokens;
          pinnedTokens = cached.pinnedTokens;
          segments = { ...cached.segments };
          master = cached.view;
        } else {
          fragments = [...cached.fragments];
          sourceIds = [...cached.sourceIds];
          master = [...cached.view];
          const headerOffset = header ? 1 : 0;
          for (let i = 0; i < signatures.length; i += 1) {
            if (signatures[i] === cached.entrySignatures[i]) continue;
            const fragment = buildFragment(messages[uptoIndex + i]!, byMessage, pinnedIds);
            const measured = measureFragment(fragment.message);
            fragment.tokens = measured.tokens;
            fragment.segments = measured.segments;
            fragments[i] = fragment;
            master[headerOffset + i] = fragment.message;
          }
          for (const message of appended) {
            const fragment = buildFragment(message, byMessage, pinnedIds);
            // 追加消息不含图片（否则已回退全量），可立即完成该片段的 token 估算。
            const measured = measureFragment(fragment.message);
            fragment.tokens = measured.tokens;
            fragment.segments = measured.segments;
            fragments.push(fragment);
            sourceIds.push(message.id);
            signatures.push(entrySignature(byMessage.get(message.id)));
            // buildFragment 产出已是私有深克隆，直接入主克隆数组，不再二次克隆。
            master.push(fragment.message);
          }
          // 有片段被重建：token/段归因统一一趟 O(n) 纯加和重算（无序列化/估算开销）。
          total = header ? header.tokens : 0;
          pinnedTokens = 0;
          segments = emptySegments();
          if (header) addSegments(segments, header.segments);
          for (const fragment of fragments) {
            total += fragment.tokens;
            addSegments(segments, fragment.segments);
            if (fragment.pinned) pinnedTokens += fragment.tokens;
          }
          entrySignatures = signatures;
        }
        incremental = true;
      }
    }
    if (!fragments) {
      const byMessage = new Map(ledger.entries.map((entry) => [entry.messageId, entry]));
      fragments = messages.slice(uptoIndex).map((message) => buildFragment(message, byMessage, pinnedIds));
      // compactedIndex=0（分叉后边界消息离路径，见 compactionIndexIn）时不注入摘要头：
      // 摘要描述的消息此刻全部可见，再注入只会误导模型
      if (compacted && compactedIndex > 0 && (!ledger.cleared || compactedIndex > clearedIndex)) {
        header = {
          message: {
            id: `compaction:${compacted.createdAt}`,
            role: "user",
            createdAt: compacted.createdAt,
            content: [{ type: "text", text: `[Earlier context compacted (${compacted.mode})]\n${renderCompaction(compacted)}` }],
          },
          segments: emptySegments(),
          pinned: false,
          tokens: 0,
        };
      }
      // 图像独立预算作用于整个视图（从尾部计数），只在全量构建时应用。
      enforceImageBudget(fragments.map((fragment) => fragment.message));
      const rebuilt = header ? [header, ...fragments] : fragments;
      // token 估算与统计累加同一趟完成；片段消息已是 buildFragment 的私有克隆，
      // 图像预算也已应用，直接作为主克隆，省掉过去整视图的一次额外逐块克隆。
      segments = emptySegments();
      for (const fragment of rebuilt) {
        const measured = measureFragment(fragment.message);
        fragment.tokens = measured.tokens;
        // 压缩摘要头（compaction: 前缀的合成 user 消息）整体归入 other，不计为用户输入
        fragment.segments = fragment.message.id.startsWith("compaction:")
          ? { ...emptySegments(), other: measured.tokens }
          : measured.segments;
        total += fragment.tokens;
        addSegments(segments, fragment.segments);
        if (fragment.pinned) pinnedTokens += fragment.tokens;
      }
      master = rebuilt.map((fragment) => fragment.message);
      sourceIds = messages.map((message) => message.id);
      entrySignatures = fragments.map((fragment) => entrySignature(byMessage.get(fragment.message.id)));
    }
    const evicted = aggregateEvicted(ledger.entries);
    const stats: ContextBuildStats = {
      totalTokens: Math.max(1, total),
      segments: segments!,
      pinnedTokens,
      buildMs: performance.now() - startedAt,
      incremental,
      ...(evicted ? { evicted } : {}),
    };
    ContextManager.touchViewCache(this.sessionRoot, {
      sourceIds: sourceIds!, ledgerKey, selectionKey, header, fragments,
      entrySignatures: entrySignatures!,
      totalTokens: total, segments: { ...segments! }, pinnedTokens, view: master!,
      // weight/lastAccess 在写入处给出（口径见 estimateViewCacheWeight）；touch 会刷新 lastAccess
      lastAccess: Date.now(),
      weight: estimateViewCacheWeight(total, sourceIds!.length),
    });
    // 返回按消息/内容数组浅拷：调用方（扩展 transform 等）可替换消息或内容数组而不污染
    // 缓存主本；内容块按不可变数据共享（现有调用方均为整体替换或 IPC 序列化，无原地改写）。
    const view = master!.map((message) => ({ ...message, content: [...message.content] }));
    if (ledger.policy.evictionMode !== "process") return { messages: view, ledger, stats };
    // 超级节省：结构后处理（整轮过程出视图）在缓存主本之外应用，产出确定；结构变化后
    // 按最终视图重算 token 归因，保证 85% 水位依据的是真实注入量。
    const processed = applyProcessEviction(view, ledger, pinnedIds);
    if (processed === view) return { messages: view, ledger, stats };
    const processedSegments: ContextSegmentBreakdown = emptySegments();
    let processedTotal = 0;
    let processedPinned = 0;
    for (const message of processed) {
      const measured = measureFragment(message);
      processedTotal += measured.tokens;
      addSegments(processedSegments, message.id.startsWith("compaction:") ? { ...emptySegments(), other: measured.tokens } : measured.segments);
      if (pinnedIds.has(message.id)) processedPinned += measured.tokens;
    }
    return {
      messages: processed,
      ledger,
      stats: { ...stats, totalTokens: Math.max(1, processedTotal), segments: processedSegments, pinnedTokens: processedPinned },
    };
  }

  async budgetStatus(turn?: TurnLedger): Promise<{
    token: { limit?: number; used: number; paused: boolean };
    cost: { limit?: { currency: Currency; microUnits: string }; usedMicroUnits: string; paused: boolean; reason?: "cost_exhausted" | "cost_unavailable" };
    paused: boolean;
  }> {
    const ledger = turn ? turn.working : await this.load();
    const tokenUsed = ledger.usage.inputTokens + ledger.usage.outputTokens;
    const tokenLimit = ledger.policy.maxSessionTokens;
    const tokenPaused = tokenLimit !== undefined && tokenUsed >= tokenLimit;
    const costLimit = ledger.policy.maxSessionCost;
    const usedMicroUnits = costLimit?.currency === "CNY" ? ledger.cost.cnyMicroUnits : ledger.cost.usdMicroUnits;
    const unavailableTokens = costLimit?.currency === "CNY" ? ledger.cost.unavailableCnyTokens : ledger.cost.unavailableUsdTokens;
    const costUnavailable = costLimit !== undefined &&
      (ledger.cost.unpricedTokens > 0 || unavailableTokens > 0);
    const costPaused = costLimit !== undefined && (costUnavailable || BigInt(usedMicroUnits) >= BigInt(costLimit.microUnits));
    return {
      token: { ...(tokenLimit === undefined ? {} : { limit: tokenLimit }), used: tokenUsed, paused: tokenPaused },
      cost: {
        ...(costLimit === undefined ? {} : { limit: { ...costLimit } }),
        usedMicroUnits,
        paused: costPaused,
        ...(costPaused ? { reason: costUnavailable ? "cost_unavailable" as const : "cost_exhausted" as const } : {}),
      },
      paused: tokenPaused || costPaused,
    };
  }

  async updateBudget(update: BudgetUpdate): Promise<ContextLedger> {
    return this.serial(async () => {
      const ledger = await this.loadMutable();
      if ("maxSessionTokens" in update) {
        const value = update.maxSessionTokens;
        if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
          throw new Error("maxSessionTokens must be a positive integer");
        }
        if (value === undefined) delete ledger.policy.maxSessionTokens;
        else ledger.policy.maxSessionTokens = value;
      }
      if ("maxSessionCost" in update) {
        const value = update.maxSessionCost;
        if (value !== undefined &&
            (!/^[1-9]\d*$/.test(value.microUnits) || !["USD", "CNY"].includes(value.currency))) {
          throw new Error("maxSessionCost must contain a positive integer microUnits and USD or CNY currency");
        }
        if (value === undefined) delete ledger.policy.maxSessionCost;
        else ledger.policy.maxSessionCost = { ...value };
      }
      await this.save(ledger);
      return ledger;
    });
  }

  async setBudget(
    maxSessionTokens: number | undefined,
    maxSessionCost: { currency: Currency; microUnits: string } | undefined,
  ): Promise<ContextLedger> {
    return this.updateBudget({ maxSessionTokens, maxSessionCost });
  }

  async setTokenBudget(maxSessionTokens: number | undefined): Promise<ContextLedger> {
    return this.updateBudget({ maxSessionTokens });
  }

  async recordUsage(
    usage: { inputTokens: number; outputTokens: number; cacheRead: number; cacheWrite: number },
    cost?: RecordedCost,
    turn?: TurnLedger,
  ): Promise<ContextLedger> {
    if (turn) {
      // 轮级句柄：即时应用到工作副本（事件载荷需要本轮最新成本），commitTurn 统一落盘；
      // 增量语义天然可交换，rebase 重放不丢并发的子代理/REST 记账。
      applyUsage(turn.working, usage, cost);
      turn.pending.push({ apply: (ledger) => { applyUsage(ledger, usage, cost); }, appliedToWorking: true });
      turn.mustSave = true;
      return turn.working;
    }
    return this.serial(async () => {
      const ledger = await this.loadMutable();
      applyUsage(ledger, usage, cost);
      await this.save(ledger);
      return ledger;
    });
  }

  async updateLedger(update: (ledger: ContextLedger) => void): Promise<ContextLedger> {
    return this.serial(async () => {
      const ledger = await this.loadMutable();
      update(ledger);
      await this.save(ledger);
      return ledger;
    });
  }

  /**
   * 账本序列化事务（context-saver 扩展的驱逐/条目操作入口）：回调可异步（artifact 落盘/统计），
   * 返回 false 表示无变更、跳过落盘；其余返回值（含 void）视为有变更。
   */
  async transactLedger(operation: (ledger: ContextLedger) => Promise<boolean | void>): Promise<ContextLedger> {
    return this.serial(async () => {
      const ledger = await this.loadMutable();
      const mutated = await operation(ledger);
      if (mutated !== false) await this.save(ledger);
      return ledger;
    });
  }

  async markCleared(uptoIndex: number, uptoMessageId?: string): Promise<ContextLedger> {
    if (!Number.isSafeInteger(uptoIndex) || uptoIndex < 0) throw new Error("Clear index must be a non-negative integer");
    return this.updateLedger((ledger) => {
      ledger.cleared = { uptoIndex, at: new Date().toISOString(), ...(uptoMessageId ? { uptoMessageId } : {}) };
    });
  }

  async replaceLedger(value: unknown): Promise<ContextLedger> {
    return this.serial(async () => {
      const ledger = normalizeLedger(value && typeof value === "object" ? value as Partial<ContextLedger> : {});
      await this.save(ledger);
      return ledger;
    });
  }

  async recordCacheBreakpoints(messageIds: string[], turn?: TurnLedger): Promise<ContextLedger> {
    if (turn) {
      const next = [...new Set(messageIds)].slice(-3);
      const current = turn.working.cacheBreakpoints;
      // 内容未变时既不改副本也不落盘（热路径每轮都调用，多数轮断点不变）。
      if (next.length === current.length && next.every((id, index) => id === current[index])) {
        return turn.working;
      }
      turn.working.cacheBreakpoints = next;
      turn.pending.push({ apply: (ledger) => { ledger.cacheBreakpoints = next; }, appliedToWorking: true });
      turn.mustSave = true;
      return turn.working;
    }
    return this.serial(async () => {
      const ledger = await this.loadMutable();
      const next = [...new Set(messageIds)].slice(-3);
      // 内容未变时跳过落盘（热路径每轮都调用，多数轮断点不变）。
      if (next.length === ledger.cacheBreakpoints.length && next.every((id, index) => id === ledger.cacheBreakpoints[index])) {
        return ledger;
      }
      ledger.cacheBreakpoints = next;
      await this.save(ledger);
      return ledger;
    });
  }

  async advanceRound(turn?: TurnLedger): Promise<ContextLedger> {
    if (turn) {
      turn.working.round += 1;
      turn.pending.push({ apply: (ledger) => { ledger.round += 1; }, appliedToWorking: true });
      turn.mustSave = true;
      return turn.working;
    }
    return this.serial(async () => {
      const ledger = await this.loadMutable();
      ledger.round += 1;
      await this.save(ledger);
      return ledger;
    });
  }

  /**
   * 轮级共享句柄：一轮一次深克隆（替代过去每方法一次），本轮各方法经句柄读写工作副本，
   * commitTurn 统一落盘。与并发的外部变更（REST pin/恢复、子代理记账）安全共存：
   * commit 检测到落盘事实已前进时把本轮变更重放到最新账本。
   */
  async beginTurn(): Promise<TurnLedger> {
    return this.serial(async () => {
      const { ledger } = await this.loadLedger();
      return {
        working: structuredClone(ledger),
        source: ContextManager.ledgerCaches.get(this.sessionRoot),
        pending: [],
        mustSave: false,
        ledgerKey: undefined,
      };
    });
  }

  /**
   * 句柄落盘：fast path（期间无外部落盘，缓存主本条目引用不变）直接在工作副本上补应用
   * 驱逐类变更；否则把本轮全部变更重放到最新账本（增量类可交换，驱逐按最新条目判定），
   * 两侧变更都不丢。有变更才落盘——recordCacheBreakpoints 多数轮跳过、evict 空跑跳过的
   * 既有优化均保留。幂等：pending 为空直接返回（finally 兜底重复提交安全）。
   */
  async commitTurn(turn: TurnLedger): Promise<ContextLedger> {
    if (turn.pending.length === 0) return turn.working;
    return this.serial(async () => {
      let base: ContextLedger;
      let pending = turn.pending;
      const cached = ContextManager.ledgerCaches.get(this.sessionRoot);
      if (cached !== undefined && cached === turn.source) {
        base = turn.working;
        pending = pending.filter((mutation) => !mutation.appliedToWorking);
      } else {
        base = structuredClone((await this.loadLedger()).ledger);
      }
      let mutated = turn.mustSave;
      for (const mutation of pending) {
        if ((await mutation.apply(base)) === true) mutated = true;
      }
      if (mutated) await this.save(base);
      turn.working = base;
      turn.pending = [];
      turn.mustSave = false;
      turn.source = ContextManager.ledgerCaches.get(this.sessionRoot);
      turn.ledgerKey = undefined;
      return base;
    });
  }

  async readArtifact(artifactId: string, offset: number, limit: number): Promise<string> {
    if (!/^artifact-[0-9a-f-]{36}$/.test(artifactId)) throw new Error("Invalid artifact ID");
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offset must be a non-negative integer");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64_000) throw new Error("limit must be between 1 and 64000");
    try {
      const content = await readTextFileInsideRoot(
        this.sessionRoot,
        path.join(this.sessionRoot, "artifacts", `${artifactId}.txt`),
        { maxBytes: 32 * 1024 * 1024 },
      );
      // 保持既有字符偏移语义（UI/模型按 content.slice 的返回长度推进 offset）。
      return content.slice(offset, offset + limit);
    } catch (error) {
      if (isMissing(error)) throw new Error("Artifact not found");
      throw error;
    }
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const previous = ContextManager.operations.get(this.sessionRoot) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const settled = result.then(() => undefined, () => undefined);
    ContextManager.operations.set(this.sessionRoot, settled);
    void settled.finally(() => {
      if (ContextManager.operations.get(this.sessionRoot) === settled) {
        ContextManager.operations.delete(this.sessionRoot);
      }
    });
    return result;
  }
}

// 对外 API：纯函数与类型经本文件重导出，既有 import 点不变。
export { estimateFragmentTokens };
export { isPathExcluded, recordCompaction, selectCacheBreakpoints, compactionIndexIn } from "./context-ledger-ops.js";
export type { BudgetUpdate, TurnLedger, CompactionRecord } from "./context-types.js";
