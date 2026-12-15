import { randomUUID } from "node:crypto";
import { copyFile, mkdir, open, readFile, readdir, rm, stat, truncate, writeFile, appendFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeUtf8Atomically } from "../atomic-file.js";
import { chmodPrivate, ensureDirWithMode, isMissing } from "../fs-utils.js";
import { monotonicTimestamp } from "../monotonic-clock.js";
import { parseSessionImport, serializeSession, SessionTransferError } from "./session-transfer.js";
import { activePathMessages } from "./session-tree.js";
import { defaultSandboxPolicy } from "./default-sandbox.js";
import { readMessagesTail, readMessagesBefore, readAllMessages, readMessagesAfter, readMessagesHead, checkRecoveryTail, invalidateMessageIndex, readLastRecordRange, sweepIdleMessageIndexes, DEFAULT_PAGE_SIZE } from "./message-reader.js";
import { isCacheEntryIdle } from "../cache-policy.js";
import { deriveTitleFromMessages, mapWithConcurrency, serializeByKey, titleFromContent } from "./store-utils.js";
import type { BindLinkSpec, ChatMessage, FallbackModelEntry, ManagedWorkspaceMeta, MessageContent, MessageRole, MessagesPage, PermissionMode, SandboxMode, SandboxNetwork, SessionDetail, SessionMeta } from "./types.js";
import { cacheLimits, PINNED_MESSAGES_TOTAL_BYTES } from "../cache-limits.js";

/**
 * 单会话整表缓存的驻留上限（**堆字节**，不是文件字节）：实测 JSON 解析后常驻 ≈ 文件 3.11×
 *（37.9MB 文件 → 117.9MB 堆），旧口径按文件字节记账等于把上限放大三倍（"每会话 32MB / 总计
 * 256MB" 实际是 ~100MB / ~800MB 堆，正是长期驻留 679MB 的来源）。48MB ≈ 16MB 文件。
 */
/** 文件字节 → 堆字节的换算系数（实测 3.11×，向下取整到 3）。 */
const HEAP_BYTES_PER_FILE_BYTE = 3;
/** 所有会话整表缓存的累计上限（堆字节，≈64MB 文件）：多会话长跑下防「打开过的会话」把内存堆满。 */
/** readMessages 整表缓存条数上限（与 message-reader 的索引缓存同一 LRU 纪律）。 */
/**
 * pinned（活跃 run 钉住）条目的累计兜底上限（堆字节）。活跃 run 优先的原则不变——pinned 条目
 * 正常不受单会话/累计上限与 LRU 约束；但多个大会话并发 run 时，这些条目累计驻留无上限，
 * 进程可能直接走向 OOM。越过这条线时宁可以「该 run 下一轮重新解析段」为代价逐出最旧 pinned，
 * 也不让进程崩掉（抛 OOM 会丢掉所有并发 run 的上下文，代价远大于一次重解析）。
 */

/** readMeta 缓存条数上限。agent loop 每轮多次 readMeta（get/appendMessage 等），
 * meta.json 小而稳定；写入侧不主动失效——指纹（size+mtime+ctime）自动失配。 */

/** 派生标题时的头部有界读取条数：首条用户文本消息几乎总在头几条里。 */
const DERIVED_TITLE_HEAD_LIMIT = 50;

/** 子代理转录的 taskId 形状（uuid；与 `routes/sessions-files.ts` 同一正则，防路径穿越）。 */
const SUBAGENT_TASK_ID_PATTERN = /^[0-9a-f-]{36}$/;
/** 子代理转录落盘时的必填字段（宽松校验：有值即可，具体形状由消费方按需处理）。 */
const SUBAGENT_TRANSCRIPT_REQUIRED_FIELDS = ["id", "prompt", "startedAt", "messages"] as const;

/**
 * 单会话消息整表缓存：size+mtime+ctime 指纹校验（同 message-reader），
 * 命中时免去整份 messages.jsonl 的 read+全量 JSON.parse。
 * appendMessage 追加穿透（尺寸吻合才增量，否则失效），rewrite/删除一律失效。
 */
interface MessagesCacheEntry {
  size: number;
  /** 最近一次写入/命中时间：空闲逐出用（cache-policy.ts 的 sessionCacheIdleMinutes） */
  lastAccess: number;
  mtimeMs: number;
  ctimeMs: number;
  /** 驻留权重：堆字节估算 = messages.jsonl 字节 × HEAP_BYTES_PER_FILE_BYTE（实测 3.11×） */
  weight: number;
  messages: ChatMessage[];
  /**
   * 活动段条目标记：messages 是从该边界消息（含）开始的后缀段而非整表（agent run 热路径
   * 经 getActive 建立）。整表读取（get/readMessages）对段条目穿透重读、不命中也不顶替；
   * unpinMessages 时段条目直接逐出（段对 fork/export/timeline 等整表消费方无用）。
   */
  segment?: { boundaryId: string };
  recovery?: NonNullable<SessionMeta["recovery"]>;
}

/** readMeta 缓存条目：指纹命中时免去 meta.json 的 read+JSON.parse。 */
interface MetaCacheEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  meta: SessionMeta;
}

/** 本机会话的 fs 根随沙盒档位变化：off = 全盘（HOME 外走人工门）；沙盒开启 = HOME。 */
function applyLocalSandboxRoots(meta: SessionMeta): void {
  if (meta.kind !== "local") return;
  const root = meta.sandboxMode === "off" ? path.parse(meta.cwd).root : meta.cwd;
  const base = meta.sandbox ?? defaultSandboxPolicy(meta.cwd);
  meta.sandbox = { ...base, readRoots: [root], writeRoots: [root] };
}

interface CreateSessionInput {
  cwd: string;
  /** 会话类型（语义见 SessionMeta.kind）；仅 "local" 由路由层在解析 cwd=HOME 后传入。 */
  kind?: "local";
  provider?: string;
  model?: string;
  title?: string;
  agentMode?: "plan" | "code" | "goal";
  permissionMode?: PermissionMode;
  sandboxMode?: SandboxMode;
  /** 会话网络策略（缺省 allow；并入默认沙盒策略持久化）。 */
  network?: SandboxNetwork;
  setupScript?: string;
  /** 可选 Bind Link 目录绑定（Windows 11 24H2+；非空时并入默认沙盒策略持久化）。 */
  bindLinks?: BindLinkSpec[];
  /** 托管工作区：调用方预分配 id（镜像/挂载路径按 id 推导，必须先于 create 准备） */
  id?: string;
  workspace?: ManagedWorkspaceMeta;
  /** 托管工作区预设快照后端名（vhdx-chain/qcow2-chain），跳过探测 */
  snapshotBackend?: string;
  /** 会话级内置工具白名单/黑名单（非空才落盘；语义见 SessionMeta.toolsAllow）。 */
  toolsAllow?: string[];
  toolsDeny?: string[];
  /** 会话级备选模型链（非空才落盘；语义见 SessionMeta.fallbackModels）。 */
  fallbackModels?: FallbackModelEntry[];
  /** 沙盒内只读挂载 ~/.ssh（默认关闭）。 */
  sshCredentials?: boolean;
  /** 沙盒内只读挂载 git/gh 令牌（默认关闭）。 */
  gitCredentials?: boolean;
}

export class SessionStore {
  /** 首条用户消息派生标题时回调（"New session" → 派生标题）；由装配层接线为 session.updated 事件 */
  onDerivedTitle?: (meta: SessionMeta) => void;

  /** 按会话 id 的 LRU 消息整表缓存；agent loop 每轮 get() 不再整份重解析。 */
  private readonly messagesCache = new Map<string, MessagesCacheEntry>();
  /** messagesCache 的累计权重（与逐出纪律同步维护）。 */
  private messagesCacheBytes = 0;

  /**
   * 活跃 run 钉住的会话集：run 期间其整表缓存绕过单会话上限、不参与空闲清扫与 LRU 逐出。
   * 大会话（超过 48MB 堆上限）本来永不入缓存，agent 每个 turn 都要把整份 messages.jsonl
   * 重新 read+JSON.parse（60MB 文件 ≈ 180MB 堆瞬时分配 × 每 turn 2 次），是 RSS 持续增长
   * 的主因；钉住后整 run 只解析一次，appendMessage 走增量穿透。run 结束由 unpinMessages 回落。
   */
  private readonly pinnedMessages = new Set<string>();

  /** 按会话 id 的 LRU meta 缓存；指纹失效纪律同 messagesCache。 */
  private readonly metaCache = new Map<string, MetaCacheEntry>();

  /** appendMessage 的每会话串行化链：并发追加大消息时底层多次 write 可能交织坏行。 */
  private readonly appendChains = new Map<string, Promise<void>>();

  /**
   * 已知的会话 cwd 引用计数集（path.resolve 后）：isKnownSessionCwd 专用，
   * 避免每次 prompt-override 写入都全量 list()。create/import 递增、delete 递减，
   * 首次访问时由磁盘重建；重建失败按无缓存处理。
   */
  private knownCwds: Map<string, number> | undefined;

  constructor(private readonly root: string) {}

  async initialize(): Promise<void> {
    // sessions 根目录含会话内容：POSIX 收紧为 0700（Windows no-op）
    await ensureDirWithMode(this.root, 0o700);
  }

  async create(input: CreateSessionInput): Promise<SessionMeta> {
    const now = monotonicTimestamp();
    const resolvedCwd = path.resolve(input.cwd);
    // 本机会话：core 路径根放宽到文件系统根（mode=off 本无沙盒，此处放开的是 fs 工具
    // 的 RPC 路径检查）——硬边界由 server 侧审批门承担（agent-runner authorizeTool），
    // 保留 .env/.owc 配置三项 deny 防宿主执行入口被覆写。
    const basePolicy = input.kind === "local"
      ? { ...defaultSandboxPolicy(resolvedCwd), readRoots: [path.parse(resolvedCwd).root], writeRoots: [path.parse(resolvedCwd).root] }
      : defaultSandboxPolicy(resolvedCwd);
    const meta: SessionMeta = {
      id: input.id ?? randomUUID(),
      cwd: resolvedCwd,
      ...(input.kind ? { kind: input.kind } : {}),
      // API callers resolve a configured provider/model before creating a session.
      // Keep direct store use neutral rather than choosing an implicit provider.
      provider: input.provider ?? "",
      model: input.model ?? "",
      sandbox: {
        ...basePolicy,
        ...(input.network ? { network: input.network } : {}),
        ...(input.bindLinks?.length ? { bindLinks: input.bindLinks } : {}),
      },
      title: input.title ?? "New session",
      createdAt: now,
      updatedAt: now,
      ...(input.workspace ? { workspace: input.workspace } : {}),
      ...(input.snapshotBackend ? { snapshotBackend: input.snapshotBackend } : {}),
    };
    // sandboxMode 一律显式落盘（含默认档）：字段缺失只出现在 1.10.0 之前写入的存量
    // meta 上（旧版本对显式 jobobject 也按删字段存储），readMeta 据此做存量迁移；
    // 新会话写真值避免「缺省即默认」的双义。setupScript 仅非空时保留
    meta.sandboxMode = input.sandboxMode ?? (process.platform === "win32" ? "appcontainer" : "bubblewrap");
    applyLocalSandboxRoots(meta);
    if (input.setupScript?.trim()) meta.setupScript = input.setupScript;
    if (input.agentMode === "plan" || input.agentMode === "goal") meta.agentMode = input.agentMode;
    // 新会话默认智能审核；存量 meta 缺字段仍由运行期 fallback 到 ask，避免静默改变旧会话。
    meta.permissionMode = input.permissionMode ?? "review";
    if (input.sshCredentials === true) meta.sshCredentials = true;
    if (input.gitCredentials === true) meta.gitCredentials = true;
    // 工具白名单/黑名单：空数组等同未设置，不落盘
    if (input.toolsAllow?.length) meta.toolsAllow = input.toolsAllow;
    if (input.toolsDeny?.length) meta.toolsDeny = input.toolsDeny;
    // 备选模型链：空数组等同未设置，不落盘
    if (input.fallbackModels?.length) meta.fallbackModels = input.fallbackModels;
    // overlayfs 托管会话在 create 前已 provision（stateRoot 位于会话目录下），目录已存在属预期
    await mkdir(this.sessionPath(meta.id), { recursive: input.workspace?.backend === "overlayfs" });
    await chmodPrivate(this.sessionPath(meta.id), 0o700);
    await this.writeMeta(meta);
    await writeFile(this.messagesPath(meta.id), "", { encoding: "utf8", flag: "wx", mode: 0o600 });
    await chmodPrivate(this.messagesPath(meta.id), 0o600);
    this.dropMessagesCache(meta.id);
    this.noteSessionCwd(resolvedCwd);
    return meta;
  }

  async list(): Promise<SessionMeta[]> {
    await this.initialize();
    const entries = await readdir(this.root, { withFileTypes: true });
    const directories = entries.filter((entry) => entry.isDirectory());
    const sessions = await mapWithConcurrency(directories, 32, async (entry) => {
      try {
        const meta = await this.readMeta(entry.name);
        // 0.5.0 Phase 2: only check tail corruption for list() — full scan deferred to get()
        // 尾行检查只读文件尾部窗口，不为列表建全量字节索引（分页路径才需要索引）
        const { recovery } = await checkRecoveryTail(this.messagesPath(entry.name));
        return { ...meta, ...(recovery ? { recovery } : {}) };
      } catch {
        return undefined;
      }
    });
    return sessions
      .filter((session): session is SessionMeta => session !== undefined)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async get(id: string): Promise<SessionDetail | undefined> {
    let meta: SessionMeta;
    try {
      meta = await this.readMeta(id);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    const { messages, recovery } = await this.readMessages(id);
    return { ...meta, ...(recovery ? { recovery } : {}), messages };
  }

  /**
   * 活动段读取（agent run 热路径专用）：boundary 非空时只驻留「边界消息（含）之后」的后缀段——
   * 大会话（/clear 或压缩之后）run 期间不再把整份 messages.jsonl 的解析产物常驻
   *（60MB 文件 ≈ 180MB 堆 → 段通常只有几 MB）。返回 detail 附带 segmentBoundary，
   * 调用方将其传给 buildView 的同名选项（段首即边界消息，buildView 裁掉它，语义与整表一致）。
   * 段缓存按 boundaryId + 文件指纹双重校验：/clear、/compact 边界前移后下一 turn 自动重读。
   * 回退整表（segmentBoundary 为 undefined）：无边界 / 边界 id 被截断抹掉 /
   * 活动叶子在边界之下（用户 checkout 回历史分叉）——三种情况都必须看到完整消息树。
   */
  async getActive(id: string, boundary?: { uptoMessageId: string; kind: "cleared" | "compacted" }): Promise<(SessionDetail & { segmentBoundary?: { uptoMessageId: string; kind: "cleared" | "compacted" } }) | undefined> {
    let meta: SessionMeta;
    try {
      meta = await this.readMeta(id);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    if (!boundary) {
      const { messages, recovery } = await this.readMessages(id);
      return { ...meta, ...(recovery ? { recovery } : {}), messages };
    }
    const filePath = this.messagesPath(id);
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(filePath);
    } catch (error) {
      if (!isMissing(error)) throw error;
      this.dropMessagesCache(id);
      return { ...meta, recovery: { state: "needs_repair", message: "messages.jsonl is missing" }, messages: [] };
    }
    const cached = this.messagesCache.get(id);
    if (cached?.segment && cached.segment.boundaryId === boundary.uptoMessageId
        && cached.size === info.size && cached.mtimeMs === info.mtimeMs && cached.ctimeMs === info.ctimeMs) {
      this.touchMessagesCache(id, cached);
      // 浅拷贝返回：调用方不得改动缓存数组本身（与整表缓存同一纪律）
      return { ...meta, ...(cached.recovery ? { recovery: cached.recovery } : {}), messages: cached.messages.slice(), segmentBoundary: boundary };
    }
    const segment = await readMessagesAfter<ChatMessage>(filePath, boundary.uptoMessageId, { ...(meta.activeLeafId ? { requireId: meta.activeLeafId } : {}) });
    if (!segment.boundaryFound || !segment.leafInSegment) {
      const { messages, recovery } = await this.readMessages(id);
      return { ...meta, ...(recovery ? { recovery } : {}), messages };
    }
    // 旧线性日志不落盘迁移：段内补齐父链（段首边界消息的 parent 在段外，属正常，不补）
    for (let index = 1; index < segment.messages.length; index += 1) {
      const message = segment.messages[index]!;
      if (!message.parentId) message.parentId = segment.messages[index - 1]!.id;
    }
    this.touchMessagesCache(id, {
      size: info.size,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      lastAccess: Date.now(),
      // 段条目按段字节计权重（而非整文件），驻留账目诚实
      weight: segment.segmentBytes * HEAP_BYTES_PER_FILE_BYTE,
      messages: segment.messages,
      segment: { boundaryId: boundary.uptoMessageId },
      ...(segment.recovery ? { recovery: segment.recovery } : {}),
    });
    return { ...meta, ...(segment.recovery ? { recovery: segment.recovery } : {}), messages: segment.messages.slice(), segmentBoundary: boundary };
  }

  /** 消息总条数（checkpoint 快照计数）：走字节索引行数，不整表解析。损坏尾行会多计 1，
   *  truncateMessages(count) 的 slice 语义对此双向安全（越界取到尾/少一条均无害）。 */
  async countMessages(id: string): Promise<number> {
    const { totalLines } = await readMessagesTail(this.messagesPath(id), 1);
    return totalLines;
  }

  /** 只读 meta.json（不触碰 messages.jsonl）：热路径上仅取配置字段的调用点用。 */
  async getMeta(id: string): Promise<SessionMeta | undefined> {
    try {
      return await this.readMeta(id);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  /**
   * 活跃 run 钉住该会话的消息整表缓存（agent-runner run() 入口调用，finally 里 unpinMessages）。
   * 幂等；仅影响缓存纪律，不做预读——run 启动后的第一次 get() 自然建立缓存。
   */
  pinMessages(id: string): void {
    this.pinnedMessages.add(id);
  }

  /**
   * 解除钉住：回落普通缓存纪律——超单会话上限的条目立即逐出，其余按 LRU/总量裁决。
   * 幂等；会话删除/未钉住时调用无害。
   */
  unpinMessages(id: string): void {
    if (!this.pinnedMessages.delete(id)) return;
    const entry = this.messagesCache.get(id);
    if (!entry) return;
    // 段条目（活动段后缀）对整表消费方无用，解除钉住即逐出，不留进普通缓存纪律
    if (entry.segment) {
      this.dropMessagesCache(id);
      return;
    }
    if (entry.weight > cacheLimits().sessionPerEntryBytes) {
      this.dropMessagesCache(id);
      return;
    }
    this.evictOverflow();
  }

  /** 消息整表缓存的只读统计（性能面板/诊断/测试用）；pinned 为活跃 run 钉住的条数。 */
  messagesCacheStats(): { entries: number; bytes: number; pinned: number } {
    let pinned = 0;
    for (const id of this.messagesCache.keys()) if (this.pinnedMessages.has(id)) pinned += 1;
    return { entries: this.messagesCache.size, bytes: this.messagesCacheBytes, pinned };
  }

  /** cwd 是否为某个现存会话的工作目录（内存引用计数集，避免每次校验全量 list()）。 */
  async hasSessionCwd(cwd: string): Promise<boolean> {
    this.knownCwds ??= await this.scanSessionCwds();
    return (this.knownCwds.get(path.resolve(cwd)) ?? 0) > 0;
  }

  /** 从磁盘重建 cwd 集（readdir + 逐会话 meta；不触碰 messages.jsonl）。坏会话目录跳过。 */
  private async scanSessionCwds(): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return counts;
      throw error;
    }
    await Promise.all(
      entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
        try {
          const meta = await this.readMeta(entry.name);
          const key = path.resolve(meta.cwd);
          counts.set(key, (counts.get(key) ?? 0) + 1);
        } catch {
          // 坏会话目录跳过（与 list() 同款纪律）
        }
      }),
    );
    return counts;
  }

  /** create/import 成功后登记 cwd（缓存未建时跳过，首次 hasSessionCwd 会全量重建）。 */
  private noteSessionCwd(cwd: string): void {
    if (!this.knownCwds) return;
    const key = path.resolve(cwd);
    this.knownCwds.set(key, (this.knownCwds.get(key) ?? 0) + 1);
  }

  /** delete 前摘除 cwd；meta 已不可读时整体失效，下次访问重建。 */
  private async forgetSessionCwd(id: string): Promise<void> {
    if (!this.knownCwds) return;
    try {
      const meta = await this.readMeta(id);
      const key = path.resolve(meta.cwd);
      const count = (this.knownCwds.get(key) ?? 1) - 1;
      if (count > 0) this.knownCwds.set(key, count);
      else this.knownCwds.delete(key);
    } catch {
      this.knownCwds = undefined;
    }
  }

  /**
   * 0.5.0 Phase 2: paginated session load.
   * Returns meta + last `limit` messages + pagination metadata.
   * Only JSON.parses the returned page — not the entire history.
   */
  async getTail(id: string, limit: number = DEFAULT_PAGE_SIZE): Promise<SessionDetail | undefined> {
    let meta: SessionMeta;
    try {
      meta = await this.readMeta(id);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    const page = await readMessagesTail<ChatMessage>(this.messagesPath(id), limit, { countInjections: true });
    return {
      ...meta,
      ...(page.recovery ? { recovery: page.recovery } : {}),
      messages: page.messages,
      messageCount: Math.max(0, page.totalLines - (page.injectionCount ?? 0)),
      hasMoreMessages: page.hasMore,
    };
  }

  /**
   * 0.5.0 Phase 2: load older messages before a given message ID.
   * Used for "load more" pagination when scrolling up in the conversation.
   */
  async getMessagesBefore(id: string, beforeMessageId: string, limit: number = DEFAULT_PAGE_SIZE): Promise<MessagesPage | undefined> {
    // Verify session exists
    try {
      await this.readMeta(id);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    const page = await readMessagesBefore<ChatMessage>(this.messagesPath(id), beforeMessageId, limit);
    return { messages: page.messages, hasMore: page.hasMore, totalLines: page.totalLines };
  }

  async appendMessage(
    sessionId: string,
    role: MessageRole,
    content: MessageContent[],
    lineage?: { id?: string; parentId?: string; runId?: string; turnId?: string; /** 内部消息（模式/日期上下文注入）：不派生会话标题、不计用户轮。 */ internal?: boolean },
  ): Promise<ChatMessage> {
    return serializeByKey(this.appendChains, sessionId, () => this.appendMessageSerialized(sessionId, role, content, lineage));
  }

  private async appendMessageSerialized(
    sessionId: string,
    role: MessageRole,
    content: MessageContent[],
    lineage?: { id?: string; parentId?: string; runId?: string; turnId?: string; internal?: boolean },
  ): Promise<ChatMessage> {
    const meta = await this.readMeta(sessionId);
    const existing = meta.activeLeafId ? undefined : await this.readMessages(sessionId);
    const parentId = lineage?.parentId ?? meta.activeLeafId ?? existing?.messages.at(-1)?.id;
    const now = monotonicTimestamp();
    const message: ChatMessage = {
      id: lineage?.id ?? randomUUID(),
      role,
      content,
      createdAt: now,
      ...(parentId
        ? { parentId }
        : {}),
      ...(lineage?.runId ? { runId: lineage.runId } : {}),
      ...(lineage?.turnId ? { turnId: lineage.turnId } : {}),
    };
    const appendedLine = `${JSON.stringify(message)}\n`;
    // 尾行修复（B8）：必须发生在 append 之前——把一个损坏的尾记录留在中间后，
    // 之后每次读取都升格 needs_repair 且无法再自愈。
    await this.repairCorruptTail(sessionId);
    await appendFile(this.messagesPath(sessionId), appendedLine, "utf8");
    await this.noteAppendedMessage(sessionId, message, Buffer.byteLength(appendedLine, "utf8"));
    meta.updatedAt = now;
    meta.activeLeafId = message.id;
    let titleDerived = false;
    if (meta.title === "New session" && role === "user" && lineage?.internal !== true) {
      const derived = titleFromContent(content);
      if (derived !== undefined) {
        meta.title = derived;
        titleDerived = true;
      }
    }
    await this.writeMeta(meta);
    if (titleDerived) this.onDerivedTitle?.(meta);
    return message;
  }

  async updateConfig(id: string, update: Pick<SessionMeta, "provider" | "model"> & Partial<Pick<SessionMeta, "thinking" | "effort" | "serviceTier" | "reasoningMode" | "persistentReasoning" | "agentMode" | "snapshotMode" | "shellBackend" | "pythonEnv" | "nodeEnv" | "preset" | "persona" | "swarmEnabled" | "reviewModel" | "toolsAllow" | "toolsDeny" | "fallbackModels" | "sshCredentials" | "gitCredentials">>): Promise<SessionMeta> {
    const meta = await this.readMeta(id);
    meta.provider = update.provider;
    meta.model = update.model;
    if (update.thinking === undefined) delete meta.thinking;
    else meta.thinking = update.thinking;
    if (update.effort === undefined) delete meta.effort;
    else meta.effort = update.effort;
    if (update.serviceTier === undefined) delete meta.serviceTier;
    else meta.serviceTier = update.serviceTier;
    if (update.reasoningMode === undefined) delete meta.reasoningMode;
    else meta.reasoningMode = update.reasoningMode;
    if (update.persistentReasoning !== true) delete meta.persistentReasoning;
    else meta.persistentReasoning = true;
    if (update.agentMode === undefined || update.agentMode === "code") delete meta.agentMode;
    else meta.agentMode = update.agentMode;
    if (update.snapshotMode === undefined || update.snapshotMode === "auto") delete meta.snapshotMode;
    else meta.snapshotMode = update.snapshotMode;
    if (update.shellBackend === undefined || update.shellBackend === "default") delete meta.shellBackend;
    else meta.shellBackend = update.shellBackend;
    if (update.pythonEnv === undefined || update.pythonEnv === "global") delete meta.pythonEnv;
    else meta.pythonEnv = update.pythonEnv;
    if (update.nodeEnv === undefined || update.nodeEnv === "global") delete meta.nodeEnv;
    else meta.nodeEnv = update.nodeEnv;
    if (update.preset === undefined || update.preset === "") delete meta.preset;
    else meta.preset = update.preset;
    // 新写入 preset 后清理旧通道，避免旧 persona/extensionState 继续覆盖。
    if (update.preset !== undefined) {
      delete meta.persona;
      if (meta.extensionState) {
        if (meta.extensionState["agent-presets"]) delete meta.extensionState["agent-presets"].preset;
        if (meta.extensionState["env-sim"]) delete meta.extensionState["env-sim"].persona;
        if (Object.keys(meta.extensionState["agent-presets"] ?? {}).length === 0) delete meta.extensionState["agent-presets"];
        if (Object.keys(meta.extensionState["env-sim"] ?? {}).length === 0) delete meta.extensionState["env-sim"];
      }
    }
    if (update.persona === undefined || update.persona === "") delete meta.persona;
    else if (update.preset === undefined) meta.persona = update.persona;
    if (update.swarmEnabled !== true) delete meta.swarmEnabled;
    else meta.swarmEnabled = true;
    // reviewModel 不做清除语义：仅显式提供时更新
    if (update.reviewModel !== undefined) meta.reviewModel = update.reviewModel;
    // 工具白名单/黑名单：undefined 或空数组 = 清除（与 nodeEnv 的 global 清除语义同款）
    if (update.toolsAllow === undefined || update.toolsAllow.length === 0) delete meta.toolsAllow;
    else meta.toolsAllow = update.toolsAllow;
    if (update.toolsDeny === undefined || update.toolsDeny.length === 0) delete meta.toolsDeny;
    else meta.toolsDeny = update.toolsDeny;
    // 备选模型链：undefined 或空数组 = 清除（与 toolsAllow 同款语义）
    if (update.fallbackModels === undefined || update.fallbackModels.length === 0) delete meta.fallbackModels;
    else meta.fallbackModels = update.fallbackModels;
    // ~/.ssh 沙盒挂载：undefined/false = 不挂载（缺省关闭，显式 true 才挂载）
    if (update.sshCredentials !== true) delete meta.sshCredentials;
    else meta.sshCredentials = true;
    if (update.gitCredentials !== true) delete meta.gitCredentials;
    else meta.gitCredentials = true;
    meta.updatedAt = monotonicTimestamp();
    await this.writeMeta(meta);
    return meta;
  }

  /** 会话级扩展状态补丁：key=扩展 id，value 为 JSON 对象（整体替换该扩展的状态）；null 清除该扩展的状态。 */
  async updateExtensionState(id: string, patch: Record<string, Record<string, unknown> | null>): Promise<SessionMeta> {
    const meta = await this.readMeta(id);
    const next: Record<string, Record<string, unknown>> = { ...(meta.extensionState ?? {}) };
    // 扩展 id 改名迁移（context-manager → context-saver）：写入时把旧键归一到新键。
    // 读路径不迁移——旧 id 无会话级状态消费端，残留键惰性随下次写入清理。
    if (next["context-manager"] !== undefined) {
      next["context-saver"] ??= next["context-manager"];
      delete next["context-manager"];
    }
    for (const [extensionId, value] of Object.entries(patch)) {
      if (value === null) delete next[extensionId];
      else next[extensionId] = value;
    }
    if (Object.keys(next).length === 0) delete meta.extensionState;
    else meta.extensionState = next;
    meta.updatedAt = monotonicTimestamp();
    await this.writeMeta(meta);
    return meta;
  }

  /** 会话显示属性：title 为用户覆盖（空串清除覆盖并回落到派生标题），pinned 控制列表置顶（false 从 meta 删除），
   *  group 为手工标签组（空串 = 移出分组），archived 控制是否归档（false 从 meta 删除）。
   *  纯展示属性：不更新 updatedAt，避免重命名/置顶/归档改变列表排序。 */
  async updateDisplay(id: string, update: { title?: string; pinned?: boolean; group?: string; archived?: boolean }): Promise<SessionMeta> {
    const meta = await this.readMeta(id);
    if (update.title !== undefined) {
      if (typeof update.title !== "string") throw new Error("title must be a string");
      const trimmed = update.title.trim();
      if (trimmed.length > 120) throw new Error("title must be at most 120 characters");
      meta.title = trimmed || await this.deriveTitle(id);
    }
    if (update.pinned !== undefined) {
      if (typeof update.pinned !== "boolean") throw new Error("pinned must be a boolean");
      if (update.pinned) meta.pinned = true;
      else delete meta.pinned;
    }
    if (update.group !== undefined) {
      if (typeof update.group !== "string") throw new Error("group must be a string");
      const group = update.group.trim();
      if (group.length > 40) throw new Error("group must be at most 40 characters");
      // 空串 = 移出分组：删键而不是存空串，列表按「未分组」处理
      if (group) meta.group = group;
      else delete meta.group;
    }
    if (update.archived !== undefined) {
      if (typeof update.archived !== "boolean") throw new Error("archived must be a boolean");
      if (update.archived) meta.archived = true;
      else delete meta.archived;
    }
    await this.writeMeta(meta);
    return meta;
  }

  /** 派生标题：首条非空用户文本消息的前 80 字符；无消息时回退 "New session"（与 appendMessage 的自动命名一致）。 */
  private async deriveTitle(id: string): Promise<string> {
    // 标题只取决于首条用户文本消息：先有界读头部（大历史不整表解析、不建索引），
    // 头部没有可用文本时（极少：前若干条都是非用户消息/附件）才退回整表读。
    const head = await readMessagesHead<ChatMessage>(this.messagesPath(id), DERIVED_TITLE_HEAD_LIMIT);
    const derived = deriveTitleFromMessages(head, "");
    if (derived) return derived;
    const { messages } = await this.readMessages(id);
    return deriveTitleFromMessages(messages, "New session");
  }

  /**
   * 检查点回退路径：把 messages.jsonl 截断到前 count 条消息（保留磁盘上已有的完整记录）。
   *
   * 写入纪律：
   * - 走 appendMessage / transformMessages 同一 per-session 串行链：截断的「读整表 →
   *   原子写回」与并发追加必须互斥，否则并发追加的消息会整条丢失（写回覆盖）；
   * - 原子写（writeUtf8Atomically）：与全仓库其他写路径一致，崩溃不留半文件；
   * - 先写 meta 再写 messages，并在 messages 失败时回滚 meta：避免两次原子写之间崩溃
   *   留下「消息已截断、activeLeafId 仍指向被删消息」的悬空状态。截断后把 activeLeafId
   *   重置为保留前缀的活动叶子（空则删除）：旧叶子指向已删消息时，后续 appendMessage
   *   会以悬空 parentId 落盘，activePathMessages 回溯到断点即止，模型上下文只剩新消息。
   * - 检查点回滚可传入创建时的 activeLeafId：分叉会话不能只看物理末条，否则会把后续
   *   对话接到另一条分支。传入的叶子必须落在保留前缀内，否则在写盘前失败。
   */
  async truncateMessages(id: string, count: number, activeLeafId?: string): Promise<void> {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("Message count must be a non-negative integer");
    return serializeByKey(this.appendChains, id, async () => {
      const detail = await this.get(id);
      if (!detail) throw new Error("Session not found");
      const messages = detail.messages.slice(0, count);
      if (activeLeafId !== undefined && !messages.some((message) => message.id === activeLeafId)) {
        throw new Error("Checkpoint active leaf is not present in the retained messages");
      }
      // 先落 meta 再写 messages：旧顺序在两次原子写之间崩溃会留下「消息已截断、
      // activeLeafId 仍指向被删消息」的悬空状态，下一条 append 会挂到不存在的父节点。
      // 新顺序崩溃时最多是「叶子已前移、消息尚未截断」，消息表仍然完整且活动路径可达；
      // 若 messages 写失败则把 meta 写回，保持本次操作原子（回滚失败只记录，不掩盖原错）。
      const previousMeta = await this.readMeta(id);
      const meta = structuredClone(previousMeta);
      const leafId = activeLeafId ?? messages.at(-1)?.id;
      if (leafId) meta.activeLeafId = leafId;
      else delete meta.activeLeafId;
      meta.updatedAt = monotonicTimestamp();
      await this.writeMeta(meta);
      try {
        await writeUtf8Atomically(this.messagesPath(id), serializeMessagesJsonl(messages), { mode: 0o600 });
      } catch (error) {
        await this.writeMeta(previousMeta).catch((rollbackError: unknown) => {
          process.stderr.write(`[sessions] truncateMessages meta rollback failed for ${id}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}\n`);
        });
        throw error;
      }
      this.dropMessagesCache(id);
      invalidateMessageIndex(this.messagesPath(id));
    });
  }

  /**
   * 会话消息通用变换原语（机制在核心，策略在扩展）：读权威消息 → 应用 transform →
   * changed > 0 时先备份原文件（回滚 = 用备份换回 messages.jsonl）再原子写回并失效缓存。
   * 存储层不感知具体变换内容——具体升级步骤（如 OpenAI Responses 思维链回放字段）由
   * 官方扩展 session-format-upgrade 注册，未来其他格式升级只需在扩展域新增步骤。
   * 调用方负责并发防护：变换期间应锁定会话（扩展的升级锁 + 路由层禁止运行中触发）。
   */
  async transformMessages(
    id: string,
    transform: (messages: readonly ChatMessage[]) => { messages: ChatMessage[]; changed: number },
  ): Promise<{ changed: number; backup?: string }> {
    // 与追加消息走同一 per-session 串行链：升级期间即使会话启动了写，也排队而非覆盖丢消息
    return serializeByKey(this.appendChains, id, async () => {
      const detail = await this.get(id);
      if (!detail) throw new Error("Session not found");
      const result = transform(detail.messages);
      if (result.changed === 0) return { changed: 0 };
      const backup = `messages.jsonl.upgrade-${Date.now()}`;
      await copyFile(this.messagesPath(id), path.join(this.sessionPath(id), backup));
      await this.pruneUpgradeBackups(id);
      await writeUtf8Atomically(
        this.messagesPath(id),
        serializeMessagesJsonl(result.messages),
        { mode: 0o600 },
      );
      this.dropMessagesCache(id);
      // 格式升级改写字节偏移：message-reader 的分页索引必须主动失效（同尺寸改写时指纹可能不变）
      invalidateMessageIndex(this.messagesPath(id));
      const meta = await this.readMeta(id);
      meta.updatedAt = monotonicTimestamp();
      await this.writeMeta(meta);
      return { changed: result.changed, backup };
    });
  }

  /** 升级备份清理：保留最近 3 份 `messages.jsonl.upgrade-*`（回滚只需最近一份，多余备份
   * 只占据磁盘；删除失败不阻断升级——备份非权威数据，下次升级会再清理）。 */
  private async pruneUpgradeBackups(id: string): Promise<void> {
    try {
      const dir = this.sessionPath(id);
      const names = (await readdir(dir)).filter((name) => name.startsWith("messages.jsonl.upgrade-")).sort();
      for (const name of names.slice(0, Math.max(0, names.length - 3))) {
        await rm(path.join(dir, name), { force: true });
      }
    } catch {
      // 清理失败不影响升级主流程
    }
  }

  async updatePermissions(id: string, permissionMode: SessionMeta["permissionMode"], permissionRules: NonNullable<SessionMeta["permissionRules"]>): Promise<SessionMeta> {
    const meta = await this.readMeta(id);
    if (permissionMode === undefined) delete meta.permissionMode;
    else meta.permissionMode = permissionMode;
    meta.permissionRules = permissionRules.map((rule) => ({ ...rule }));
    meta.updatedAt = monotonicTimestamp();
    await this.writeMeta(meta);
    return meta;
  }

  /** 更新沙盒模式；真值显式落盘（含 appcontainer——缺失字段只属于 1.10.0 前的存量 meta，见 readMeta 迁移）；空 setupScript 同样删除。sandboxMode 未提供时保留现值（setupScript-only 补丁不误清模式）。 */
  async updateSandboxMode(id: string, sandboxMode: SandboxMode | undefined, setupScript: string | undefined): Promise<SessionMeta> {
    const meta = await this.readMeta(id);
    if (sandboxMode !== undefined) meta.sandboxMode = sandboxMode;
    applyLocalSandboxRoots(meta);
    if (!setupScript?.trim()) delete meta.setupScript;
    else meta.setupScript = setupScript;
    meta.updatedAt = monotonicTimestamp();
    await this.writeMeta(meta);
    return meta;
  }

  /** 更新沙盒网络策略（meta.sandbox 缺失时先补默认策略） */
  async updateSandboxNetwork(id: string, network: SandboxNetwork): Promise<SessionMeta> {
    const meta = await this.readMeta(id);
    meta.sandbox = { ...(meta.sandbox ?? defaultSandboxPolicy(meta.cwd)), network };
    meta.updatedAt = monotonicTimestamp();
    await this.writeMeta(meta);
    return meta;
  }

  /** 选择性上下文（§4.4）：pin/排除清单持久化在会话配置；空清单视为缺省（从 meta 删除）。 */
  async updateContextSelection(id: string, selection: { pins?: string[] | undefined; excludes?: string[] | undefined }): Promise<SessionMeta> {
    const meta = await this.readMeta(id);
    const clean = (values: string[] | undefined, label: string): string[] | undefined => {
      if (values === undefined) return undefined;
      if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
        throw new Error(`${label} must be an array of strings`);
      }
      const items = [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))];
      if (items.length > 200) throw new Error(`${label} must contain at most 200 entries`);
      if (items.some((value) => value.length > 1024)) throw new Error(`${label} entries must be at most 1024 characters`);
      return items.length > 0 ? items : undefined;
    };
    const pins = clean(selection.pins, "pins");
    const excludes = clean(selection.excludes, "excludes");
    if (pins === undefined) delete meta.contextPins;
    else meta.contextPins = pins;
    if (excludes === undefined) delete meta.contextExcludes;
    else meta.contextExcludes = excludes;
    meta.updatedAt = monotonicTimestamp();
    await this.writeMeta(meta);
    return meta;
  }

  /** repo map 自动注入开关与 token 预算（§4.1）；缺省值不落盘（关 / 2048）。 */
  async updateRepoMapSettings(id: string, settings: { enabled?: boolean | undefined; budget?: number | undefined }): Promise<SessionMeta> {
    const meta = await this.readMeta(id);
    if (settings.enabled === undefined || settings.enabled === false) delete meta.repoMapEnabled;
    else meta.repoMapEnabled = true;
    if (settings.budget === undefined) delete meta.repoMapBudget;
    else {
      if (!Number.isSafeInteger(settings.budget) || settings.budget < 64 || settings.budget > 100_000) {
        throw new Error("repo map budget must be an integer between 64 and 100000");
      }
      meta.repoMapBudget = settings.budget;
    }
    meta.updatedAt = monotonicTimestamp();
    await this.writeMeta(meta);
    return meta;
  }

  /** 记录探测到的快照后端名（zfs 附带数据集："zfs:<dataset>"）。 */
  async updateSnapshotBackend(id: string, backend: string): Promise<SessionMeta> {
    const meta = await this.readMeta(id);
    meta.snapshotBackend = backend;
    meta.updatedAt = monotonicTimestamp();
    await this.writeMeta(meta);
    return meta;
  }

  contextRoot(id: string): string {
    return this.sessionPath(id);
  }

  async delete(id: string): Promise<boolean> {
    this.pinnedMessages.delete(id);
    this.dropMessagesCache(id);
    invalidateMessageIndex(this.messagesPath(id));
    await this.forgetSessionCwd(id);
    try {
      await rm(this.sessionPath(id), { recursive: true, force: false });
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  /** 导出为 JSONL：首行 meta，其后每行一条消息；ledger/artifacts 不含在内（上下文按消息重建）。 */
  async exportJsonl(id: string): Promise<string | undefined> {
    const detail = await this.get(id);
    if (!detail) return undefined;
    const { messages, ...meta } = detail;
    return serializeSession(meta as SessionMeta, messages);
  }

  /** 导入 JSONL：原 id 未被占用则沿用（迁移恢复），否则分配新 id。 */
  async importJsonl(text: string): Promise<SessionMeta> {
    const parsed = parseSessionImport(text);
    // 本机会话导入归一化：kind 来自外部文件，必须重建 local 基线——
    // cwd 指向当前机器 HOME、沙盒强制 off、根放宽到文件系统根且 denyPaths 重建，
    // 防止导入文件携带「非 off 模式 + 全盘根」或旧机器 HOME 路径的组合。
    const isLocalImport = parsed.meta.kind === "local";
    // cwd 是信任边界：归一化为绝对路径，并拒绝文件系统根（导入 `cwd:"/"` 会在
    // 默认沙盒 read/writeRoots 中放大到整机）。本机会话仍强制 HOME。
    const importedCwd = isLocalImport ? os.homedir() : path.resolve(parsed.meta.cwd);
    if (!isLocalImport && importedCwd === path.parse(importedCwd).root) {
      throw new SessionTransferError("meta.session.cwd 不能是文件系统根目录");
    }
    const basePolicy = isLocalImport
      ? { ...defaultSandboxPolicy(importedCwd), readRoots: [path.parse(importedCwd).root], writeRoots: [path.parse(importedCwd).root] }
      : undefined;
    let id = parsed.meta.id ?? randomUUID();
    try {
      await mkdir(this.sessionPath(id), { recursive: false });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") {
        id = randomUUID();
        await mkdir(this.sessionPath(id), { recursive: false });
      } else {
        throw error;
      }
    }
    await chmodPrivate(this.sessionPath(id), 0o700);
    const { id: _ignored, ...restMeta } = parsed.meta;
    const meta: SessionMeta = { ...restMeta, id, ...(isLocalImport ? { cwd: importedCwd, sandboxMode: "off" as const } : {}) };
    // 导入的文件不能自带快照后端（zfs:<dataset> 等参数未经探测会直接作用于宿主）。
    delete meta.snapshotBackend;
    // 导入净化剥离了 sandboxMode 时补当前平台默认档（与 create 一致显式落盘），
    // 避免被 readMeta 的存量迁移误判为旧版显式 jobobject
    if (meta.sandboxMode === undefined && meta.kind !== "local")
      meta.sandboxMode = process.platform === "win32" ? "appcontainer" : "bubblewrap";
    if (isLocalImport) {
      // 本机会话导入重建策略基线：根放宽到文件系统根、denyPaths 重建为当前 HOME 三项；
      // 剥离导入文件中可能携带的托管工作区/快照后端预设
      meta.sandbox = {
        ...basePolicy!,
        ...(parsed.meta.sandbox?.network ? { network: parsed.meta.sandbox.network } : {}),
      };
      delete meta.workspace;
      delete meta.snapshotBackend;
    }
    await this.writeMeta(meta);
    await writeFile(
      this.messagesPath(id),
      serializeMessagesJsonl(parsed.messages),
      { encoding: "utf8", mode: 0o600 },
    );
    await chmodPrivate(this.messagesPath(id), 0o600);
    this.dropMessagesCache(id);
    invalidateMessageIndex(this.messagesPath(id));
    this.noteSessionCwd(meta.cwd);
    return meta;
  }

  /**
   * 覆盖式导入（`sessions.import` 的 replaceId 分支）：用导入文本整体替换目标会话的消息历史。
   *
   * 与原会话的关系：**以原 meta 为底**，只覆盖 title/createdAt/updatedAt 与 messages——
   * 沙盒档、权限规则、工作区（托管镜像盘）、模型配置等安全/环境字段一律保留（覆盖导入是
   * 「换历史」不是「换安全边界」）；消息内容本身仍走 {@link parseSessionImport} 同一净化，
   * 导入文件里夹带的权限/沙盒字段不会被吸收。
   *
   * 落盘纪律：先备份 messages.jsonl → `messages.jsonl.upgrade-<ms>`（沿用 transformMessages 的
   * 备份约定，保留最近 3 份；回滚 = 用备份换回 messages.jsonl），再原子重写；随后删除
   * ledger.json（导入方按新历史重建，缺失时 loadLedger 懒建空账本）；最后失效整表缓存与
   * 分页索引。与追加消息走同一 per-session 串行链，避免并发追加的消息被整表写回覆盖。
   * @param id - 目标会话 id（必须已存在，否则抛「会话不存在」）。
   * @param text - 与 {@link importJsonl} 同一格式的会话文本（首行 meta + 每行一条消息）。
   * @returns 更新后的 SessionMeta（title/createdAt/updatedAt 已覆盖）。
   */
  async replaceJsonl(id: string, text: string): Promise<SessionMeta> {
    const parsed = parseSessionImport(text);
    return serializeByKey(this.appendChains, id, async () => {
      let meta: SessionMeta;
      try {
        meta = await this.readMeta(id);
      } catch (error) {
        if (isMissing(error)) throw new Error("会话不存在");
        throw error;
      }
      const filePath = this.messagesPath(id);
      // 目标会话理论上总有 messages.jsonl；缺失（recovery=needs_repair）时跳过备份——没有可备份的内容。
      try {
        await copyFile(filePath, path.join(this.sessionPath(id), `messages.jsonl.upgrade-${Date.now()}`));
        await this.pruneUpgradeBackups(id);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      await writeUtf8Atomically(filePath, serializeMessagesJsonl(parsed.messages), { mode: 0o600 });
      // 旧账本的压缩/驱逐边界针对旧历史：留着会让新历史被裁错，删掉由导入方重建或懒建空账本。
      await rm(path.join(this.sessionPath(id), "ledger.json"), { force: true });
      this.dropMessagesCache(id);
      invalidateMessageIndex(filePath);
      // activeLeafId 刻意不动：旧叶子多半不在新历史里，activePathMessages 遇到悬挂 leaf 会回退整表
      //（旧线性行为）；强行指向新末条反而会与导入方的分叉/分支语义打架。
      meta.title = parsed.meta.title;
      meta.createdAt = parsed.meta.createdAt;
      meta.updatedAt = monotonicTimestamp();
      await this.writeMeta(meta);
      return meta;
    });
  }

  /**
   * 子代理转录导入（dsh-sync M5a）：把子代理会话转换出的转录逐个写
   * `<sessionDir>/subagents/<taskId>.json`（目录 0700、文件 0600、内容 JSON + 尾换行）。
   *
   * 与 {@link ../agent/sub-agent.js} 的 `runSubAgent` 落盘口径一致（同一目录、同一 JSON 形状），
   * 因此导入进来的转录与 owc 自己跑出的转录对 web 侧完全同构（按 taskId 读、进「子代理转录」面板）。
   *
   * 校验：taskId 必须是 uuid（防路径穿越，同 `routes/sessions-files.ts` 的读取侧口径）；
   * `data` 必须带 {@link SUBAGENT_TRANSCRIPT_REQUIRED_FIELDS} 且 `messages` 是数组——**坏条目抛错**，
   * 由调用方逐项 try（单项坏数据不该让整批导入失败）。
   * @param sessionId - 目标会话 id（必须已存在，否则抛错）。
   * @param transcripts - 待写转录（`taskId` + 转录 JSON 对象）。
   * @returns 成功写入的转录条数。
   */
  async importSubagentTranscripts(
    sessionId: string,
    transcripts: ReadonlyArray<{ taskId: string; data: Record<string, unknown> }>,
  ): Promise<number> {
    const root = this.sessionPath(sessionId);
    try {
      await this.readMeta(sessionId);
    } catch (error) {
      if (isMissing(error)) throw new Error("会话不存在");
      throw error;
    }
    const dir = path.join(root, "subagents");
    let written = 0;
    for (const transcript of transcripts) {
      if (!SUBAGENT_TASK_ID_PATTERN.test(transcript.taskId)) {
        throw new Error(`子代理 taskId 必须是 uuid：${transcript.taskId}`);
      }
      const data = transcript.data;
      if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Error("子代理转录必须是 JSON 对象");
      for (const field of SUBAGENT_TRANSCRIPT_REQUIRED_FIELDS) {
        if (data[field] === undefined) throw new Error(`子代理转录缺少字段 ${field}`);
      }
      if (!Array.isArray(data.messages)) throw new Error("子代理转录的 messages 必须是数组");
      await ensureDirWithMode(dir, 0o700);
      await writeUtf8Atomically(path.join(dir, `${transcript.taskId}.json`), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      written += 1;
    }
    return written;
  }

  private sessionPath(id: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid session ID");
    return path.join(this.root, id);
  }

  private metaPath(id: string): string {
    return path.join(this.sessionPath(id), "meta.json");
  }

  private messagesPath(id: string): string {
    return path.join(this.sessionPath(id), "messages.jsonl");
  }

  private todosPath(id: string): string {
    return path.join(this.sessionPath(id), "todos.json");
  }

  private timelinePath(id: string): string {
    return path.join(this.sessionPath(id), "timeline.json");
  }

  /**
   * Timeline 任务树侧文件：与 todos.json 同族，原子写、0600，不混入聊天消息。
   * 读取失败/损坏返回 undefined，由 TimelineService 归一为空视图；写入失败必须冒泡，
   * 让工具调用如实失败，避免 Agent 以为计划已持久化。
   */
  async readTimeline(id: string): Promise<unknown | undefined> {
    try {
      return JSON.parse(await readFile(this.timelinePath(id), "utf8")) as unknown;
    } catch {
      return undefined;
    }
  }

  async writeTimeline(id: string, value: unknown): Promise<void> {
    await ensureDirWithMode(this.sessionPath(id), 0o700);
    await writeUtf8Atomically(this.timelinePath(id), `${JSON.stringify(value)}\n`, { mode: 0o600 });
  }

  /**
   * 任务清单（todo_write 的状态）：会话级、与消息历史分离的侧文件。
   *
   * 与 ledger.json / queue.json 同族：不是聊天消息（append-only 的 messages.jsonl 只存消息，
   * 不许把工具状态伪造成消息），但必须跨重启存活——此前只放在 agent 的内存 Map 里，
   * 服务重启后标签条的「任务清单」chip 与已有进度一起消失。
   */
  async readTodos(id: string): Promise<unknown[] | undefined> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.todosPath(id), "utf8"));
      return Array.isArray(parsed) ? parsed : undefined;
    } catch {
      // 缺失/损坏按「无任务清单」处理：清单一类展示态，不值得让整个会话读失败
      return undefined;
    }
  }

  /** 写入任务清单（原子写，0600）；空表写空文件，语义等同「无清单」。 */
  async writeTodos(id: string, items: readonly unknown[]): Promise<void> {
    await ensureDirWithMode(this.sessionPath(id), 0o700);
    await writeUtf8Atomically(this.todosPath(id), `${JSON.stringify(items)}\n`, { mode: 0o600 });
  }

  private async readMeta(id: string): Promise<SessionMeta> {
    const filePath = this.metaPath(id);
    const info = await stat(filePath);
    const cached = this.metaCache.get(id);
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs && cached.ctimeMs === info.ctimeMs) {
      this.touchMetaCache(id, cached);
      // 深拷贝返回：调用方常就地改写 meta 再经 writeMeta 落盘（appendMessage/
      // updateConfig/setActiveLeaf），缓存条目不得暴露可变引用（消息缓存按只读
      // 语义浅拷贝即可，meta 则会被改写后写回）。
      return structuredClone(cached.meta);
    }
    const meta = JSON.parse(await readFile(filePath, "utf8")) as SessionMeta;
    // 存量迁移（1.10.0 Windows 默认档 Job Object → AppContainer）：旧版本对显式选择
    // jobobject 的会话也按「删字段」存储，无法与默认选择区分；若把缺失解释为新默认
    // appcontainer，会把显式选过兼容档的存量会话静默改判。保守处理：Windows 上缺字段
    // 的存量非本机会话一次性补写 jobobject（保持其创建时的实际隔离档位），用户可显式
    // 切换 AppContainer。1.10.0 起新会话总是显式落盘 sandboxMode，不进入此分支。
    if (process.platform === "win32" && meta.sandboxMode === undefined && meta.kind !== "local") {
      meta.sandboxMode = "jobobject";
      await this.writeMeta(meta);
    }
    // 存指纹对应的深拷贝：返回的是独立解析对象，调用方改写不影响缓存；
    // 本类写入统一走 writeMeta，由其显式失效缓存条目；指纹兜底探测绕过
    // SessionStore 的外部改动。
    this.touchMetaCache(id, { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, meta: structuredClone(meta) });
    return meta;
  }

  /** LRU 接触：移到最新位并逐出超限旧条目（同 touchMessagesCache 纪律）。 */
  private touchMetaCache(id: string, entry: MetaCacheEntry): void {
    this.metaCache.delete(id);
    this.metaCache.set(id, entry);
    while (this.metaCache.size > cacheLimits().metaEntries) this.metaCache.delete(this.metaCache.keys().next().value!);
  }

  /** Safe branch fallback: copy history into a separately selected workspace, never share a writable cwd. */
  async cloneCurrent(id: string, cwd: string, title?: string): Promise<SessionDetail> {
    const source = await this.get(id);
    if (!source) throw new Error("Session not found");
    if (path.resolve(cwd) === source.cwd) throw new Error("A cloned session requires a different workspace directory");
    const meta = await this.create({ cwd, provider: source.provider, model: source.model, title: title ?? `${source.title} (clone)`, ...(source.agentMode ? { agentMode: source.agentMode } : {}), ...(source.sandboxMode ? { sandboxMode: source.sandboxMode } : {}), ...(source.setupScript ? { setupScript: source.setupScript } : {}) });
    if (source.thinking !== undefined || source.effort !== undefined || source.serviceTier !== undefined || source.reasoningMode !== undefined || source.persistentReasoning !== undefined || source.snapshotMode !== undefined || source.shellBackend !== undefined || source.pythonEnv !== undefined || source.nodeEnv !== undefined || source.preset !== undefined || source.persona !== undefined || source.swarmEnabled !== undefined || source.reviewModel !== undefined || source.toolsAllow !== undefined || source.toolsDeny !== undefined) await this.updateConfig(meta.id, { provider: source.provider, model: source.model, ...(source.thinking ? { thinking: source.thinking } : {}), ...(source.effort ? { effort: source.effort } : {}), ...(source.serviceTier ? { serviceTier: source.serviceTier } : {}), ...(source.reasoningMode ? { reasoningMode: source.reasoningMode } : {}), ...(source.persistentReasoning ? { persistentReasoning: true } : {}), ...(source.agentMode ? { agentMode: source.agentMode } : {}), ...(source.snapshotMode ? { snapshotMode: source.snapshotMode } : {}), ...(source.shellBackend ? { shellBackend: source.shellBackend } : {}), ...(source.pythonEnv ? { pythonEnv: source.pythonEnv } : {}), ...(source.nodeEnv ? { nodeEnv: source.nodeEnv } : {}), ...(source.preset ? { preset: source.preset } : source.persona ? { preset: source.persona } : {}), ...(source.swarmEnabled ? { swarmEnabled: true } : {}), ...(source.reviewModel ? { reviewModel: source.reviewModel } : {}), ...(source.toolsAllow?.length ? { toolsAllow: source.toolsAllow } : {}), ...(source.toolsDeny?.length ? { toolsDeny: source.toolsDeny } : {}) });
    for (const message of source.messages) await this.appendMessage(meta.id, message.role, message.content, { ...(message.runId ? { runId: message.runId } : {}), ...(message.turnId ? { turnId: message.turnId } : {}) });
    return (await this.get(meta.id))!;
  }

  /**
   * checkout：仅更新活动叶子（meta-only，不触碰 messages.jsonl，
   * 消息整表缓存的 stat 指纹保持有效）。调用方负责校验 messageId 在树中。
   */
  async setActiveLeaf(id: string, messageId: string): Promise<SessionMeta> {
    // 与 appendMessage/truncateMessages 共用串行链：checkout/retry 与并发追加
    // 同时改 activeLeafId 时，最后一次写回不能覆盖另一条已落盘的消息。
    return serializeByKey(this.appendChains, id, async () => {
      const meta = await this.readMeta(id);
      meta.activeLeafId = messageId;
      meta.updatedAt = monotonicTimestamp();
      await this.writeMeta(meta);
      return meta;
    });
  }

  /**
   * 会话内分支（fork）：同 cwd 新建会话，复制根到 leaf 的活动路径消息
   * （不含 messageId 时到当前活动叶子；对话 only，不带 ledger/快照/artifact），
   * 配置（provider/model/thinking/effort/agentMode/sandboxMode/setupScript/
   * snapshotMode/shellBackend）随 meta 复制。源会话运行中也允许（纯读复制）。
   * 复制经 create+appendMessage 走正常落盘与缓存穿透路径，消息获得新 id，
   * 父链沿路径线性重建，新会话活动叶子落在最后一条复制消息上。
   */
  async fork(id: string, messageId?: string): Promise<SessionDetail> {
    const source = await this.get(id);
    if (!source) throw new Error("Session not found");
    if (messageId !== undefined && !source.messages.some((message) => message.id === messageId)) {
      throw new Error("Message not found");
    }
    const leafId = messageId ?? source.activeLeafId ?? source.messages.at(-1)?.id;
    const activePath = leafId ? activePathMessages(source.messages, leafId) : [];
    const meta = await this.create({ cwd: source.cwd, provider: source.provider, model: source.model, title: `${source.title} (分支)`, ...(source.agentMode ? { agentMode: source.agentMode } : {}), ...(source.sandboxMode ? { sandboxMode: source.sandboxMode } : {}), ...(source.setupScript ? { setupScript: source.setupScript } : {}) });
    if (source.thinking !== undefined || source.effort !== undefined || source.serviceTier !== undefined || source.reasoningMode !== undefined || source.persistentReasoning !== undefined || source.snapshotMode !== undefined || source.shellBackend !== undefined || source.pythonEnv !== undefined || source.nodeEnv !== undefined || source.persona !== undefined || source.swarmEnabled !== undefined || source.reviewModel !== undefined || source.toolsAllow !== undefined || source.toolsDeny !== undefined) await this.updateConfig(meta.id, { provider: source.provider, model: source.model, ...(source.thinking ? { thinking: source.thinking } : {}), ...(source.effort ? { effort: source.effort } : {}), ...(source.serviceTier ? { serviceTier: source.serviceTier } : {}), ...(source.reasoningMode ? { reasoningMode: source.reasoningMode } : {}), ...(source.persistentReasoning ? { persistentReasoning: true } : {}), ...(source.agentMode ? { agentMode: source.agentMode } : {}), ...(source.snapshotMode ? { snapshotMode: source.snapshotMode } : {}), ...(source.shellBackend ? { shellBackend: source.shellBackend } : {}), ...(source.pythonEnv ? { pythonEnv: source.pythonEnv } : {}), ...(source.nodeEnv ? { nodeEnv: source.nodeEnv } : {}), ...(source.persona ? { persona: source.persona } : {}), ...(source.swarmEnabled ? { swarmEnabled: true } : {}), ...(source.reviewModel ? { reviewModel: source.reviewModel } : {}), ...(source.toolsAllow?.length ? { toolsAllow: source.toolsAllow } : {}), ...(source.toolsDeny?.length ? { toolsDeny: source.toolsDeny } : {}) });
    for (const message of activePath) await this.appendMessage(meta.id, message.role, message.content, { ...(message.runId ? { runId: message.runId } : {}), ...(message.turnId ? { turnId: message.turnId } : {}) });
    // Timeline 是会话侧文件（不在 messages.jsonl 内）：分支时复制当前计划，
    // 让新会话能继续同一棵任务树；按消息节点回放历史计划留到后续阶段。
    try {
      await copyFile(this.timelinePath(id), this.timelinePath(meta.id));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    return (await this.get(meta.id))!;
  }

  /**
   * JSONL is append-only, so a process interruption can only normally damage
   * its final record. Keep every valid record and make the recovery state
   * explicit instead of making the complete session disappear from list().
   */
  private async readMessages(id: string): Promise<{ messages: ChatMessage[]; recovery?: NonNullable<SessionMeta["recovery"]> }> {
    const filePath = this.messagesPath(id);
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(filePath);
    } catch (error) {
      if (!isMissing(error)) throw error;
      this.dropMessagesCache(id);
      return { messages: [], recovery: { state: "needs_repair", message: "messages.jsonl is missing" } };
    }
    const cached = this.messagesCache.get(id);
    // 段条目（getActive 的活动段）不命中整表读：穿透重读整表，且不顶替段条目
    //（pinned run 期间段是热路径驻留；整表读是一次性管理面操作，读完即弃）
    if (cached && !cached.segment && cached.size === info.size && cached.mtimeMs === info.mtimeMs && cached.ctimeMs === info.ctimeMs) {
      this.touchMessagesCache(id, cached);
      // 浅拷贝返回：调用方不得改动缓存数组本身（消息对象语义上只读）。
      return { messages: cached.messages.slice(), ...(cached.recovery ? { recovery: cached.recovery } : {}) };
    }
    // 分块扫描 + 逐行解析（不驻留行数组/偏移表）：峰值 = 块缓冲 + 消息对象，取代整份 readFile + split
    const { messages, recovery } = await readAllMessages<ChatMessage>(filePath);
    // 旧线性日志不落盘迁移：读取时补齐父链（与逐行解析等价）
    for (let index = 1; index < messages.length; index += 1) {
      const message = messages[index]!;
      if (!message.parentId) message.parentId = messages[index - 1]!.id;
    }
    if (!cached?.segment) {
      this.touchMessagesCache(id, {
        size: info.size,
        mtimeMs: info.mtimeMs,
        ctimeMs: info.ctimeMs,
        lastAccess: Date.now(),
        weight: info.size * HEAP_BYTES_PER_FILE_BYTE,
        messages,
        ...(recovery ? { recovery } : {}),
      });
    }
    return { messages: messages.slice(), ...(recovery ? { recovery } : {}) };
  }

  /** LRU 接触：移到最新位，先按空闲阈值清扫，再按条数与累计堆字节双重上限逐出旧条目。 */
  private touchMessagesCache(id: string, entry: MessagesCacheEntry): void {
    entry.lastAccess = Date.now();
    this.sweepIdleCaches(entry.lastAccess);
    // dropMessagesCache 内部同步扣 weight 记账（此前此处先手动减一次再 drop，总账越记越负）
    this.dropMessagesCache(id);
    if (!this.pinnedMessages.has(id) && entry.weight > cacheLimits().sessionPerEntryBytes) return;
    this.messagesCache.set(id, entry);
    this.messagesCacheBytes += entry.weight;
    this.evictOverflow();
  }

  /**
   * 条数/总量超限逐出：pinned（活跃 run）条目正常跳过——它们正被每 turn 复用，逐出只会让下轮
   * 重新整表解析。兜底：找不到可逐出的非 pinned 条目、且 pinned 累计已越过
   * PINNED_MESSAGES_TOTAL_BYTES 时，仍逐出 Map 最旧条目（即使它 pinned），
   * 并 warn 一条（每次逐出最多一条）——多大会话并发 run 时这是防 OOM 的最后一道闸。
   */
  private evictOverflow(): void {
    while (
      this.messagesCache.size > cacheLimits().sessionEntries
      || (this.messagesCacheBytes > cacheLimits().sessionTotalBytes && this.messagesCache.size > 1)
    ) {
      let evictable: string | undefined;
      for (const key of this.messagesCache.keys()) {
        if (!this.pinnedMessages.has(key)) {
          evictable = key;
          break;
        }
      }
      if (!evictable) {
        // 剩下的全是 pinned：未越过兜底上限就放弃逐出（活跃 run 优先）
        if (this.messagesCacheBytes <= PINNED_MESSAGES_TOTAL_BYTES) break;
        evictable = this.messagesCache.keys().next().value!;
        console.warn(
          `[session-store] pinned 消息缓存累计 ${Math.round(this.messagesCacheBytes / (1024 * 1024))}MB`
          + ` 超过兜底上限 ${PINNED_MESSAGES_TOTAL_BYTES / (1024 * 1024)}MB：逐出最旧 pinned 缓存`
          + `（该会话本轮 run 的下一轮重新解析，进程不走向 OOM）`,
        );
      }
      this.dropMessagesCache(evictable);
    }
  }

  /** 按当前模式上限立即裁剪整表缓存（模式切换/压缩时调用）；返回逐出条数。 */
  trimCaches(): number {
    const before = this.messagesCache.size;
    this.evictOverflow();
    return before - this.messagesCache.size;
  }

  /** 释放所有非 pinned 的整表缓存（二级内存压缩/诊断用）；活跃 run 的 pinned 条目保留。 */
  clearMessageCaches(): number {
    let evicted = 0;
    for (const id of [...this.messagesCache.keys()]) {
      if (this.pinnedMessages.has(id)) continue;
      this.dropMessagesCache(id);
      evicted += 1;
    }
    return evicted;
  }

  /**
   * 空闲逐出（设置项 sessionCacheIdleMinutes；0 = 不逐出）：释放长时间没被访问的整表缓存，
   * 让「打开过但不再用」的会话不再常驻。索引缓存同一口径（sweepIdleMessageIndexes）。
   * 由惰性清扫（touch 时）与 index.ts 的 60s 定时清扫共同调用。
   */
  sweepIdleCaches(now: number = Date.now()): number {
    let evicted = 0;
    for (const [id, entry] of this.messagesCache) {
      if (this.pinnedMessages.has(id)) continue; // 活跃 run 的会话不参与空闲逐出
      if (!isCacheEntryIdle(entry.lastAccess, now)) continue;
      this.dropMessagesCache(id);
      evicted += 1;
    }
    return evicted;
  }

  /** 会话内所有常驻缓存的空闲清扫（会话整表 + 消息文件字节索引）。 */
  sweepIdleCachesAndIndexes(now: number = Date.now()): number {
    return this.sweepIdleCaches(now) + sweepIdleMessageIndexes(now);
  }

  /** 失效该会话的整表缓存；权重记账必须与 Map 同步，故统一走这里。 */
  private dropMessagesCache(id: string): void {
    const entry = this.messagesCache.get(id);
    if (!entry) return;
    this.messagesCacheBytes -= entry.weight;
    this.messagesCache.delete(id);
  }

  /**
   * appendMessage 后的缓存穿透：仅当文件尺寸恰好增长本次追加字节数时才增量
   * push（任何并发/外部写入导致的尺寸不符都降级为整表失效，下次读取重建）。
   * recovery 状态不做增量（损坏尾行被追加后性质变化），直接失效。
   */
  private async noteAppendedMessage(id: string, message: ChatMessage, appendedBytes: number): Promise<void> {
    const cached = this.messagesCache.get(id);
    if (!cached) return;
    if (cached.recovery) {
      this.dropMessagesCache(id);
      return;
    }
    try {
      const info = await stat(this.messagesPath(id));
      if (info.size !== cached.size + appendedBytes) {
        this.dropMessagesCache(id);
        return;
      }
      cached.messages.push(message);
      // 不原地改写 cached 的 size/weight/指纹：touchMessagesCache 先按旧 weight 冲账，
      // 原地改写会让 drop 扣掉新值（入账的是旧值），总账越记越负。改为传入更新后的新条目。
      this.touchMessagesCache(id, {
        ...cached,
        size: info.size,
        // 权重按堆字节口径整份重算（追加穿透同样受单会话/累计上限裁决，超额即逐出）
        weight: info.size * HEAP_BYTES_PER_FILE_BYTE,
        mtimeMs: info.mtimeMs,
        ctimeMs: info.ctimeMs,
      });
    } catch {
      this.dropMessagesCache(id);
    }
  }

  /**
   * 追加前的尾行修复：messages.jsonl 只允许有一条「可能是损坏的」尾记录。
   * 若把新记录追加到一条无法解析的损坏尾记录之后，坏行就变成中间行——之后每次读取
   * 都升格 needs_repair 且永久残留（再没有写入点能自愈它）。
   *
   * 这里在写入前把无法解析的尾部字节原子截掉：截掉的是崩溃/中断留下的残缺字节，
   * 属修复而非篡改历史（append-only 语义约束的是已落盘的完整记录；合法回退仍走
   * truncateMessages）。判定来源两处：
   * - 内存缓存已标记 recovered（本进程读到过损坏尾行）；
   * - 文件末字节不是换行：被中断的 append 必然停在行中（\n 是记录的最后一个字节），
   *   此时再读一次末记录分类：无法解析 → 截掉；可解析但缺终止换行（崩在写 \n 之前）
   *   → 只补一个换行，不丢内容（否则新消息会与上一条记录拼成一行）。
   * 正常文件总是以 \n 结尾，该分支只多一次 stat + 1 字节读，不扫尾窗口。
   */
  private async repairCorruptTail(id: string): Promise<void> {
    const filePath = this.messagesPath(id);
    const cachedCorrupt = this.messagesCache.get(id)?.recovery?.state === "recovered";
    if (!cachedCorrupt) {
      const info = await stat(filePath).catch(() => undefined);
      if (!info || info.size === 0) return;
      const handle = await open(filePath, "r");
      try {
        const lastByte = Buffer.allocUnsafe(1);
        const { bytesRead } = await handle.read(lastByte, 0, 1, info.size - 1);
        if (bytesRead === 1 && lastByte[0] === 0x0a) return;
      } finally {
        await handle.close();
      }
    }
    // 读取失败（文件缺失/并发变动）按「无损坏」处理：不阻断追加，保持既有行为
    const last = await readLastRecordRange(filePath).catch(() => undefined);
    if (!last) return;
    let parseable = true;
    try {
      JSON.parse(last.text);
    } catch {
      parseable = false;
    }
    if (parseable) {
      // 记录完整、只是缺终止换行：补一个换行即可（不算改写历史）
      if (!last.terminated) await appendFile(filePath, "\n", "utf8");
      return;
    }
    // 损坏尾记录：截到该记录起始偏移（字节 shrink，单次 truncate 系统调用；
    // 不重写整表，避免大历史全量搬运）
    await truncate(filePath, last.start);
    this.dropMessagesCache(id);
    invalidateMessageIndex(filePath);
  }

  private async writeMeta(meta: SessionMeta): Promise<void> {
    const target = this.metaPath(meta.id);
    // 紧凑序列化：meta.json 只被机器读取；读取侧 JSON.parse 兼容存量美化格式。
    await writeUtf8Atomically(target, `${JSON.stringify(meta)}\n`, { mode: 0o600 });
    // 显式失效：meta.json 字段定长（uuid/ISO 时间戳），同尺寸原子写在同毫秒内
    // 落地时 size+mtime+ctime 指纹可能不变（Windows ctime 还是创建时间），
    // 若只靠指纹自动失配会误命中陈旧缓存（activeLeafId 落后）——写入侧必须主动删除。
    this.metaCache.delete(meta.id);
  }
}

/** 消息整表序列化为 JSONL 文本（每条一行，含终止换行；空表为空串）。整表重写的唯一序列化入口。 */
function serializeMessagesJsonl(messages: readonly ChatMessage[]): string {
  return messages.map((message) => JSON.stringify(message)).join("\n") + (messages.length ? "\n" : "");
}
