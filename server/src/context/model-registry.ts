import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { writeUtf8Atomically } from "../atomic-file.js";
import { getUserAgent } from "../user-agent.js";
import { fetchFollowingRedirects, readJsonLimited, withTimeout } from "../http-utils.js";
import { assertPublicHostname, assertSafeWebUrl, safeFetch, type LookupAll } from "../net-guard.js";
import { normalizeGeminiBaseURL } from "../providers/gemini-request.js";
import type { ChatInterfaceType } from "../providers/interface-types.js";
import { lookupModelMetadata, type ModelMetadata } from "./model-metadata.js";
import {
  getModelProfile,
  type EffortLevel,
  type ModelCapabilities,
  type ModelModality,
  type ModelProfile,
  type ReasoningMode,
  type ThinkingMode,
  type ThinkingStyle,
} from "./model-profile.js";

/** 模型目录响应上限：目录 JSON 通常数十 KB，8 MiB 防止失控端点打爆内存。 */
const MAX_CATALOG_RESPONSE_BYTES = 8 * 1024 * 1024;

type ModelSource = "builtin" | "api" | "synced" | "manual";

export interface CatalogModel extends ModelProfile {
  source: ModelSource;
  displayName?: string;
}

interface ModelCredentials {
  providers: ModelProviderCredentials[];
}

export interface ModelProviderCredentials {
  provider: string;
  interfaceType: ChatInterfaceType;
  apiKey?: string;
  baseURL?: string;
}

export interface RefreshReport {
  added: number;
  total: number;
  errors: string[];
}

interface CatalogSyncOptions {
  /** Override the registry fetch implementation, primarily for tests. */
  fetchImpl?: typeof fetch;
  /** Request timeout in milliseconds. Defaults to 15 seconds. */
  timeoutMs?: number;
}

type CatalogSyncResult =
  | { ok: true; count: number; updatedAt: string }
  | { ok: false; error: string };

/** Metadata for the last successfully persisted remote catalog. */
interface CatalogSyncStatus {
  count: number;
  updatedAt?: string;
}

interface ModelRegistryOptions {
  snapshotPath: string;
  manualPath: string;
  /** Persistent remote catalog. Defaults to a sibling `models.synced.json` file. */
  syncedSnapshotPath?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  onUpdated?: () => void;
  /** DNS 解析注入（测试用）；缺省走真实 dns.lookup。 */
  lookupImpl?: LookupAll;
}

interface SnapshotFile {
  version: number;
  updatedAt: string;
  models: CatalogModel[];
}

const ANTHROPIC_MODELS_URL = "https://api.anthropic.com";
const MODEL_MODALITIES: readonly ModelModality[] = ["text", "image", "video", "audio"];
const THINKING_MODES: readonly ThinkingMode[] = ["adaptive", "enabled", "disabled"];
const EFFORT_LEVELS: readonly EffortLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const THINKING_STYLES: readonly ThinkingStyle[] = ["thinking", "enable_thinking", "effort_only", "fixed", "extended", "adaptive"];
const REASONING_MODES: readonly ReasoningMode[] = ["standard", "pro"];
/** service tier 允许自定义字符串；限长并拒绝空白，避免持久化垃圾。 */
const SERVICE_TIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const ISO_8601_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function modelKey(provider: string, id: string): string {
  return `${provider}\u0000${id}`;
}

async function readJsonFile(filePath: string): Promise<SnapshotFile | undefined> {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as SnapshotFile;
    if (!parsed || !Array.isArray(parsed.models)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

async function writeJsonAtomic(filePath: string, value: SnapshotFile): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeUtf8Atomically(filePath, JSON.stringify(value, null, 2));
}

function cloneCapabilities(capabilities: ModelCapabilities): ModelCapabilities {
  return {
    ...capabilities,
    modalities: [...capabilities.modalities],
    thinking: [...capabilities.thinking],
    effort: [...capabilities.effort],
    ...(capabilities.serviceTiers ? { serviceTiers: [...capabilities.serviceTiers] } : {}),
    ...(capabilities.reasoningModes ? { reasoningModes: [...capabilities.reasoningModes] } : {}),
    ...(capabilities.decision !== undefined ? { decision: capabilities.decision } : {}),
  };
}

function filterKnownValues<T extends string>(value: unknown, fallback: readonly T[], allowed: readonly T[]): T[] {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((item): item is T => typeof item === "string" && (allowed as readonly string[]).includes(item));
}

/** Saved catalogs predate imageOutput; make capabilities total and bounded at the persistence boundary. */
function normalizeCatalogModel(model: CatalogModel, source: ModelSource): CatalogModel {
  const fallback = lookupModelMetadata(model.id).capabilities;
  const raw = model.capabilities as Partial<ModelCapabilities> | undefined;
  // 旧持久化目录可能带已废弃的 maxOutput 字段：读取时静默丢弃，保存时不再回写。
  const { maxOutput: _legacyMaxOutput, ...withoutLegacy } = model as CatalogModel & { maxOutput?: unknown };
  return {
    ...withoutLegacy,
    source,
    capabilities: {
      modalities: filterKnownValues(raw?.modalities, fallback.modalities, MODEL_MODALITIES),
      imageOutput: typeof raw?.imageOutput === "boolean" ? raw.imageOutput : fallback.imageOutput,
      thinking: filterKnownValues(raw?.thinking, fallback.thinking, THINKING_MODES),
      effort: filterKnownValues(raw?.effort, fallback.effort, EFFORT_LEVELS),
      tools: typeof raw?.tools === "boolean" ? raw.tools : fallback.tools,
      ...materializeReasoningContent(raw?.reasoningContent, fallback.reasoningContent),
      ...materializeResponsesEncryptedReplay(raw?.responsesEncryptedReplay, fallback.responsesEncryptedReplay),
      ...materializeThinkingStyle(raw?.thinkingStyle, fallback.thinkingStyle),
      ...materializeServiceTiers(raw?.serviceTiers, fallback.serviceTiers),
      ...materializeReasoningModes(raw?.reasoningModes, fallback.reasoningModes),
      ...materializeOptionalBoolean("persistentReasoning", raw?.persistentReasoning, fallback.persistentReasoning),
      ...materializeOptionalBoolean("background", raw?.background, fallback.background),
      ...(typeof raw?.decision === "boolean" ? { decision: raw.decision } : fallback.decision !== undefined ? { decision: fallback.decision } : {}),
    },
  };
}

/** service tier 列表：声明优先、缺省回落元数据；空数组 = 用户主动清空，非字符串项忽略。 */
function materializeServiceTiers(value: unknown, fallback: readonly string[] | undefined): { serviceTiers?: string[] } {
  if (value === null) return {};
  const source = Array.isArray(value) ? value : fallback;
  if (!source) return {};
  const result: string[] = [];
  for (const item of source) {
    if (typeof item !== "string") continue;
    const tier = item.trim();
    if (!SERVICE_TIER.test(tier) || result.includes(tier)) continue;
    result.push(tier);
    if (result.length >= 16) break;
  }
  return { serviceTiers: result };
}

/** reasoning.mode 列表：只接受 standard/pro；空数组 = 用户主动清空。 */
function materializeReasoningModes(value: unknown, fallback: readonly ReasoningMode[] | undefined): { reasoningModes?: ReasoningMode[] } {
  if (value === null) return {};
  const source = Array.isArray(value) ? value : fallback;
  if (!source) return {};
  return { reasoningModes: source.filter((item): item is ReasoningMode => typeof item === "string" && (REASONING_MODES as readonly string[]).includes(item)) };
}

function materializeOptionalBoolean<K extends "persistentReasoning" | "background">(key: K, value: unknown, fallback: boolean | undefined): Partial<Record<K, boolean>> {
  const merged = typeof value === "boolean" ? value : fallback;
  return typeof merged === "boolean" ? { [key]: merged } as Partial<Record<K, boolean>> : {};
}

/** 声明优先、缺省回落元数据默认；显式空串 = 用户主动清除声明（不回落内置默认）；非法值忽略。 */
function materializeThinkingStyle(value: unknown, fallback: ThinkingStyle | undefined): { thinkingStyle?: ThinkingStyle } {
  if (value === "" || value === null) return {};
  const merged = typeof value === "string" && (THINKING_STYLES as readonly string[]).includes(value)
    ? value as ThinkingStyle
    : fallback;
  return merged ? { thinkingStyle: merged } : {};
}

/** 声明优先、缺省回落元数据默认；两者皆非布尔时省略该键（exactOptionalPropertyTypes）。 */
function materializeReasoningContent(value: unknown, fallback: boolean | undefined): { reasoningContent?: boolean } {
  const merged = typeof value === "boolean" ? value : fallback;
  return typeof merged === "boolean" ? { reasoningContent: merged } : {};
}

/** 声明优先、缺省回落元数据默认；两者皆非布尔时省略该键（exactOptionalPropertyTypes）。 */
function materializeResponsesEncryptedReplay(value: unknown, fallback: boolean | undefined): { responsesEncryptedReplay?: boolean } {
  const merged = typeof value === "boolean" ? value : fallback;
  return typeof merged === "boolean" ? { responsesEncryptedReplay: merged } : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`Invalid catalog ${field}`);
  return value;
}

function optionalPositiveInteger(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid catalog ${field}`);
  return value;
}

function strictKnownValues<T extends string>(value: unknown, field: string, fallback: readonly T[], allowed: readonly T[]): T[] {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value)) throw new Error(`Invalid catalog capabilities.${field}`);
  const normalized: T[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !(allowed as readonly string[]).includes(item)) {
      throw new Error(`Invalid catalog capabilities.${field}`);
    }
    if (!normalized.includes(item as T)) normalized.push(item as T);
  }
  return normalized;
}

function normalizeSyncedCapabilities(value: unknown, fallback: ModelCapabilities): ModelCapabilities {
  if (value === undefined) return cloneCapabilities(fallback);
  if (!isRecord(value)) throw new Error("Invalid catalog capabilities");
  if (value.imageOutput !== undefined && typeof value.imageOutput !== "boolean") {
    throw new Error("Invalid catalog capabilities.imageOutput");
  }
  if (value.tools !== undefined && typeof value.tools !== "boolean") {
    throw new Error("Invalid catalog capabilities.tools");
  }
  if (value.reasoningContent !== undefined && typeof value.reasoningContent !== "boolean") {
    throw new Error("Invalid catalog capabilities.reasoningContent");
  }
  if (value.responsesEncryptedReplay !== undefined && typeof value.responsesEncryptedReplay !== "boolean") {
    throw new Error("Invalid catalog capabilities.responsesEncryptedReplay");
  }
  if (value.thinkingStyle !== undefined && (typeof value.thinkingStyle !== "string" || !(THINKING_STYLES as readonly string[]).includes(value.thinkingStyle))) {
    throw new Error("Invalid catalog capabilities.thinkingStyle");
  }
  if (value.serviceTiers !== undefined) {
    if (!Array.isArray(value.serviceTiers) || value.serviceTiers.some((item) => typeof item !== "string" || !SERVICE_TIER.test(item.trim()))) {
      throw new Error("Invalid catalog capabilities.serviceTiers");
    }
  }
  if (value.reasoningModes !== undefined) {
    if (!Array.isArray(value.reasoningModes) || value.reasoningModes.some((item) => typeof item !== "string" || !(REASONING_MODES as readonly string[]).includes(item))) {
      throw new Error("Invalid catalog capabilities.reasoningModes");
    }
  }
  if (value.persistentReasoning !== undefined && typeof value.persistentReasoning !== "boolean") {
    throw new Error("Invalid catalog capabilities.persistentReasoning");
  }
  if (value.background !== undefined && typeof value.background !== "boolean") {
    throw new Error("Invalid catalog capabilities.background");
  }
  if (value.decision !== undefined && typeof value.decision !== "boolean") {
    throw new Error("Invalid catalog capabilities.decision");
  }
  return {
    modalities: strictKnownValues(value.modalities, "modalities", fallback.modalities, MODEL_MODALITIES),
    // Legacy and partial remote catalogs deliberately default to the metadata fallback (currently false).
    imageOutput: typeof value.imageOutput === "boolean" ? value.imageOutput : fallback.imageOutput,
    thinking: strictKnownValues(value.thinking, "thinking", fallback.thinking, THINKING_MODES),
    effort: strictKnownValues(value.effort, "effort", fallback.effort, EFFORT_LEVELS),
    tools: typeof value.tools === "boolean" ? value.tools : fallback.tools,
    ...materializeReasoningContent(value.reasoningContent, fallback.reasoningContent),
    ...materializeResponsesEncryptedReplay(value.responsesEncryptedReplay, fallback.responsesEncryptedReplay),
    ...materializeThinkingStyle(value.thinkingStyle, fallback.thinkingStyle),
    ...materializeServiceTiers(value.serviceTiers, fallback.serviceTiers),
    ...materializeReasoningModes(value.reasoningModes, fallback.reasoningModes),
    ...materializeOptionalBoolean("persistentReasoning", value.persistentReasoning, fallback.persistentReasoning),
    ...materializeOptionalBoolean("background", value.background, fallback.background),
    ...(typeof value.decision === "boolean" ? { decision: value.decision } : fallback.decision !== undefined ? { decision: fallback.decision } : {}),
  };
}

function normalizeSyncedModel(value: unknown): CatalogModel {
  if (!isRecord(value)) throw new Error("Invalid catalog model");
  const id = requiredString(value.id, "model.id");
  const provider = requiredString(value.provider, "model.provider");
  const metadata = lookupModelMetadata(id);
  if (value.displayName !== undefined && typeof value.displayName !== "string") {
    throw new Error("Invalid catalog model.displayName");
  }
  return {
    id,
    provider,
    ...(typeof value.displayName === "string" && value.displayName.trim() !== "" ? { displayName: value.displayName } : {}),
    contextWindow: optionalPositiveInteger(value.contextWindow, "model.contextWindow", metadata.contextWindow),
    capabilities: normalizeSyncedCapabilities(value.capabilities, metadata.capabilities),
    source: "synced",
  };
}

function normalizeSyncedDocument(value: unknown): { updatedAt: string; models: CatalogModel[] } {
  if (!isRecord(value)) throw new Error("Invalid catalog document");
  if (value.version !== 1) throw new Error("Unsupported catalog version");
  if (!Array.isArray(value.models) || value.models.length === 0) throw new Error("Catalog models must be a non-empty array");
  if (typeof value.updatedAt !== "string" || !ISO_8601_TIMESTAMP.test(value.updatedAt) || Number.isNaN(Date.parse(value.updatedAt))) {
    throw new Error("Invalid catalog updatedAt");
  }

  const models = value.models.map(normalizeSyncedModel);
  const ids = new Set<string>();
  for (const model of models) {
    const key = modelKey(model.provider, model.id);
    if (ids.has(key)) throw new Error(`Duplicate catalog model: ${model.provider}/${model.id}`);
    ids.add(key);
  }
  return { updatedAt: value.updatedAt, models };
}

export class ModelRegistry {
  private apiModels = new Map<string, CatalogModel>();
  private syncedModels = new Map<string, CatalogModel>();
  private syncedUpdatedAt: string | undefined;
  private manualModels = new Map<string, CatalogModel>();
  /** get(id)（无 provider）的解析缓存：目录层变更时经 invalidateResolved() 清空。 */
  private resolvedById = new Map<string, ModelProfile>();
  private readonly fetchImpl: typeof fetch;
  private readonly catalogFetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly syncedSnapshotPath: string;

  private constructor(private readonly options: ModelRegistryOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.catalogFetchImpl = options.fetchImpl ?? safeFetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.syncedSnapshotPath = options.syncedSnapshotPath ?? path.join(path.dirname(options.snapshotPath), "models.synced.json");
  }

  static async load(options: ModelRegistryOptions): Promise<ModelRegistry> {
    const registry = new ModelRegistry(options);
    const snapshot = await readJsonFile(options.snapshotPath);
    for (const model of snapshot?.models ?? []) {
      if (model && typeof model.id === "string") registry.apiModels.set(modelKey(model.provider, model.id), normalizeCatalogModel(model, "api"));
    }
    const synced = await readJsonFile(registry.syncedSnapshotPath);
    for (const model of synced?.models ?? []) {
      if (model && typeof model.id === "string") registry.syncedModels.set(modelKey(model.provider, model.id), normalizeCatalogModel(model, "synced"));
    }
    if (synced && ISO_8601_TIMESTAMP.test(synced.updatedAt) && !Number.isNaN(Date.parse(synced.updatedAt))) {
      registry.syncedUpdatedAt = synced.updatedAt;
    }
    const manual = await readJsonFile(options.manualPath);
    for (const model of manual?.models ?? []) {
      if (model && typeof model.id === "string") registry.manualModels.set(modelKey(model.provider, model.id), normalizeCatalogModel(model, "manual"));
    }
    return registry;
  }

  /**
   * 目录优先级：api -> synced -> manual（后者整档覆盖前者）。
   * Provider API 自动发现条目仅用于填补空缺，不能盖过上述持久目录层。
   */
  list(): CatalogModel[] {
    const merged = new Map<string, CatalogModel>();
    for (const [key, model] of this.apiModels) if (!merged.has(key)) merged.set(key, model);
    for (const [key, model] of this.syncedModels) merged.set(key, model);
    for (const [key, model] of this.manualModels) merged.set(key, model);
    return [...merged.values()];
  }

  /** 供账本水位线等消费方；未命中时回退静态档案（含 FALLBACK）。 */
  get(id: string, provider?: string): ModelProfile {
    if (provider) {
      const key = modelKey(provider, id);
      return this.manualModels.get(key) ?? this.syncedModels.get(key) ?? this.apiModels.get(key) ?? getModelProfile(id);
    }
    // 无 provider 的解析需跨层遍历（同 id 多 provider），结果按 id 缓存——目录任一层变更时
    // invalidateResolved() 清空，语义与直接遍历一致。
    const cached = this.resolvedById.get(id);
    if (cached) return cached;
    const resolved = this.resolveById(id);
    this.resolvedById.set(id, resolved);
    return resolved;
  }

  /**
   * 同 id 多 provider 条目时按声明优先级取（用户手动声明 > 远程同步 > 自动拉取 > 内置），
   * 避免 api 自动条目的保守兜底能力盖过用户在模型目录的显式声明（如 vision 支持）。
   * list() 的展示层不变：不同 provider 的同 id 条目仍全部列出。
   */
  private resolveById(id: string): ModelProfile {
    const byPriority: Array<ReadonlyMap<string, CatalogModel>> = [this.manualModels, this.syncedModels, this.apiModels];
    for (const layer of byPriority) {
      for (const model of layer.values()) {
        if (model.id === id) return model;
      }
    }
    return getModelProfile(id);
  }

  /** 目录层（manual/synced/api）发生任何增删改后必须调用，否则 get(id) 会返回陈旧档案。 */
  private invalidateResolved(): void {
    this.resolvedById.clear();
  }

  isManual(id: string, provider?: string): boolean {
    return provider ? this.manualModels.has(modelKey(provider, id)) : [...this.manualModels.values()].some((item) => item.id === id);
  }

  /** Status survives restarts because the remote snapshot retains its document timestamp. */
  syncStatus(): CatalogSyncStatus {
    return {
      count: this.syncedModels.size,
      ...(this.syncedUpdatedAt ? { updatedAt: this.syncedUpdatedAt } : {}),
    };
  }

  /**
   * 从已配置凭据的 provider 拉取模型列表。已成功 provider 的 api 条目整体替换；
   * 失败 provider 保留旧条目并记录 error；manual 同名 id 跳过（永不覆盖）。
   * 串行执行：设置热应用的后台刷新与手动刷新可能并发，tmp+rename 写同一文件会竞争。
   */
  refresh(credentials: ModelCredentials): Promise<RefreshReport> {
    return this.enqueue(() => this.doRefresh(credentials));
  }

  /**
   * Fetch and atomically replace the remote catalog layer. A failed download or validation never
   * changes the in-memory catalog or its previous synced snapshot.
   */
  syncCatalogFromUrl(url: string, opts: CatalogSyncOptions = {}): Promise<CatalogSyncResult> {
    return this.enqueue(() => this.doSyncCatalogFromUrl(url, opts));
  }

  private async doSyncCatalogFromUrl(url: string, opts: CatalogSyncOptions): Promise<CatalogSyncResult> {
    try {
      const timeoutMs = typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? opts.timeoutMs
        : 15_000;
      const body = await this.fetchRemoteCatalogJson(url, opts.fetchImpl ?? this.catalogFetchImpl, timeoutMs);
      const document = normalizeSyncedDocument(body);
      const next = new Map(document.models.map((model) => [modelKey(model.provider, model.id), model]));

      // Persist first. If the atomic write fails, keep the previous in-memory catalog as well.
      await this.persist(this.syncedSnapshotPath, next, document.updatedAt);
      this.syncedModels = next;
      this.syncedUpdatedAt = document.updatedAt;
      this.invalidateResolved();
      // A notification listener must not turn an already committed snapshot into a reported failure.
      try {
        this.options.onUpdated?.();
      } catch {
        // The next catalog change will notify again; persistence and in-memory state are already valid.
      }
      return { ok: true, count: next.size, updatedAt: document.updatedAt };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async doRefresh(credentials: ModelCredentials): Promise<RefreshReport> {
    const errors: string[] = [];
    let added = 0;
    const tasks: Array<Promise<void>> = [];
    const configured = credentials.providers;
    const activeProviders = new Set(configured.map((entry) => entry.provider));
    let changed = false;
    for (const [key, model] of this.apiModels) {
      if (!activeProviders.has(model.provider)) {
        this.apiModels.delete(key);
        this.invalidateResolved();
        changed = true;
      }
    }
    const track = (fetched: Promise<CatalogModel[]>, provider: string): Promise<void> => fetched
      .then((models) => {
        const result = this.replaceProviderEntries(provider, models);
        added += result.added;
        changed ||= result.changed;
      })
      .catch((error: unknown) => { errors.push(`${provider}: ${error instanceof Error ? error.message : String(error)}`); });
    for (const entry of configured) {
      if (entry.interfaceType === "anthropic-messages" && entry.apiKey) {
        tasks.push(track(this.fetchAnthropicModels(entry, entry.provider), entry.provider));
      } else if (entry.interfaceType === "openai-chat-completions" || entry.interfaceType === "openai-responses") {
        tasks.push(track(
          this.fetchOpenAIModels({ ...entry, baseURL: entry.baseURL ?? "https://api.openai.com/v1" }, entry.provider),
          entry.provider,
        ));
      } else if (entry.interfaceType === "gemini-generate-content") {
        tasks.push(track(this.fetchGeminiModels(entry, entry.provider), entry.provider));
      }
    }
    if (tasks.length === 0) errors.push("未配置任何 provider 凭据");
    await Promise.all(tasks);
    if (changed || errors.length < tasks.length) await this.persist(this.options.snapshotPath, this.apiModels);
    if (changed) this.options.onUpdated?.();
    return { added, total: this.apiModels.size, errors };
  }

  async upsertManual(model: CatalogModel): Promise<void> {
    await this.enqueue(async () => {
      this.manualModels.set(modelKey(model.provider, model.id), normalizeCatalogModel(model, "manual"));
      this.invalidateResolved();
      await this.persist(this.options.manualPath, this.manualModels);
    });
    this.options.onUpdated?.();
  }

  async removeManual(id: string, provider?: string): Promise<boolean> {
    let removed = false;
    await this.enqueue(async () => {
      if (provider) removed = this.manualModels.delete(modelKey(provider, id));
      else {
        for (const [key, model] of this.manualModels) {
          if (model.id === id) { this.manualModels.delete(key); removed = true; }
        }
      }
      if (removed) {
        this.invalidateResolved();
        await this.persist(this.options.manualPath, this.manualModels);
      }
    });
    if (removed) this.options.onUpdated?.();
    return removed;
  }

  /** 串行化所有变更操作，避免并发写同一 tmp 文件或交错替换目录。 */
  private chain: Promise<unknown> = Promise.resolve();

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** 用拉取结果整体替换该 provider 的 api 条目；跳过 manual 同名 id。 */
  private replaceProviderEntries(provider: string, models: CatalogModel[]): { added: number; changed: boolean } {
    const known = new Set([...this.apiModels.keys(), ...this.syncedModels.keys(), ...this.manualModels.keys()]);
    const previous = [...this.apiModels.values()].filter((model) => model.provider === provider);
    for (const [key, model] of this.apiModels) {
      if (model.provider === provider) this.apiModels.delete(key);
    }
    let added = 0;
    for (const model of models) {
      const key = modelKey(model.provider, model.id);
      if (this.manualModels.has(key)) continue;
      if (!known.has(key)) added += 1;
      this.apiModels.set(key, normalizeCatalogModel(model, "api"));
    }
    const current = [...this.apiModels.values()].filter((model) => model.provider === provider);
    this.invalidateResolved();
    return { added, changed: JSON.stringify(previous) !== JSON.stringify(current) };
  }

  private persist(filePath: string, models: Map<string, CatalogModel>, updatedAt = new Date().toISOString()): Promise<void> {
    return writeJsonAtomic(filePath, { version: 1, updatedAt, models: [...models.values()] });
  }

  private async fetchJson(url: string, headers: Record<string, string>): Promise<unknown> {
    return this.fetchJsonWith(url, headers, this.fetchImpl, this.timeoutMs);
  }

  private async fetchJsonWith(url: string, headers: Record<string, string>, fetchImpl: typeof fetch, timeoutMs: number): Promise<unknown> {
    const response = await fetchImpl(url, { headers: { "User-Agent": getUserAgent(), ...headers }, signal: withTimeout(undefined, timeoutMs) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return readJsonLimited(response, MAX_CATALOG_RESPONSE_BYTES);
  }

  private async fetchRemoteCatalogJson(url: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<unknown> {
    // 目录同步 URL 可由设置页/环境变量指定：与 web_fetch 同一套 SSRF 网关
    // （字面量块表 + DNS 复查 + 逐跳复验），否则服务端会变成内网探针。
    const { response } = await fetchFollowingRedirects({
      fetchImpl,
      start: assertSafeWebUrl(url),
      signal: withTimeout(undefined, timeoutMs),
      headers: { "User-Agent": getUserAgent() },
      maxRedirects: 3,
      validate: async (target) => {
        assertSafeWebUrl(target.href);
        await assertPublicHostname(target, this.options.lookupImpl);
      },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return readJsonLimited(response, MAX_CATALOG_RESPONSE_BYTES);
  }

  private toCatalog(id: string, provider: string, displayName?: string, contextWindow?: number): CatalogModel {
    const metadata: ModelMetadata = lookupModelMetadata(id);
    return {
      id,
      provider,
      ...(displayName && displayName !== id ? { displayName } : {}),
      contextWindow: contextWindow ?? metadata.contextWindow,
      capabilities: metadata.capabilities,
      source: "api",
    };
  }

  private async fetchAnthropicModels(credentials: { apiKey?: string; baseURL?: string }, provider: string): Promise<CatalogModel[]> {
    const base = (credentials.baseURL ?? ANTHROPIC_MODELS_URL).replace(/\/$/, "");
    const headers = { "x-api-key": credentials.apiKey ?? "", "anthropic-version": "2023-06-01" };
    const models: CatalogModel[] = [];
    let after: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const query = after ? `?limit=1000&after_id=${encodeURIComponent(after)}` : "?limit=1000";
      const body = (await this.fetchJson(`${base}/v1/models${query}`, headers)) as {
        data?: Array<{ id?: string; display_name?: string }>;
        has_more?: boolean;
        last_id?: string;
      };
      for (const entry of body.data ?? []) {
        if (entry.id) models.push(this.toCatalog(entry.id, provider, entry.display_name));
      }
      if (!body.has_more || !body.last_id) return models;
      after = body.last_id;
    }
    return models;
  }

  private async fetchOpenAIModels(credentials: { apiKey?: string; baseURL: string }, provider: string): Promise<CatalogModel[]> {
    const base = credentials.baseURL.replace(/\/$/, "");
    const headers: Record<string, string> = credentials.apiKey ? { authorization: `Bearer ${credentials.apiKey}` } : {};
    const body = (await this.fetchJson(`${base}/models`, headers)) as { data?: Array<{ id?: string }> };
    return (body.data ?? [])
      .filter((entry) => entry.id && isChatModelId(entry.id))
      .map((entry) => this.toCatalog(entry.id!, provider));
  }

  /** Gemini 原生模型列表：name 形如 models/gemini-…，inputTokenLimit 直接作目录窗口。 */
  private async fetchGeminiModels(credentials: { apiKey?: string; baseURL?: string }, provider: string): Promise<CatalogModel[]> {
    const base = normalizeGeminiBaseURL(credentials.baseURL);
    const headers: Record<string, string> = credentials.apiKey ? { "x-goog-api-key": credentials.apiKey } : {};
    const models: CatalogModel[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const query = new URLSearchParams({ pageSize: "1000" });
      if (pageToken) query.set("pageToken", pageToken);
      const body = (await this.fetchJson(`${base}/models?${query.toString()}`, headers)) as {
        models?: Array<{ name?: string; displayName?: string; inputTokenLimit?: number }>;
        nextPageToken?: string;
      };
      for (const entry of body.models ?? []) {
        const id = entry.name?.replace(/^models\//, "");
        if (!id || !isChatModelId(id)) continue;
        const contextWindow = typeof entry.inputTokenLimit === "number" && entry.inputTokenLimit > 0 ? entry.inputTokenLimit : undefined;
        models.push(this.toCatalog(id, provider, entry.displayName, contextWindow));
      }
      if (!body.nextPageToken) break;
      pageToken = body.nextPageToken;
    }
    return models;
  }
}

// OpenAI /models 会列出嵌入、语音、绘图等非聊天模型，过滤掉以免污染模型选择器。
// 不排除 "instruct"：兼容端点上 Qwen-Instruct 等聊天模型以此为名。
const NON_CHAT_PATTERN = /whisper|tts|dall[-_]?e|embedding|moderation|babbage|davinci/i;

function isChatModelId(id: string): boolean {
  return !NON_CHAT_PATTERN.test(id);
}
