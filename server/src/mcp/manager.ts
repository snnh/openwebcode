import type { ProviderTool } from "../providers/provider.js";
import path from "node:path";
import { stat } from "node:fs/promises";
import { loadMcpConfig, type McpConfigResult, type McpServerConfig } from "./config.js";
import { connectMcpServer, type McpClient, type McpToolCallResult, type McpToolSpec } from "./client.js";

interface ServerEntry {
  config: McpServerConfig;
  /** JSON.stringify(config)：配置变化时丢弃旧连接重建。 */
  configKey: string;
  client: McpClient | undefined;
  connecting: Promise<McpClient> | undefined;
  tools: McpToolSpec[];
  lastUsed: number;
}

interface Binding {
  server: string;
  tool: string;
  /** 连接被空闲回收后按此配置重建。 */
  config: McpServerConfig;
}

interface McpToolBinding {
  tools: ProviderTool[];
  /** 连接/配置失败的降级说明（该 server 工具不注入）。 */
  warnings: string[];
}

/** 按 cwd 键控的配置/绑定缓存上限：长期运行访问过多工作目录时按 LRU 释放。 */
const MAX_CACHED_WORKSPACES = 64;

/**
 * MCP 连接管理器：连接与工具绑定都按 (cwd, server) 隔离——不同工作目录的
 * 并发会话互不影响（同名 server 在不同目录可以有不同配置）。
 * 惰性连接，配置变化自动重连，空闲超时断开（下次使用重建）。
 * plan §2.8：失败降级——单个 server 失败只产生 warning，不影响其他 server 与会话本身。
 */
export class McpManager {
  private readonly entriesByCwd = new Map<string, Map<string, ServerEntry>>();
  private readonly bindingsByCwd = new Map<string, Map<string, Binding>>();
  /** 配置解析缓存（canonicalCwd → 两个配置文件的 mtimeMs+size 指纹 + 解析结果）：
   * toolsFor 每轮调用，指纹未变不重读盘；配置无专用写入方，靠指纹检测外部修改。 */
  private readonly configCache = new Map<string, { files: Array<{ mtimeMs: number; size: number } | null>; result: McpConfigResult; includeProject: boolean }>();
  private readonly sweeper: NodeJS.Timeout;

  constructor(
    private readonly dataDir: string,
    private readonly options: {
      idleMs?: number;
      timeoutMs?: number;
      sweepMs?: number;
      /** 项目级 <cwd>/.owc/mcp.json（执行入口配置）是否读取；缺省不信任，与 hooks.ts 同口径。 */
      projectExecConfigEnabled?: () => boolean;
    } = {},
  ) {
    this.sweeper = setInterval(() => void this.sweepIdle().catch(() => { /* idle sweep errors are non-fatal */ }), this.options.sweepMs ?? 60_000);
    this.sweeper.unref();
  }

  async toolsFor(cwd: string): Promise<McpToolBinding> {
    const canonicalCwd = path.resolve(cwd);
    const { servers, skipped } = await this.loadConfigCached(canonicalCwd);
    const warnings: string[] = skipped.map((name) => `MCP server「${name}」配置非法，已跳过`);
    // 本 cwd 配置中已移除的 server：断开并清理
    const workspaceEntries = this.entriesByCwd.get(canonicalCwd);
    for (const [name, entry] of workspaceEntries ?? []) {
      if (!servers[name]) {
        void entry.client?.close().catch(() => { /* close errors are non-fatal during cleanup */ });
        workspaceEntries!.delete(name);
      }
    }
    if (workspaceEntries?.size === 0) this.entriesByCwd.delete(canonicalCwd);
    const bindings = new Map<string, Binding>();
    this.bindingsByCwd.delete(canonicalCwd);
    this.bindingsByCwd.set(canonicalCwd, bindings);
    while (this.bindingsByCwd.size > MAX_CACHED_WORKSPACES) {
      const oldest = this.bindingsByCwd.keys().next().value;
      if (oldest === undefined) break;
      this.bindingsByCwd.delete(oldest);
    }
    const tools: ProviderTool[] = [];
    for (const [name, config] of Object.entries(servers)) {
      try {
        const entry = await this.ensure(canonicalCwd, name, config);
        for (const tool of entry.tools) {
          const namespaced = `mcp__${name}__${tool.name}`;
          bindings.set(namespaced, { server: name, tool: tool.name, config });
          tools.push({
            name: namespaced,
            description: `[${name}] ${tool.description ?? tool.name}`,
            inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
            ...(config.deferLoading === true ? { deferLoading: true } : {}),
          });
        }
      } catch (error) {
        warnings.push(`MCP server「${name}」连接失败，其工具未注入：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { tools, warnings };
  }

  /** 单个配置文件指纹；不存在/不可读记 null（与 loadMcpConfig 的「缺失即无配置」语义一致）。 */
  private static async fingerprint(filePath: string): Promise<{ mtimeMs: number; size: number } | null> {
    try {
      const stats = await stat(filePath);
      return { mtimeMs: stats.mtimeMs, size: stats.size };
    } catch {
      return null;
    }
  }

  /** 带指纹缓存的 loadMcpConfig：全局 <dataDir>/mcp.json 与项目 <cwd>/.owc/mcp.json 都未变时复用上次解析结果。 */
  private async loadConfigCached(canonicalCwd: string): Promise<McpConfigResult> {
    // 信任开关是热生效的现读值：不启用时项目文件既不读也不进指纹，避免「关→开」时被旧缓存挡住。
    const includeProject = this.options.projectExecConfigEnabled?.() ?? false;
    const files = [path.join(this.dataDir, "mcp.json"), ...(includeProject ? [path.join(canonicalCwd, ".owc", "mcp.json")] : [])];
    const fingerprints = await Promise.all(files.map((file) => McpManager.fingerprint(file)));
    const cached = this.configCache.get(canonicalCwd);
    if (cached) {
      // LRU 接触：命中后移到最新位。
      this.configCache.delete(canonicalCwd);
      this.configCache.set(canonicalCwd, cached);
    }
    if (cached && cached.includeProject === includeProject && cached.files.length === fingerprints.length && cached.files.every((fp, index) => {
      const next = fingerprints[index];
      if (!fp || !next) return fp === (next ?? null);
      return fp.mtimeMs === next.mtimeMs && fp.size === next.size;
    })) {
      return cached.result;
    }
    const result = await loadMcpConfig(this.dataDir, canonicalCwd, { includeProject });
    this.configCache.delete(canonicalCwd);
    this.configCache.set(canonicalCwd, { files: fingerprints, result, includeProject });
    while (this.configCache.size > MAX_CACHED_WORKSPACES) {
      const oldest = this.configCache.keys().next().value;
      if (oldest === undefined) break;
      this.configCache.delete(oldest);
    }
    return result;
  }

  private async ensure(cwd: string, name: string, config: McpServerConfig): Promise<ServerEntry> {
    let workspaceEntries = this.entriesByCwd.get(cwd);
    if (!workspaceEntries) {
      workspaceEntries = new Map();
      this.entriesByCwd.set(cwd, workspaceEntries);
    }
    const configKey = JSON.stringify(config);
    let entry = workspaceEntries.get(name);
    if (entry && entry.configKey !== configKey) {
      await entry.client?.close();
      workspaceEntries.delete(name);
      entry = undefined;
    }
    if (!entry) {
      entry = { config, configKey, client: undefined, connecting: undefined, tools: [], lastUsed: Date.now() };
      workspaceEntries.set(name, entry);
    }
    if (!entry.client) {
      // 连接建立期间即视为活跃：否则慢速握手会被空闲扫描误判并关掉新连接
      entry.lastUsed = Date.now();
      entry.connecting ??= connectMcpServer(name, config, { ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}) })
        .then(async (client) => {
          entry!.client = client;
          entry!.tools = await client.listTools();
          entry!.connecting = undefined;
          return client;
        })
        .catch((error: unknown) => {
          entry!.connecting = undefined;
          throw error;
        });
      await entry.connecting;
    }
    entry.lastUsed = Date.now();
    return entry;
  }

  async callTool(cwd: string, namespaced: string, input: Record<string, unknown>): Promise<McpToolCallResult> {
    const canonicalCwd = path.resolve(cwd);
    const binding = this.bindingsByCwd.get(canonicalCwd)?.get(namespaced);
    if (!binding) throw new Error(`Unknown MCP tool: ${namespaced}`);
    // 空闲断开后按需重连（binding.config 兜底，entry 被回收也能重建）
    const entry = await this.ensure(canonicalCwd, binding.server, binding.config);
    // ensure 内部有 await 让出窗口：超长握手期间空闲扫描可能已回收连接，
    // 此时给友好错误而非裸 TypeError（调用方重试会触发 ensure 重建连接）
    if (!entry.client) throw new Error(`MCP server ${binding.server} connection was reclaimed; retry the call`);
    return entry.client.callTool(binding.tool, input);
  }

  private async sweepIdle(): Promise<void> {
    const idleMs = this.options.idleMs ?? 600_000;
    const now = Date.now();
    for (const [cwd, workspaceEntries] of this.entriesByCwd) {
      for (const [name, entry] of workspaceEntries) {
        if (entry.connecting) continue;
        if (entry.client && now - entry.lastUsed > idleMs) {
          await entry.client.close();
          entry.client = undefined;
          entry.lastUsed = now;
        }
        // 无连接的空壳 entry 超时后移除（绑定里的 config 可随时重建）
        if (!entry.client && now - entry.lastUsed > idleMs) workspaceEntries.delete(name);
      }
      if (workspaceEntries.size === 0) this.entriesByCwd.delete(cwd);
    }
  }

  async close(): Promise<void> {
    clearInterval(this.sweeper);
    await Promise.all([...this.entriesByCwd.values()].flatMap((entries) => [...entries.values()].map((entry) => entry.client?.close())));
    this.entriesByCwd.clear();
    this.bindingsByCwd.clear();
  }
}
