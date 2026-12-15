import { randomUUID } from "node:crypto";
import { appendFile, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { writeUtf8Atomically } from "../atomic-file.js";
import { chmodPrivate, ensureDirWithMode, isMissing } from "../fs-utils.js";
import { monotonicTimestamp } from "../monotonic-clock.js";
import { activePathMessages } from "../sessions/session-tree.js";
import { deriveTitleFromMessages, mapWithConcurrency, serializeByKey, titleFromContent } from "../sessions/store-utils.js";
import { readAllMessages, readMessageAncestorIds, readMessagesBefore, readMessagesByIds, readMessagesHead, readMessagesTail, sweepIdleMessageIndexes } from "../sessions/message-reader.js";
import { isCacheEntryIdle } from "../cache-policy.js";
import type { ChatMessage, MessageContent } from "../sessions/types.js";
import type { ChatSessionMeta, ChatShare } from "./chat-types.js";
import { cacheLimits } from "../cache-limits.js";

/** 新会话默认标题（首条用户文本消息到达后自动派生替换）。 */
const DEFAULT_TITLE = "New chat";

/** 派生标题时的头部有界读取条数：首条用户文本消息几乎总在头几条里。 */
const DERIVED_TITLE_HEAD_LIMIT = 50;

/** readMessages 整表缓存条数上限（与 SessionStore/message-reader 同一 LRU 纪律）。 */
/** 单个会话整表缓存的驻留上限：超过就不缓存。 */
/** 文件字节 → 堆字节的换算系数（实测 3.11×，向下取整到 3）。 */
const HEAP_BYTES_PER_FILE_BYTE = 3;
/** 所有会话整表缓存的累计上限。 */

/**
 * 单会话消息整表缓存：size+mtime+ctime 指纹校验（同 SessionStore.messagesCache），
 * 命中时免去整份 messages.jsonl 的 read+全量 JSON.parse（chat 消息可内嵌大 base64 图）。
 * appendMessage 追加穿透（尺寸吻合才增量，否则失效），会话删除一律失效。
 */
interface MessagesCacheEntry {
  size: number;
  /** 最近一次写入/命中时间：空闲逐出用（cache-policy.ts 的 sessionCacheIdleMinutes） */
  lastAccess: number;
  mtimeMs: number;
  ctimeMs: number;
  /** 驻留权重：按 messages.jsonl 字节估算（chat 消息常内嵌大 base64 图）。 */
  weight: number;
  messages: ChatMessage[];
}

/** 分支会话的活动路径 id 缓存（按文件指纹 + activeLeaf 校验；只存 id，不额外持有消息对象）。 */
interface ActivePathCacheEntry {
  leafId: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  lastAccess: number;
  ids: string[];
}

/**
 * 聊天会话存储：<dataDir>/chat-sessions/<uuid>/{meta.json, messages.jsonl}。
 * 简化版 SessionStore：无沙盒/账本/恢复标记，保留原子写、NDJSON 串行追加
 * 与消息树（parentId + activeLeafId）语义；树遍历直接复用 sessions 的
 * activePathMessages，branch/fork/checkout/retry 与 agent 会话同款。
 */
export class ChatSessionStore {
  /** 按会话 id 的 LRU 消息整表缓存；chat-runner 每条用户消息不再整份重解析。 */
  private readonly messagesCache = new Map<string, MessagesCacheEntry>();

  /** messagesCache 的累计权重（与逐出纪律同步维护）。 */
  private messagesCacheBytes = 0;

  /** 分支会话活动路径 id 缓存：避免每次向前分页都整表解析旧分支。 */
  private readonly activePathCaches = new Map<string, ActivePathCacheEntry>();

  /** appendMessage 的每会话串行化链：并发追加大消息时底层多次 write 可能交织坏行。 */
  private readonly appendChains = new Map<string, Promise<void>>();

  constructor(private readonly dataDir: string) {}

  private get root(): string {
    return path.join(this.dataDir, "chat-sessions");
  }

  async initialize(): Promise<void> {
    // chat-sessions 根目录含会话内容：POSIX 收紧为 0700（Windows no-op）
    await ensureDirWithMode(this.root, 0o700);
  }

  async list(): Promise<ChatSessionMeta[]> {
    await this.initialize();
    const entries = await readdir(this.root, { withFileTypes: true });
    const directories = entries.filter((entry) => entry.isDirectory());
    const sessions = await mapWithConcurrency(directories, 32, async (entry) => {
      try {
        return await this.readMeta(entry.name);
      } catch {
        return undefined;
      }
    });
    return sessions
      .filter((session): session is ChatSessionMeta => session !== undefined)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async get(id: string): Promise<ChatSessionMeta | undefined> {
    try {
      return await this.readMeta(id);
    } catch (error) {
      if (isMissing(error)) return undefined;
      // 单个损坏的 meta 不应把列表/详情接口变成 500；记录后按不存在处理。
      process.stderr.write(`[chat] 读取会话 ${id} 失败：${error instanceof Error ? error.message : String(error)}\n`);
      return undefined;
    }
  }

  async create(init: {
    provider: string;
    model: string;
    title?: string;
    cwd?: string;
    systemPrompt?: string;
    assistantId?: string;
    enabledTools?: string[];
    sandboxEnabled?: boolean;
    temperature?: number;
  }): Promise<ChatSessionMeta> {
    const now = monotonicTimestamp();
    const meta: ChatSessionMeta = {
      id: randomUUID(),
      title: init.title ?? DEFAULT_TITLE,
      createdAt: now,
      updatedAt: now,
      provider: init.provider,
      model: init.model,
      ...(init.systemPrompt ? { systemPrompt: init.systemPrompt } : {}),
      ...(init.assistantId ? { assistantId: init.assistantId } : {}),
      ...(init.enabledTools ? { enabledTools: init.enabledTools } : {}),
      ...(init.sandboxEnabled !== undefined ? { sandboxEnabled: init.sandboxEnabled } : {}),
      ...(init.temperature !== undefined ? { temperature: init.temperature } : {}),
      ...(init.cwd ? { cwd: path.resolve(init.cwd) } : {}),
      branched: false,
    };
    await ensureDirWithMode(this.sessionPath(meta.id), 0o700);
    await this.writeMeta(meta);
    await writeFile(this.messagesPath(meta.id), "", { encoding: "utf8", flag: "wx", mode: 0o600 });
    await chmodPrivate(this.messagesPath(meta.id), 0o600);
    return meta;
  }

  async rename(id: string, title: string): Promise<ChatSessionMeta> {
    const meta = await this.readMeta(id);
    meta.title = title.trim() || await this.deriveTitle(id);
    // 纯展示属性：不更新 updatedAt，避免重命名改变列表排序（与 session-store 同款纪律）
    await this.writeMeta(meta);
    return meta;
  }

  async delete(id: string): Promise<void> {
    this.dropMessagesCache(id);
    this.activePathCaches.delete(id);
    await rm(this.sessionPath(id), { recursive: true, force: true });
  }

  async appendMessage(
    id: string,
    role: "user" | "assistant" | "tool",
    content: MessageContent[],
    lineage?: { parentId?: string; runId?: string; turnId?: string },
  ): Promise<ChatMessage> {
    return serializeByKey(this.appendChains, id, () => this.appendMessageSerialized(id, role, content, lineage));
  }

  private async appendMessageSerialized(
    id: string,
    role: "user" | "assistant" | "tool",
    content: MessageContent[],
    lineage?: { parentId?: string; runId?: string; turnId?: string },
  ): Promise<ChatMessage> {
    const meta = await this.readMeta(id);
    const existing = meta.activeLeafId ? undefined : await this.readMessages(id);
    const parentId = lineage?.parentId ?? meta.activeLeafId ?? existing?.at(-1)?.id;
    const now = new Date().toISOString();
    const message: ChatMessage = {
      id: randomUUID(),
      role,
      content,
      createdAt: now,
      ...(parentId ? { parentId } : {}),
      ...(lineage?.runId ? { runId: lineage.runId } : {}),
      ...(lineage?.turnId ? { turnId: lineage.turnId } : {}),
    };
    const appendedLine = `${JSON.stringify(message)}\n`;
    await appendFile(this.messagesPath(id), appendedLine, "utf8");
    this.activePathCaches.delete(id);
    await this.noteAppendedMessage(id, message, Buffer.byteLength(appendedLine, "utf8"));
    meta.updatedAt = now;
    meta.activeLeafId = message.id;
    if (!meta.rootId) meta.rootId = message.id;
    // 首条用户文本消息派生标题（前 80 字符，与 session-store 一致）；
    // 空文本块（纯图片消息偶发携带）不派生，保持默认标题
    if (meta.title === DEFAULT_TITLE && role === "user") {
      const derived = titleFromContent(content);
      if (derived) meta.title = derived;
    }
    await this.writeMeta(meta);
    return message;
  }

  /** 整表读取 messages.jsonl；损坏行静默跳过（简化处理，不上报恢复状态）。 */
  async getMessages(id: string): Promise<ChatMessage[]> {
    return this.readMessages(id);
  }

  /** 当前活动分支（根→activeLeaf）；旧分支仍保留在 JSONL，但不混入对话视图。 */
  async getActiveMessages(id: string): Promise<ChatMessage[]> {
    const [meta, messages] = await Promise.all([this.readMeta(id), this.readMessages(id)]);
    return activePathMessages(messages, meta.activeLeafId);
  }

  /** 活动分支的尾部/向前分页；beforeId 不在当前分支时返回空页，避免跨分支串联。 */
  async getActiveMessagesPage(id: string, limit: number, beforeId?: string): Promise<{ messages: ChatMessage[]; hasMore: boolean }> {
    const meta = await this.readMeta(id);
    const file = this.messagesPath(id);
    // 新建会话在首次 checkout/retry 之前是单条线性路径：直接走字节索引分页，
    // 不再为了取一页而解析整份 messages.jsonl。
    if (meta.branched === false) {
      const page = beforeId === undefined
        ? await readMessagesTail<ChatMessage>(file, limit)
        : await readMessagesBefore<ChatMessage>(file, beforeId, limit);
      return { messages: page.messages, hasMore: page.hasMore };
    }
    // 分支会话只沿 parentId 读取活动链：旧分支留在 JSONL，但不参与分页。
    // 活动链 id 缓存按文件指纹失效；缓存不可用（旧日志缺 rootId/父链断裂）时回退整表投影。
    if (meta.branched === true && meta.rootId !== undefined && meta.activeLeafId !== undefined) {
      const ids = await this.activePathIds(id, meta.rootId, meta.activeLeafId);
      if (ids !== undefined) {
        const end = beforeId === undefined ? ids.length : ids.indexOf(beforeId);
        if (end < 0) return { messages: [], hasMore: false };
        const start = Math.max(0, end - limit);
        const pageIds = ids.slice(start, end);
        const messages = await readMessagesByIds<ChatMessage>(file, pageIds);
        if (messages !== undefined && messages.length === pageIds.length) {
          return { messages, hasMore: start > 0 };
        }
      }
    }
    const messages = await this.getActiveMessages(id);
    const end = beforeId === undefined ? messages.length : messages.findIndex((message) => message.id === beforeId);
    if (end < 0) return { messages: [], hasMore: false };
    const start = Math.max(0, end - limit);
    return { messages: messages.slice(start, end), hasMore: start > 0 };
  }

  /** 活动链 id（root→leaf）缓存；文件变化/会话切换时按指纹重建。 */
  private async activePathIds(id: string, rootId: string, leafId: string): Promise<string[] | undefined> {
    const file = this.messagesPath(id);
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(file);
    } catch (error) {
      if (!isMissing(error)) throw error;
      return undefined;
    }
    const cached = this.activePathCaches.get(id);
    if (cached && cached.leafId === leafId && cached.size === info.size
      && cached.mtimeMs === info.mtimeMs && cached.ctimeMs === info.ctimeMs) {
      cached.lastAccess = Date.now();
      this.activePathCaches.delete(id);
      this.activePathCaches.set(id, cached);
      return cached.ids;
    }
    const chain = await readMessageAncestorIds(file, leafId, rootId);
    if (!chain.leafFound || !chain.complete || chain.ids[0] !== rootId) return undefined;
    this.activePathCaches.set(id, {
      leafId,
      size: info.size,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      lastAccess: Date.now(),
      ids: chain.ids,
    });
    while (this.activePathCaches.size > cacheLimits().chatEntries) {
      this.activePathCaches.delete(this.activePathCaches.keys().next().value!);
    }
    return chain.ids;
  }


  /** patch.share 显式传 undefined 表示撤销分享（删除该键而非落盘 undefined）。 */
  async updateMeta(id: string, patch: Partial<Omit<ChatSessionMeta, "share">> & { share?: ChatShare | undefined }): Promise<ChatSessionMeta> {
    const meta = await this.readMeta(id);
    const { share, ...rest } = patch;
    const next: ChatSessionMeta = { ...meta, ...rest, id, updatedAt: new Date().toISOString() };
    if (share) next.share = share;
    else if ("share" in patch) delete next.share;
    await this.writeMeta(next);
    return next;
  }

  /** 分支：复制当前活动路径到新会话（等价于从活动叶子 fork）。 */
  async branch(id: string): Promise<ChatSessionMeta> {
    return this.fork(id);
  }

  /**
   * fork：从指定消息（缺省当前活动叶子）复制根→leaf 的活动路径到新会话，
   * 消息获得新 id，父链沿路径线性重建，新会话活动叶子落在最后一条复制消息上。
   */
  async fork(id: string, messageId?: string): Promise<ChatSessionMeta> {
    const source = await this.get(id);
    if (!source) throw new Error("Session not found");
    const messages = await this.readMessages(id);
    if (messageId !== undefined && !messages.some((message) => message.id === messageId)) {
      throw new Error("Message not found");
    }
    const leafId = messageId ?? source.activeLeafId ?? messages.at(-1)?.id;
    const activePath = leafId ? activePathMessages(messages, leafId) : [];
    const meta = await this.create({
      provider: source.provider,
      model: source.model,
      title: `${source.title} (分支)`,
      ...(source.cwd ? { cwd: source.cwd } : {}),
    });
    for (const message of activePath) {
      await this.appendMessage(meta.id, message.role, message.content, {
        ...(message.runId ? { runId: message.runId } : {}),
        ...(message.turnId ? { turnId: message.turnId } : {}),
      });
    }
    return (await this.get(meta.id))!;
  }

  /** checkout：切换活动叶子（meta-only，不触碰 messages.jsonl）；messageId 必须存在。 */
  async checkout(id: string, messageId: string): Promise<ChatSessionMeta> {
    const messages = await this.readMessages(id);
    if (!messages.some((message) => message.id === messageId)) throw new Error("Message not found");
    const meta = await this.readMeta(id);
    meta.activeLeafId = messageId;
    meta.branched = true;
    meta.updatedAt = new Date().toISOString();
    this.activePathCaches.delete(id);
    await this.writeMeta(meta);
    return meta;
  }

  /**
   * retry：回溯到指定用户消息的父消息（活动叶子设为其 parentId），
   * 下一次 appendMessage 即从该点长出新分支，旧分支消息保留在 JSONL 中。
   */
  async retry(id: string, messageId: string): Promise<ChatSessionMeta> {
    const messages = await this.readMessages(id);
    const target = messages.find((message) => message.id === messageId);
    if (!target) throw new Error("Message not found");
    if (target.role !== "user") throw new Error("Can only retry from a user message");
    const meta = await this.readMeta(id);
    if (target.parentId) meta.activeLeafId = target.parentId;
    else delete meta.activeLeafId;
    meta.branched = true;
    meta.updatedAt = new Date().toISOString();
    this.activePathCaches.delete(id);
    await this.writeMeta(meta);
    return meta;
  }

  /** 派生标题：首条非空用户文本消息的前 80 字符；无消息时回退默认标题。 */
  private async deriveTitle(id: string): Promise<string> {
    // 标题只取决于首条用户文本消息：先有界读头部（大历史不整表解析、不建索引），
    // 头部没有可用文本时（极少：前若干条都是非用户消息/附件）才退回整表读。
    const head = await readMessagesHead<ChatMessage>(this.messagesPath(id), DERIVED_TITLE_HEAD_LIMIT);
    const derived = deriveTitleFromMessages(head, "");
    if (derived) return derived;
    const messages = await this.readMessages(id);
    return deriveTitleFromMessages(messages, DEFAULT_TITLE);
  }

  private async readMessages(id: string): Promise<ChatMessage[]> {
    const filePath = this.messagesPath(id);
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(filePath);
    } catch (error) {
      if (!isMissing(error)) throw error;
      this.dropMessagesCache(id);
      return [];
    }
    const cached = this.messagesCache.get(id);
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs && cached.ctimeMs === info.ctimeMs) {
      this.touchMessagesCache(id, cached);
      // 浅拷贝返回：调用方不得改动缓存数组本身（消息对象语义上只读）
      return cached.messages.slice();
    }
    // 分块扫描 + 逐行解析（不驻留行数组/偏移表）：峰值 = 块缓冲 + 消息对象
    const { messages } = await readAllMessages<ChatMessage>(filePath);
    // 旧线性日志不落盘迁移；读取时补齐父链
    for (let index = 1; index < messages.length; index += 1) {
      const message = messages[index]!;
      if (!message.parentId) message.parentId = messages[index - 1]!.id;
    }
    this.touchMessagesCache(id, { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, lastAccess: Date.now(), weight: info.size * HEAP_BYTES_PER_FILE_BYTE, messages });
    return messages.slice();
  }

  /** LRU 接触：移到最新位，先按空闲阈值清扫，再按条数与累计堆字节双重上限逐出旧条目（与 SessionStore 同一纪律）。 */
  private touchMessagesCache(id: string, entry: MessagesCacheEntry): void {
    entry.lastAccess = Date.now();
    this.sweepIdleCaches(entry.lastAccess);
    // dropMessagesCache 内部同步扣 weight 记账；此处不能再手动减一次，否则累计字节会变负、上限失效。
    this.dropMessagesCache(id);
    if (entry.weight > cacheLimits().chatPerEntryBytes) return;
    this.messagesCache.set(id, entry);
    this.messagesCacheBytes += entry.weight;
    while (
      this.messagesCache.size > cacheLimits().chatEntries
      || (this.messagesCacheBytes > cacheLimits().chatTotalBytes && this.messagesCache.size > 1)
    ) {
      this.dropMessagesCache(this.messagesCache.keys().next().value!);
    }
  }

  /** 整表缓存规模（测试/诊断）：条目数与累计估算堆字节。 */
  messagesCacheStats(): { entries: number; bytes: number } {
    return { entries: this.messagesCache.size, bytes: this.messagesCacheBytes };
  }

  /** 释放全部整表缓存（二级内存压缩/诊断用）；下一次读取自动重建。 */
  clearMessageCaches(): number {
    const evicted = this.messagesCache.size;
    this.messagesCache.clear();
    this.messagesCacheBytes = 0;
    this.activePathCaches.clear();
    return evicted;
  }

  /** 按当前模式上限立即裁剪整表缓存；返回逐出条数。 */
  trimCaches(): number {
    let evicted = 0;
    while (
      this.messagesCache.size > cacheLimits().chatEntries
      || (this.messagesCacheBytes > cacheLimits().chatTotalBytes && this.messagesCache.size > 1)
    ) {
      this.dropMessagesCache(this.messagesCache.keys().next().value!);
      evicted++;
    }
    while (this.activePathCaches.size > cacheLimits().chatEntries) {
      this.activePathCaches.delete(this.activePathCaches.keys().next().value!);
      evicted++;
    }
    return evicted;
  }

  /**
   * 空闲逐出（设置项 sessionCacheIdleMinutes；0 = 不逐出）：与 SessionStore 同一口径，
   * 见 sessions/session-store.ts 的说明。
   */
  sweepIdleCaches(now: number = Date.now()): number {
    let evicted = 0;
    for (const [id, entry] of this.messagesCache) {
      if (!isCacheEntryIdle(entry.lastAccess, now)) continue;
      this.dropMessagesCache(id);
      evicted += 1;
    }
    for (const [id, entry] of this.activePathCaches) {
      if (!isCacheEntryIdle(entry.lastAccess, now)) continue;
      this.activePathCaches.delete(id);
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
   */
  private async noteAppendedMessage(id: string, message: ChatMessage, appendedBytes: number): Promise<void> {
    const cached = this.messagesCache.get(id);
    if (!cached) return;
    try {
      const info = await stat(this.messagesPath(id));
      if (info.size !== cached.size + appendedBytes) {
        this.dropMessagesCache(id);
        return;
      }
      cached.messages.push(message);
      // 不原地改写 cached 的 size/weight/指纹：touchMessagesCache 先按旧 weight 冲账，
      // 原地改写会让 drop 扣掉新值（入账的是旧值），总账越记越负。传更新后的新条目。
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

  /** 会话目录（聊天工具的文件读写根与 python 工作目录）。 */
  sessionDir(id: string): string {
    return this.sessionPath(id);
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

  private async readMeta(id: string): Promise<ChatSessionMeta> {
    return JSON.parse(await readFile(this.metaPath(id), "utf8")) as ChatSessionMeta;
  }

  private async writeMeta(meta: ChatSessionMeta): Promise<void> {
    await writeUtf8Atomically(this.metaPath(meta.id), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
  }
}
