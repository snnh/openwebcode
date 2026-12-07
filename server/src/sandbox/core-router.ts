import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  CoreClientLike,
  CoreInfo,
  CoreStats,
  ExecRequest,
  ExecResult,
  FsEditRequest,
  FsGlobResult,
  FsGrepResult,
  FsListResult,
  FsPathRequest,
  FsReadBase64Result,
  FsReadRequest,
  FsReadResult,
  FsSearchRequest,
  FsScanRequest,
  FsScanResult,
  FsWatchPollRequest,
  FsWatchPollResult,
  FsWatchRequest,
  JobOutputRequest,
  JobOutputResult,
  ExecStats,
  JobStartRequest,
  JobStatus,
  IndexScanStartRequest,
  GrepJobStartRequest,
  GlobJobStartRequest,
  IndexExtractStartRequest,
  SearchJobRequest,
  FsHashResult,
  FsStatResult,
  FsStatManyRequest,
  FsStatManyResult,
  FsWriteBase64Request,
  FsWriteRequest,
  PathNormalizeRequest,
  PathNormalizeResult,
  PtyCloseRequest,
  PtyInputRequest,
  PtyOpenRequest,
  PtyOpenResult,
  PtyResizeRequest,
  OverlayMountRequest,
  OverlayMountResult,
  OverlayCheckpointRequest,
  OverlayCopyResult,
  OverlayRestoreRequest,
  OverlayRestoreResult,
  OverlayUnmountRequest,
} from "../core-client.js";
import type { SessionStore } from "../sessions/session-store.js";
import { defaultSandboxPolicy } from "../sessions/default-sandbox.js";
import type { JobObjectLimits, NodeEnv, PythonEnv, SandboxPolicy, SessionMeta } from "../sessions/types.js";
import { effectiveNodeEnv, nodeToolchainReadOnlyPaths, nodeToolchainWritePaths, type NodeToolchainMountDeps } from "../node-env.js";
import { effectivePythonEnv, pythonEnvWritePaths } from "../python-env.js";
import type { FilteredProxyManager } from "./filtered-proxy.js";
import { buildEffectiveSandboxPolicy, type EffectiveSandboxPolicy } from "./effective-policy.js";
import { WSB_WORKSPACE_MOUNT, type WsbManager } from "./wsb.js";

/**
 * 宿主路径 → WSB 沙盒内路径：仅翻译会话工作目录前缀（沙盒只能看到挂载点内的树），
 * 目录外路径原样透传——沙盒本就无法访问，由沙盒内 core 按现有策略拒绝。
 * exec.run 的 cmd 字符串内嵌路径不做翻译（不可可靠解析），调用方应使用相对路径。
 */
function toSandboxPath(hostPath: string, workspace: string): string {
  const target = hostPath.replace(/\//g, "\\");
  const root = workspace.replace(/\//g, "\\");
  const lower = target.toLowerCase();
  const rootLower = root.toLowerCase();
  if (lower === rootLower) return WSB_WORKSPACE_MOUNT;
  if (lower.startsWith(`${rootLower}\\`)) return WSB_WORKSPACE_MOUNT + target.slice(root.length);
  return hostPath;
}

/** 会话生效沙盒模式：显式选择原样；未选择时 Windows 缺省 = appcontainer（core 缺省即 AppContainer，
 * policyFor 不下发 mode），POSIX 缺省 = undefined（core 自选默认后端）。凭据/工具链挂载按此分流。 */
function effectiveSandboxMode(meta: SessionMeta | undefined, platform: NodeJS.Platform = process.platform): SessionMeta["sandboxMode"] | undefined {
  return meta?.sandboxMode ?? (platform === "win32" ? "appcontainer" : undefined);
}

function sameList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** sandbox 是否就是内置默认策略（仅用于来源标注；显式写成同值也按默认展示，不影响执行）。 */
function isBuiltInDefaultPolicy(sandbox: SandboxPolicy, cwd: string | undefined): boolean {
  if (!cwd) return false;
  const base = defaultSandboxPolicy(cwd);
  return sandbox.enabled === base.enabled
    && sandbox.network === base.network
    && sameList(sandbox.readRoots, base.readRoots)
    && sameList(sandbox.writeRoots, base.writeRoots)
    && sameList(sandbox.denyPaths, base.denyPaths)
    && (sandbox.allowPaths?.length ?? 0) === 0
    && (sandbox.readOnlyPaths?.length ?? 0) === 0
    && (sandbox.bindLinks?.length ?? 0) === 0;
}

/** 凭据候选目录（按类别）：身份/配置恒选；令牌与 .ssh 由会话显式开启。 */
interface GitCredentialCandidates {
  identity: string[];
  tokens: string[];
  ssh: string[];
}

function gitCredentialCandidates(
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
  mode: SessionMeta["sandboxMode"] | undefined = undefined,
  sshCredentials = false,
  gitCredentials = false,
): GitCredentialCandidates {
  if (platform === "win32" && (mode ?? "appcontainer") !== "appcontainer") return { identity: [], tokens: [], ssh: [] };
  if (!home) return { identity: [], tokens: [], ssh: [] };
  const existing = (rel: string): string | undefined => {
    const candidate = path.join(home, rel);
    return existsSync(candidate) ? candidate : undefined;
  };
  const identity = [".gitconfig", ".config/git/config", ".config/git/ignore", ".config/git/attributes"]
    .map(existing).filter((value): value is string => value !== undefined);
  const tokens = gitCredentials
    ? [".git-credentials", ".config/git/credentials", ".config/gh"]
      .map(existing).filter((value): value is string => value !== undefined)
    : [];
  const ssh = sshCredentials
    ? [".ssh"].map(existing).filter((value): value is string => value !== undefined)
    : [];
  return { identity, tokens, ssh };
}

/**
 * Git/GitHub 凭据只读放行：bwrap/Landlock/AppContainer 沙盒只挂载会话工作区，宿主 $HOME
 * 不可见，沙盒内 git push / gh 因取不到凭据而挂起交互提示（表现为命令卡死）。
 *
 * 默认只挂身份/配置（.gitconfig、.config/git/config|ignore|attributes），不挂可含明文令牌的
 * .git-credentials、.config/git/credentials、.config/gh；后者由会话级 gitCredentials 显式开启。
 * .ssh 含 SSH 私钥，仍由 sshCredentials 单独 opt-in。
 * 沙盒内进程只读可见；fs.* 工具的路径策略不含 readOnlyPaths，工具层读不到凭据内容。
 * Windows 仅 AppContainer 档（含缺省）追加——Job Object 无文件系统隔离（凭据本就可读），
 * 追加只会挤占槽位；off/wsb 由 policyFor 提前返回，与这里的判断无交集。
 * core 侧 readOnlyPaths 上限 32：用户配置优先，凭据按序补到满为止（尽力而为）。
 */
export function gitCredentialReadOnlyPaths(
  existing: string[] | undefined,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
  mode: SessionMeta["sandboxMode"] | undefined = undefined,
  sshCredentials = false,
  gitCredentials = false,
): string[] {
  const merged = [...(existing ?? [])];
  const credentials = gitCredentialCandidates(platform, home, mode, sshCredentials, gitCredentials);
  const candidates = [...credentials.identity, ...credentials.tokens, ...credentials.ssh];
  for (const candidate of candidates) {
    if (merged.length >= 32) break;
    if (!merged.includes(candidate)) merged.push(candidate);
  }
  return merged;
}

/**
 * 与 nodeEnv 选择绑定的 Node 工具链只读放行：沙盒只挂载会话工作区与系统树，
 * 用户的 node/npm 若是 nvm/fnm 安装而 nodeEnv=global，沙盒内 PATH 继承了但目录
 * 不可见（表现为 npm: command not found）。按生效 nodeEnv 把对应工具链目录并入
 * readOnlyPaths（global 解析宿主 PATH 上生效的工具链根），目录语义见
 * node-env.nodeToolchainReadOnlyPaths（win32 是否挂载由调用方按生效模式门禁）。
 * core 侧 readOnlyPaths 上限 32：用户配置与凭据之后补齐。
 */
export function nodeEnvReadOnlyPaths(existing: string[] | undefined, mode: NodeEnv, platform: NodeJS.Platform = process.platform, deps: NodeToolchainMountDeps = {}): string[] {
  const merged = [...(existing ?? [])];
  for (const dir of nodeToolchainReadOnlyPaths(mode, { ...deps, platform })) {
    if (merged.length >= 32) break;
    if (!merged.includes(dir)) merged.push(dir);
  }
  return merged;
}

/**
 * 非本机环境的工具链读写放行（bwrap rw-bind / Landlock / AppContainer 完整访问集，经 allowPaths
 * 下发；win32 是否挂载由调用方按生效模式门禁）：显式选择 fnm/nvm（nodeEnv）或 uv-config（pythonEnv）时，
 * 把版本管理器目录 / venv 目录并入读写层，读写与安装权限严格限定在环境自身目录
 * （npm i -g、pip install 落在目录内；系统树只读、HOME 不挂载，整机全局安装不可能）。
 * global/project/uv-workspace 不追加（global node 走只读层；project 与 uv-workspace 在工作区内随 writeRoots 可写）。
 * core 侧 allowPaths 上限 32：用户配置优先，工具链目录按序补到满（尽力而为）。
 */
export function toolchainWritePaths(existing: string[] | undefined, dirs: readonly string[]): string[] {
  const merged = [...(existing ?? [])];
  for (const dir of dirs) {
    if (merged.length >= 32) break;
    if (!merged.includes(dir)) merged.push(dir);
  }
  return merged;
}

/** wsb 会话的请求路径翻译；其余会话原样返回。host 绝对路径或带点分量的路径
 * 先经宿主机 core 的 path.normalize 归一化（路径处理归一在 core C 层完成），
 * 再做 host→guest 挂载映射；normalize 失败回退原始字符串。 */
function needsHostNormalize(path: string): boolean {
  return path.includes("..") || path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:/.test(path);
}

/**
 * 按会话路由 core 调用：sandboxMode=="wsb" 的会话走 WsbManager 懒启动的沙盒内 core，
 * 其余会话共享宿主机 CoreClient。只实现 agent-runner/app/settings 实际用到的方法子集，
 * 与 CoreClient 同构（CoreClientLike）。
 */
export class CoreRouter extends EventEmitter {
  /** 全局 Job Object 资源限制覆盖（仅 Windows）；缺省不下发，core 用内置默认值。 */
  private readonly jobObject: JobObjectLimits | undefined;
  /** AppContainer 额外可写目录；WSB 会话不映射宿主机目录。 */
  private readonly allowPaths: string[] | undefined;
  /** 缺省沙盒模式的平台判定（policyFor 分流）；测试可注入固定平台。 */
  private readonly platform: NodeJS.Platform;
  /** 全局默认 nodeEnv（settings 热生效现读）：与 nodeEnv 绑定的工具链挂载按生效值计算。 */
  private nodeEnvDefault?: () => NodeEnv | undefined;
  /** 全局默认 pythonEnv（同上）；数据目录用于 uv-config 的 venv 挂载目录计算。 */
  private pythonEnvDefault?: () => PythonEnv | undefined;
  private dataDir: string | undefined;
  /** 项目级执行配置信任开关（settings 热生效）：Landlock 无法约束 denyPaths，二者互斥。 */
  private trustProjectExecConfig?: () => boolean;
  /** 长命令执行并发（settings 热生效）：共享 core 与 WSB core 都套用。 */
  private execConcurrency = 2;

  /** 注入全局默认 nodeEnv 解析器（与 AgentRunner.setNodeEnvDefault 同源）。 */
  /** 设置长命令执行并发（1–8）；已存在的共享/WSB core 同步生效。 */
  setExecConcurrency(value: number): void {
    this.execConcurrency = Math.max(1, Math.min(8, Math.floor(value)));
    this.shared.setExecConcurrency?.(this.execConcurrency);
    const seen = new Set<CoreClientLike>();
    for (const client of this.configuredClients.values()) {
      if (seen.has(client)) continue;
      seen.add(client);
      client.setExecConcurrency?.(this.execConcurrency);
    }
  }

  execStats(): ExecStats {
    return this.shared.execStats?.() ?? { running: 0, queued: 0, maxConcurrent: this.execConcurrency, oldestWaitMs: 0, items: [] };
  }

  setNodeEnvDefault(getter: () => NodeEnv | undefined): void {
    this.nodeEnvDefault = getter;
  }

  /** 注入项目级执行配置信任开关；landlock + trust 组合会在配置期拒绝。 */
  setTrustProjectExecConfig(getter: () => boolean): void {
    this.trustProjectExecConfig = getter;
  }

  private assertSandboxTrustCompatible(meta: SessionMeta | undefined): void {
    if (effectiveSandboxMode(meta, this.platform) !== "landlock" || !this.trustProjectExecConfig?.()) return;
    throw new Error("sandboxMode landlock 与“信任项目级执行配置”不兼容：Landlock 无法约束 denyPaths，沙盒命令可覆写 .owc/hooks.json 并由宿主执行。请改用 bubblewrap，或关闭该信任设置。");
  }

  /** 注入全局默认 pythonEnv 解析器与数据目录（与 AgentRunner.setPythonEnvDefault 同源）。 */
  setPythonEnvDefault(getter: () => PythonEnv | undefined, dataDir?: string): void {
    this.pythonEnvDefault = getter;
    this.dataDir = dataDir;
  }

  /**
   * Core keeps session policy in process memory. Remember the desired host-side
   * request and which concrete client currently has it, so a restarted shared
   * core (or a newly acquired WSB core) is configured before its first tool
   * call. This also makes app.ts's idle-file cache safe across core restarts.
   */
  private readonly desiredConfigs = new Map<string, { sessionId: string; cwd: string; sandbox: SandboxPolicy }>();
  private readonly configuredClients = new Map<string, CoreClientLike>();
  private readonly configuring = new Map<string, { client: CoreClientLike; promise: Promise<void> }>();
  /** wsb 会话在宿主机 core 上的旁路配置（仅供 path.normalize 取 host canonical 路径）。 */
  private readonly hostNormalizeConfigs = new Set<string>();
  /** ptyId → 开出该 pty 的 core 客户端（各 core 独立编号，openPty 时登记）。 */
  private readonly ptyOwners = new Map<number, CoreClientLike>();
  /** ptyId → 开出该 pty 的会话 id 与用途（pty.open 时登记）。core 要求 pty.input/
   * resize/close 带 sessionId 并与 pty 归属比对；未显式传参的调用点由此补全。
   * terminal 区分用户终端与 agent 持久 shell：快照换层只阻断前者。 */
  private readonly ptySessions = new Map<number, { session: string; terminal: boolean }>();
  /** sessionId → 最近一次 configureSession 成功后 core 上报的执行级别（REST 透出用）。 */
  private readonly sandboxStatus = new Map<string, { capability: string; reason?: string; at: number }>();
  /** sessionId → 最近一次成功下发的有效策略与来源/丢弃项（REST/UI 透出用）。 */
  private readonly effectivePolicies = new Map<string, EffectiveSandboxPolicy>();

  constructor(
    private readonly shared: CoreClientLike,
    private readonly sessions: Pick<SessionStore, "getMeta">,
    private readonly wsb: WsbManager,
    jobObject?: JobObjectLimits,
    allowPaths?: string[],
    platform?: NodeJS.Platform,
    /** filtered 网络档 sidecar 编排；未注入时 filtered 按普通策略下发（core 自行过滤）。 */
    private readonly filteredProxy?: FilteredProxyManager,
  ) {
    super();
    this.jobObject = jobObject;
    this.allowPaths = allowPaths;
    this.platform = platform ?? process.platform;
    this.forwardClientEvents(shared);
    this.wsb.onClientCreated = (_sessionId, client) => {
      client.setExecConcurrency?.(this.execConcurrency);
      this.forwardClientEvents(client, _sessionId);
    };
  }

  private forwardClientEvents(client: CoreClientLike, sessionId?: string): void {
    client.on("event", (event: unknown, ...args: unknown[]) => {
      if (isCoreLifecycleEvent(event)) this.invalidateClient(client, sessionId);
      this.emit("event", event, ...args);
    });
    for (const event of ["diagnostic", "error"]) {
      client.on(event, (...args: unknown[]) => this.emit(event, ...args));
    }
  }

  private invalidateClient(client: CoreClientLike, sessionId?: string): void {
    if (client === this.shared) this.hostNormalizeConfigs.clear();
    if (sessionId && this.configuredClients.get(sessionId) === client) this.configuredClients.delete(sessionId);
    for (const [id, configured] of this.configuredClients) {
      if (configured === client) this.configuredClients.delete(id);
    }
    for (const [id, pending] of this.configuring) {
      if (pending.client === client) this.configuring.delete(id);
    }
    for (const [ptyId, owner] of this.ptyOwners) {
      if (owner !== client) continue;
      this.ptyOwners.delete(ptyId);
      // core 重启/释放后旧 pty 已死：归属表一并清掉，避免 activeTerminalSessions 永久占位。
      this.ptySessions.delete(ptyId);
    }
  }

  /** sandboxMode → 下发给 core 的策略：wsb/off 由 VM/关闭充当边界；缺省不下发 mode（core 缺省即 AppContainer：Windows 默认档；POSIX core 自选默认后端，避免 UI 展示 Windows 标签）；appcontainer/jobobject/bubblewrap 显式选择原样下发；jobObject 限制仅随启用路径下发 */
  static policyFor(meta: SessionMeta | undefined, sandbox: SandboxPolicy, jobObject?: JobObjectLimits, allowPaths?: string[], platform: NodeJS.Platform = process.platform): SandboxPolicy {
    const mountMode = effectiveSandboxMode(meta, platform);
    return buildEffectiveSandboxPolicy({
      sandbox,
      ...(meta?.sandboxMode !== undefined ? { mode: meta.sandboxMode } : {}),
      platform,
      baseSource: "session",
      ...(allowPaths ? { globalAllowPaths: allowPaths } : {}),
      ...(jobObject ? { jobObject } : {}),
      credentials: gitCredentialCandidates(platform, os.homedir(), mountMode, meta?.sshCredentials === true, meta?.gitCredentials === true),
      toolchainReadOnly: [],
      toolchainWrite: { node: [], python: [] },
    }).policy;
  }

  private async metaFor(sessionId: string): Promise<SessionMeta | undefined> {
    return this.sessions.getMeta(sessionId).catch(() => undefined);
  }

  private async clientFor(sessionId: string): Promise<{ client: CoreClientLike; meta: SessionMeta | undefined }> {
    const meta = await this.metaFor(sessionId);
    // WSB 网络为 VM 启动参数（Networking Enable/Disable 二元）；会话策略 deny → 断网，其余（含未设置/filtered）保持联网
    if (meta?.sandboxMode === "wsb") return { client: await this.wsb.acquire(sessionId, meta, meta.sandbox?.network === "deny" ? "deny" : "allow"), meta };
    return { client: this.shared, meta };
  }

  private defaultConfig(meta: SessionMeta): { sessionId: string; cwd: string; sandbox: SandboxPolicy } {
    return {
      sessionId: meta.id,
      cwd: meta.cwd,
      sandbox: meta.sandbox ?? defaultSandboxPolicy(meta.cwd),
    };
  }

  /**
   * 计算会话有效策略：默认/会话层 + 全局层 + 凭据/工具链/filtered 代理候选，
   * 统一交给 effective-policy builder 合并、去重、截断并标注来源。模式字段仍按
   * meta.sandboxMode 下发（win32 缺省 appcontainer 不下发 mode），凭据/工具链
   * 门禁按 effectiveSandboxMode 判定。
   */
  effectivePolicyFor(meta: SessionMeta | undefined, sandbox: SandboxPolicy): EffectiveSandboxPolicy {
    this.assertSandboxTrustCompatible(meta);
    const dispatchedMode = meta?.sandboxMode;
    const mountMode = effectiveSandboxMode(meta, this.platform);
    const includeToolchain = !(this.platform === "win32" && mountMode !== "appcontainer");
    const nodeMode = effectiveNodeEnv(meta?.nodeEnv, this.nodeEnvDefault?.());
    const pythonMode = effectivePythonEnv(meta?.pythonEnv, this.pythonEnvDefault?.());
    const credentials = gitCredentialCandidates(
      this.platform,
      os.homedir(),
      mountMode,
      meta?.sshCredentials === true,
      meta?.gitCredentials === true,
    );
    const toolchainReadOnly = includeToolchain ? nodeToolchainReadOnlyPaths(nodeMode, { platform: this.platform }) : [];
    const toolchainWrite = includeToolchain
      ? {
        node: nodeToolchainWritePaths(nodeMode, { platform: this.platform }),
        python: pythonEnvWritePaths(pythonMode, meta?.cwd, this.dataDir, this.platform),
      }
      : { node: [], python: [] };
    const filteredProxyReadOnly = sandbox.enabled && sandbox.network === "filtered" && this.filteredProxy
      ? this.filteredProxy.readOnlyPaths()
      : [];
    return buildEffectiveSandboxPolicy({
      sandbox,
      ...(dispatchedMode !== undefined ? { mode: dispatchedMode } : {}),
      platform: this.platform,
      baseSource: isBuiltInDefaultPolicy(sandbox, meta?.cwd) ? "default" : "session",
      ...(this.allowPaths ? { globalAllowPaths: this.allowPaths } : {}),
      ...(this.jobObject ? { jobObject: this.jobObject } : {}),
      credentials,
      toolchainReadOnly,
      toolchainWrite,
      filteredProxyReadOnly,
    });
  }

  /**
   * 为独立 core 客户端（后台任务等）计算与共享 core 一致的有效策略：
   * 含 off/wsb/资源限制、凭据与工具链挂载。filtered sidecar 依赖
   * 共享 core 的代理编排，不在此方法覆盖范围。
   */
  policyForClient(meta: SessionMeta | undefined, sandbox: SandboxPolicy): SandboxPolicy {
    return this.effectivePolicyFor(meta, sandbox).policy;
  }

  private async configureClient(
    client: CoreClientLike,
    meta: SessionMeta | undefined,
    request: { sessionId: string; cwd: string; sandbox: SandboxPolicy },
  ): Promise<void> {
    this.assertSandboxTrustCompatible(meta);
    // A tool may arrive during CoreClient's short exponential-restart delay.
    // start() is idempotent and either joins the live handshake or starts it
    // immediately, so do not leak a transient "Core is not running" failure.
    await client.start();
    const cwd = meta?.sandboxMode === "wsb" && meta.cwd ? toSandboxPath(request.cwd, meta.cwd) : request.cwd;
    const effective = this.effectivePolicyFor(meta, request.sandbox);
    const result = await this.configureWithFiltered(client, request.sessionId, cwd, effective.policy);
    // 重放配置（core 重启后）同样刷新执行级别与有效策略透出，避免 /sandbox-status 陈旧
    this.effectivePolicies.set(request.sessionId, effective);
    this.sandboxStatus.set(request.sessionId, { capability: result.sandboxCapability, ...(result.sandboxReason !== undefined ? { reason: result.sandboxReason } : {}), at: Date.now() });
    this.configuredClients.set(request.sessionId, client);
  }

  /**
   * filtered 网络档两阶段下发：先下基础配置（sidecar job 需要已配置的会话上下文），
   * ensureProxy 拿到端口后补发 proxyAddr + readOnlyPaths；其余模式一次下发。
   * 仅宿主机 core 走 sidecar（REST 已门禁 wsb+filtered 组合）。
   */
  private async configureWithFiltered(
    client: CoreClientLike,
    sessionId: string,
    cwd: string,
    sandbox: SandboxPolicy,
  ): Promise<{ sandboxCapability: string; sandboxReason?: string }> {
    const filteredProxy = this.filteredProxy;
    if (!sandbox.enabled || sandbox.network !== "filtered" || !filteredProxy || client !== this.shared) {
      return client.configureSession({ sessionId, cwd, sandbox });
    }
    // ACL 授予不等待目录出现：先把 sidecar 只读目录建好，再下发首个 configure。
    await filteredProxy.prepareReadOnlyPaths();
    await client.configureSession({ sessionId, cwd, sandbox });
    const { proxyAddr, readOnlyPaths } = await filteredProxy.ensureProxy(client, sessionId, cwd);
    // sidecar 目录必须可读（前置保证），与已并入的凭据/工具链挂载合并而非替换（core 上限 32）
    const mergedReadOnly = [...readOnlyPaths, ...(sandbox.readOnlyPaths ?? []).filter((entry) => !readOnlyPaths.includes(entry))].slice(0, 32);
    return client.configureSession({ sessionId, cwd, sandbox: { ...sandbox, proxyAddr, readOnlyPaths: mergedReadOnly } });
  }

  private async ensureConfigured(
    sessionId: string,
    selected?: { client: CoreClientLike; meta: SessionMeta | undefined },
  ): Promise<{ client: CoreClientLike; meta: SessionMeta | undefined }> {
    const target = selected ?? await this.clientFor(sessionId);
    if (this.configuredClients.get(sessionId) === target.client) return target;
    const existing = this.configuring.get(sessionId);
    if (existing?.client === target.client) {
      await existing.promise;
      return target;
    }
    const request = this.desiredConfigs.get(sessionId) ?? (target.meta ? this.defaultConfig(target.meta) : undefined);
    if (!request) return target;
    const promise = this.configureClient(target.client, target.meta, request);
    const pending = { client: target.client, promise };
    this.configuring.set(sessionId, pending);
    try {
      await promise;
    } finally {
      if (this.configuring.get(sessionId) === pending) this.configuring.delete(sessionId);
    }
    return target;
  }

  start(): Promise<CoreInfo> {
    return this.shared.start();
  }

  async stop(): Promise<void> {
    await this.wsb.releaseAll().catch(() => undefined);
    await this.shared.stop();
    this.configuredClients.clear();
    this.configuring.clear();
    this.ptyOwners.clear();
    this.ptySessions.clear();
    this.sandboxStatus.clear();
    this.effectivePolicies.clear();
  }

  ping(): Promise<CoreInfo> {
    return this.shared.ping();
  }

  /** core.stats（可选）：旧 core 二进制无此方法时缺省，内存统计降级为不可用。 */
  async stats(): Promise<CoreStats> {
    if (!this.shared.stats) throw new Error("Core memory stats support is unavailable");
    return this.shared.stats();
  }

  /**
   * overlay.*：快照原语是会话无关的宿主机文件系统操作（stateRoot 根界），
   * 一律落在宿主机 core——WSB guest 不持有宿主文件系统，无路由歧义。
   */
  async overlayMount(request: OverlayMountRequest): Promise<OverlayMountResult> {
    if (!this.shared.overlayMount) throw new Error("Core overlay support is unavailable");
    return this.shared.overlayMount(request);
  }

  async overlayCheckpoint(request: OverlayCheckpointRequest): Promise<OverlayCopyResult> {
    if (!this.shared.overlayCheckpoint) throw new Error("Core overlay support is unavailable");
    return this.shared.overlayCheckpoint(request);
  }

  async overlayRestore(request: OverlayRestoreRequest): Promise<OverlayRestoreResult> {
    if (!this.shared.overlayRestore) throw new Error("Core overlay support is unavailable");
    return this.shared.overlayRestore(request);
  }

  async overlayUnmount(request: OverlayUnmountRequest): Promise<{ ok: true }> {
    if (!this.shared.overlayUnmount) throw new Error("Core overlay support is unavailable");
    return this.shared.overlayUnmount(request);
  }

  setRequestTimeoutMs(timeoutMs: number): void {
    this.shared.setRequestTimeoutMs(timeoutMs);
  }

  /** 释放会话持有的沙盒 core（WSB 虚拟机蒸发）与 filtered sidecar；非 wsb/非 filtered 会话为 no-op。 */
  async release(sessionId: string): Promise<void> {
    // 释放会话 core/VM 后旧 pty 已不可用：按归属清掉，避免终端占用检查留下幽灵。
    for (const [ptyId, owner] of this.ptySessions) {
      if (owner.session !== sessionId) continue;
      this.ptySessions.delete(ptyId);
      this.ptyOwners.delete(ptyId);
    }
    this.configuredClients.delete(sessionId);
    this.configuring.delete(sessionId);
    this.sandboxStatus.delete(sessionId);
    this.effectivePolicies.delete(sessionId);
    if (this.filteredProxy) await this.filteredProxy.releaseProxy(this.shared, sessionId).catch(() => undefined);
    await this.wsb.release(sessionId);
  }

  async configureSession(request: { sessionId: string; cwd: string; sandbox: SandboxPolicy }): Promise<{ sandboxCapability: string; sandboxReason?: string }> {
    const { client, meta } = await this.clientFor(request.sessionId);
    this.assertSandboxTrustCompatible(meta);
    const cwd = meta?.sandboxMode === "wsb" && meta.cwd ? toSandboxPath(request.cwd, meta.cwd) : request.cwd;
    const effective = this.effectivePolicyFor(meta, request.sandbox);
    const result = await this.configureWithFiltered(client, request.sessionId, cwd, effective.policy);
    this.desiredConfigs.set(request.sessionId, request);
    this.effectivePolicies.set(request.sessionId, effective);
    this.configuredClients.set(request.sessionId, client);
    this.sandboxStatus.set(request.sessionId, { capability: result.sandboxCapability, ...(result.sandboxReason !== undefined ? { reason: result.sandboxReason } : {}), at: Date.now() });
    return result;
  }

  /** 最近一次 configureSession 记录的会话执行级别；无记录（未配置/已释放）返回 undefined。 */
  /** 当前仍开着 PTY（含 agent 持久 shell）的会话 id 集合：归档等「有活动就拒绝」的判定用。 */
  activePtySessions(): Set<string> {
    return new Set([...this.ptySessions.values()].map((owner) => owner.session));
  }

  /** 当前开着用户终端（非 agent 持久 shell）的会话 id 集合：快照换层占用检查用。 */
  activeTerminalSessions(): Set<string> {
    return new Set([...this.ptySessions.values()].filter((owner) => owner.terminal).map((owner) => owner.session));
  }

  sandboxStatusFor(sessionId: string): { capability: string; reason?: string; at: number } | undefined {
    return this.sandboxStatus.get(sessionId);
  }

  /** 最近一次成功下发的有效策略（含来源与因 core 上限被丢弃的项）；未配置/已释放返回 undefined。 */
  effectivePolicyForSession(sessionId: string): EffectiveSandboxPolicy | undefined {
    return this.effectivePolicies.get(sessionId);
  }

  async cleanupSession(sessionId: string): Promise<{ ok: true }> {
    const meta = await this.metaFor(sessionId);
    if (meta?.sandboxMode === "wsb") {
      // 不为清理而启动虚拟机；沙盒 core 存在才通知（虚拟机整体由 release 回收）
      const client = this.wsb.peek(sessionId);
      if (client) await client.cleanupSession(sessionId).catch(() => undefined);
      if (this.hostNormalizeConfigs.delete(sessionId)) await this.shared.cleanupSession(sessionId).catch(() => undefined);
      this.desiredConfigs.delete(sessionId);
      this.configuredClients.delete(sessionId);
      this.configuring.delete(sessionId);
      this.sandboxStatus.delete(sessionId);
      this.effectivePolicies.delete(sessionId);
      return { ok: true };
    }
    // filtered sidecar 随会话清理回收（cancel job + 删 deny 文件，best effort）
    if (this.filteredProxy) await this.filteredProxy.releaseProxy(this.shared, sessionId).catch(() => undefined);
    const result = await this.shared.cleanupSession(sessionId);
    this.hostNormalizeConfigs.delete(sessionId);
    this.desiredConfigs.delete(sessionId);
    this.configuredClients.delete(sessionId);
    this.configuring.delete(sessionId);
    this.sandboxStatus.delete(sessionId);
    this.effectivePolicies.delete(sessionId);
    return result;
  }

  /**
   * path.normalize：非 wsb 会话按正常路由；wsb 会话的 canonical host 路径只能由
   * 宿主机 core 归一化（guest core 的 cwd 是挂载点），为此在宿主机 core 上做一份
   * 旁路 session 配置（仅服务于 normalize，不参与 fs 路由）。
   */
  async normalizePath(request: PathNormalizeRequest): Promise<PathNormalizeResult> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    if (meta?.sandboxMode === "wsb") return this.normalizeOnHost(request.sessionId, request.path, request.purpose, meta);
    if (!client.normalizePath) throw new Error("Core path.normalize support is unavailable");
    return client.normalizePath(request);
  }

  private async normalizeOnHost(sessionId: string, path: string, purpose: "read" | "write" | undefined, meta: SessionMeta | undefined): Promise<PathNormalizeResult> {
    if (!this.shared.normalizePath) throw new Error("Core path.normalize support is unavailable");
    if (!this.hostNormalizeConfigs.has(sessionId)) {
      const desired = this.desiredConfigs.get(sessionId) ?? (meta ? this.defaultConfig(meta) : undefined);
      if (!desired) throw new Error("session was not configured");
      await this.shared.start();
      await this.shared.configureSession(desired);
      this.hostNormalizeConfigs.add(sessionId);
    }
    return this.shared.normalizePath({ sessionId, path, ...(purpose ? { purpose } : {}) });
  }

  private async translatePath<T extends { sessionId: string; path: string }>(request: T, meta: SessionMeta | undefined): Promise<T> {
    if (meta?.sandboxMode !== "wsb" || !meta.cwd) return request;
    let path = request.path;
    if (needsHostNormalize(path)) {
      try {
        path = (await this.normalizeOnHost(request.sessionId, path, undefined, meta)).path;
      } catch { /* normalize 不可用/失败：回退原始字符串，guest core 会按策略拒绝越界 */ }
    }
    return { ...request, path: toSandboxPath(path, meta.cwd) };
  }

  async run(request: ExecRequest): Promise<ExecResult> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    const cwd = meta?.sandboxMode === "wsb" && meta.cwd ? toSandboxPath(request.cwd, meta.cwd) : request.cwd;
    return client.run({ ...request, cwd });
  }

  async cancelExec(request: { sessionId: string; execId: string }): Promise<{ ok: true }> {
    const { client } = await this.ensureConfigured(request.sessionId);
    if (!client.cancelExec) throw new Error("Core exec.cancel support is unavailable");
    return client.cancelExec(request);
  }

  async readFile(request: FsReadRequest): Promise<FsReadResult> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    return client.readFile(await this.translatePath(request, meta));
  }

  async writeFile(request: FsWriteRequest): Promise<{ ok: true }> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    return client.writeFile(await this.translatePath(request, meta));
  }

  async writeFileBase64(request: FsWriteBase64Request): Promise<{ ok: true }> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    if (!client.writeFileBase64) throw new Error("Core binary upload support is unavailable");
    return client.writeFileBase64(await this.translatePath(request, meta));
  }

  async readFileBase64(request: FsPathRequest): Promise<FsReadBase64Result> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    if (!client.readFileBase64) throw new Error("Core binary read support is unavailable");
    return client.readFileBase64(await this.translatePath(request, meta));
  }

  async editFile(request: FsEditRequest): Promise<{ matches: number }> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    return client.editFile(await this.translatePath(request, meta));
  }

  async statFile(request: FsPathRequest): Promise<FsStatResult> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    return client.statFile(await this.translatePath(request, meta));
  }

  async statFiles(request: FsStatManyRequest): Promise<FsStatManyResult> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    const translated = await Promise.all(request.paths.map((path) => this.translatePath({ sessionId: request.sessionId, path }, meta)));
    return client.statFiles({ ...request, paths: translated.map((entry) => entry.path) });
  }

  async hashFile(request: FsPathRequest): Promise<FsHashResult> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    return client.hashFile(await this.translatePath(request, meta));
  }

  async scanFiles(request: FsScanRequest): Promise<FsScanResult> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    return client.scanFiles(await this.translatePath(request, meta));
  }

  async watchFiles(request: FsWatchRequest): Promise<{ watchId: number }> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    return client.watchFiles(await this.translatePath(request, meta));
  }

  async pollWatch(request: FsWatchPollRequest): Promise<FsWatchPollResult> {
    const { client } = await this.ensureConfigured(request.sessionId);
    return client.pollWatch(request);
  }

  async cancelWatch(request: { sessionId: string; watchId: number }): Promise<{ ok: true }> {
    const { client } = await this.ensureConfigured(request.sessionId);
    return client.cancelWatch(request);
  }

  async startJob(request: JobStartRequest): Promise<JobStatus> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    const cwd = meta?.sandboxMode === "wsb" && meta.cwd ? toSandboxPath(request.cwd, meta.cwd) : request.cwd;
    return client.startJob({ ...request, cwd });
  }

  async startIndexScan(request: IndexScanStartRequest): Promise<JobStatus> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    const cwd = meta?.sandboxMode === "wsb" && meta.cwd ? toSandboxPath(request.cwd, meta.cwd) : request.cwd;
    return client.startIndexScan(await this.translatePath({ ...request, cwd }, meta));
  }

  async startGrepJob(request: GrepJobStartRequest): Promise<JobStatus> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    const cwd = meta?.sandboxMode === "wsb" && meta.cwd ? toSandboxPath(request.cwd, meta.cwd) : request.cwd;
    return client.startGrepJob(await this.translatePath({ ...request, cwd }, meta));
  }

  async startGlobJob(request: GlobJobStartRequest): Promise<JobStatus> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    const cwd = meta?.sandboxMode === "wsb" && meta.cwd ? toSandboxPath(request.cwd, meta.cwd) : request.cwd;
    return client.startGlobJob(await this.translatePath({ ...request, cwd }, meta));
  }

  async startIndexExtract(request: IndexExtractStartRequest): Promise<JobStatus> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    const cwd = meta?.sandboxMode === "wsb" && meta.cwd ? toSandboxPath(request.cwd, meta.cwd) : request.cwd;
    return client.startIndexExtract(await this.translatePath({ ...request, cwd }, meta));
  }

  async cancelJob(request: { sessionId: string; jobId: string }): Promise<{ jobId: string; accepted: true }> {
    const { client } = await this.ensureConfigured(request.sessionId);
    return client.cancelJob(request);
  }

  async jobStatus(request: { sessionId: string; jobId: string }): Promise<JobStatus> {
    const { client } = await this.ensureConfigured(request.sessionId);
    return client.jobStatus(request);
  }

  async jobOutput(request: JobOutputRequest): Promise<JobOutputResult> {
    const { client } = await this.ensureConfigured(request.sessionId);
    return client.jobOutput(request);
  }

  async listFiles(request: FsPathRequest): Promise<FsListResult> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    return client.listFiles(await this.translatePath(request, meta));
  }

  async globFiles(request: FsSearchRequest): Promise<FsGlobResult> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    return client.globFiles(await this.translatePath(request, meta));
  }

  async grepFiles(request: FsSearchRequest): Promise<FsGrepResult> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    return client.grepFiles(await this.translatePath(request, meta));
  }

  searchJob(request: SearchJobRequest & { kind: "glob" }): Promise<FsGlobResult>;
  searchJob(request: SearchJobRequest & { kind: "grep" }): Promise<FsGrepResult>;
  async searchJob(request: SearchJobRequest & { kind: "grep" | "glob" }): Promise<FsGlobResult | FsGrepResult> {
    const { client, meta } = await this.ensureConfigured(request.sessionId);
    const cwd = meta?.sandboxMode === "wsb" && meta.cwd ? toSandboxPath(request.cwd, meta.cwd) : request.cwd;
    // 底层 client 无 searchJob 实现（fake/旧装配）时回退同步 fs.glob/fs.grep
    if (request.kind === "glob") {
      const translated = await this.translatePath({ ...request, cwd, kind: "glob" as const }, meta);
      if (client.searchJob) return client.searchJob(translated);
      return client.globFiles({ sessionId: translated.sessionId, path: translated.path, pattern: translated.pattern });
    }
    const translated = await this.translatePath({ ...request, cwd, kind: "grep" as const }, meta);
    if (client.searchJob) return client.searchJob(translated);
    return client.grepFiles({ sessionId: translated.sessionId, path: translated.path, pattern: translated.pattern });
  }

  /**
   * pty.*：路由到会话所属 core（wsb 会话在 VM 内的 core 上开终端，cwd 做挂载翻译）。
   * ptyId 由各 core 独立编号，ptyOwners 记录归属；两个 core 并发开出同一 id 时
   * 后开者覆盖归属（人类终端并发量极低，注释存档该限制）。
   */
  async openPty(request: PtyOpenRequest): Promise<PtyOpenResult> {
    const { client, meta } = await this.ensureConfigured(request.session);
    if (!client.openPty) throw new Error("Core pty support is unavailable");
    const cwd = meta?.sandboxMode === "wsb" && meta.cwd ? toSandboxPath(request.cwd, meta.cwd) : request.cwd;
    const result = await client.openPty({ ...request, cwd });
    this.ptyOwners.set(result.ptyId, client);
    this.ptySessions.set(result.ptyId, { session: request.session, terminal: !request.sandbox });
    return result;
  }

  async inputPty(request: PtyInputRequest): Promise<{ ok: true }> {
    const client = this.ptyOwners.get(request.ptyId) ?? this.shared;
    if (!client.inputPty) throw new Error("Core pty support is unavailable");
    return client.inputPty(this.withPtySession(request));
  }

  async resizePty(request: PtyResizeRequest): Promise<{ ok: true }> {
    const client = this.ptyOwners.get(request.ptyId) ?? this.shared;
    if (!client.resizePty) throw new Error("Core pty support is unavailable");
    return client.resizePty(this.withPtySession(request));
  }

  async closePty(request: PtyCloseRequest): Promise<{ ok: true; exitCode?: number }> {
    // 不能回退到 shared：ptyId 只在各自 core 内有意义，回退可能关掉共享 core 上
    // 另一个同号终端。owner 只能由 openPty 登记，缺失说明状态已损坏，应显式失败。
    const client = this.ptyOwners.get(request.ptyId);
    if (!client) throw new Error(`PTY owner is not registered: ${request.ptyId}`);
    if (!client.closePty) throw new Error("Core pty support is unavailable");
    const withSession = this.withPtySession(request);
    const result = await client.closePty(withSession);
    // 只有真正关闭成功后才摘除监听器与归属；关闭失败时保留登记，快照门禁仍会看到终端。
    client.removePtyEvents?.(request.ptyId);
    this.ptyOwners.delete(request.ptyId);
    this.ptySessions.delete(request.ptyId);
    return result;
  }

  /** 补全 pty.* 的归属 sessionId（语义见 core-client.ts 的 PtyInputRequest）：
   * 显式值优先并交由 core 比对，缺省按 pty.open 登记值补全。 */
  private withPtySession<T extends { ptyId: number; sessionId?: string }>(request: T): T {
    if (typeof request.sessionId === "string" && request.sessionId !== "") return request;
    const owner = this.ptySessions.get(request.ptyId);
    return owner === undefined ? request : { ...request, sessionId: owner.session };
  }

  ptyEvents(ptyId: number): EventEmitter {
    const client = this.ptyOwners.get(ptyId);
    if (!client?.ptyEvents) throw new Error("Core pty support is unavailable");
    return client.ptyEvents(ptyId);
  }

  removePtyEvents(ptyId: number): void {
    // 只摘监听器，不摘 owner/会话：调用方通常紧接着 closePty，先删 owner 会让
    // close 回退到 shared（错误 core）。关闭成功后由 closePty 统一删除登记。
    // owner 已关闭时 no-op；绝不能回退到 shared，否则会误删同号 PTY 的监听器。
    this.ptyOwners.get(ptyId)?.removePtyEvents?.(ptyId);
  }
}

function isCoreLifecycleEvent(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const type = (value as { type?: unknown }).type;
  return type === "core.exit" || type === "core.ready";
}
