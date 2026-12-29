import type { TimelineReceipt } from "../timeline/types.js";

export type MessageRole = "user" | "assistant" | "tool";

export interface TextContent {
  type: "text";
  text: string;
  /** Provider 不透明文本签名：Responses 为 v1 JSON（{v:1,id,phase?}），Gemini 为 thoughtSignature。 */
  textSignature?: string;
}

export interface ThinkingContent {
  type: "thinking";
  text: string;
  /** 服务端原始块载荷（JSON 字符串）：OpenAI Responses 为完整 reasoning item（含 id，回放
   * 时原样还原，思维模式端点校验 reasoning↔function_call 配对）；Anthropic 为 redacted_thinking
   * 的密文载荷（此时 text 为空）：原样持久化并回传，缺块会 400。 */
  signature?: string;
  /** Anthropic redacted_thinking 块的密文载荷（此时 text 为空）：原样持久化并回传，缺块会 400。 */
  redacted?: string;
  provider: string;
}

export interface ToolCallContent {
  type: "tool_call";
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** OpenAI Responses function_call item 的原始 id（fc_xxx）：随块持久化，回放时原样回传，
   * 思维模式端点校验 reasoning↔function_call 配对时需要。旧数据缺失时回放端派生 fc_ id。 */
  itemId?: string;
  /** Provider 不透明签名（Gemini functionCall 的 thoughtSignature）：原样回放才能通过多轮工具校验。 */
  signature?: string;
  /** Provider 分配的调用 id（Gemini functionCall.id）：回放时同时写入 functionCall / functionResponse。 */
  providerId?: string;
}

export interface ToolResultContent {
  type: "tool_result";
  toolCallId: string;
  content: string;
  isError: boolean;
  /** subagent/spawn_swarm 产生的子代理转录 id（<contextRoot>/subagents/<taskId>.json），供 UI 查看转录。 */
  subagentTaskIds?: string[];
  /** subagent/spawn_swarm 逐项终态（index 显式对应 swarm item 序号，subagent 恒为 0）；部分失败/中断后刷新仍可还原每项状态。 */
  subagentTasks?: Array<{ taskId: string; index: number; status: "running" | "done" | "failed"; error?: string }>;
  /** 工具结果附带的媒体块（read_media）：并非所有 provider 都能在 tool 角色内携带媒体，
   * 进 provider 前由各适配层按端点能力投递（anthropic 内联进 tool_result；openai 系拆出
   * 合成 user 消息；见 providers/tool-result-media.ts）。 */
  media?: Array<ImageContent | VideoContent | AudioContent>;
  /** Timeline 任务更新回执：只供 UI 渲染进度卡，不进入 provider 请求。 */
  timeline?: TimelineReceipt;
}

/**
 * 图片块（mediaType 限 image/png|jpeg|webp|gif）。两种形态至少其一：
 * - data：base64 内联（chat 模式 ≤2MB 直接存 messages.jsonl）
 * - ref：sessionDir 相对落盘路径（chat 模式 >2MB 图与生成图；仅 uploads/ 或 generated/ 前缀），
 *   进 provider 前由调用方内联为 data。
 */
export interface ImageContent {
  type: "image";
  mediaType: string;
  data?: string;
  ref?: string;
}

/**
 * 视频块（与 ImageContent 同构；当前仅由 read_media 工具结果携带，见 ToolResultContent.media）。
 * data 为 base64 内联；ref 为 sessionDir 相对落盘路径（进 provider 前由调用方内联为 data）。
 */
export interface VideoContent {
  type: "video";
  mediaType: string;
  data?: string;
  ref?: string;
}

/**
 * 音频块（与 ImageContent 同构；当前由 read_media 工具结果携带）。data 为 base64 内联；
 * ref 为 sessionDir 相对落盘路径。OpenAI Chat 仅支持 wav/mp3，Responses/Gemini 支持更多格式。
 */
export interface AudioContent {
  type: "audio";
  mediaType: string;
  data?: string;
  ref?: string;
}

export interface WebSearchCallContent {
  type: "web_search_call";
  /** 服务端原始 item JSON（id/status/action）：回放时按文档「Pass back as-is」原样回传，
   * 服务端自动恢复搜索结果。 */
  signature: string;
  /** 冗余展示字段（与 signature 内一致，免 UI 解析）。 */
  id: string;
  status?: string;
  /** 产出该 item 的 provider 名：回放归属校验用（与 thinking 块同口径——切换 provider 后
   * 不把上游端点的原始 item 回传给另一家）。旧历史缺该字段时按同源处理。 */
  provider?: string;
}

export type MessageContent = TextContent | ThinkingContent | ToolCallContent | ToolResultContent | ImageContent | VideoContent | AudioContent | WebSearchCallContent;

export interface ChatMessage {
  id: string;
  role: MessageRole;
  content: MessageContent[];
  createdAt: string;
  /** Optional lineage keeps legacy JSONL records readable without migration rewrites. */
  parentId?: string;
  runId?: string;
  turnId?: string;
}

export type PermissionMode = "ask" | "acceptEdits" | "review" | "yolo";
/** review 权限模式的审核模型来源：fast = 快速模型；main = 会话当前 provider/model。 */
type ReviewModel = "fast" | "main";
export interface PermissionRule { tool: string; argumentPrefix?: string }
/** 托管工作区元数据：会话项目目录活在隔离视图（VHDX/qcow2 镜像盘挂载点 / overlayfs merged）上 */
export interface ManagedWorkspaceMeta {
  mode: "managed";
  /** overlayfs = Linux merged 视图（lower=源目录只读，upper 捕获变更） */
  backend: "vhdx" | "qcow2" | "overlayfs";
  originCwd: string;
  /** vhdx/qcow2：基盘镜像路径；overlayfs：stateRoot（<sessionRoot>/overlay） */
  image: string;
  mountPoint: string;
}
/** 下发给 core 的 sandbox.mode（wsb 不下发，由 VM 充当边界；缺省与 landlock 不下发 mode——core 缺省即 AppContainer） */
type SandboxBackendMode = "appcontainer" | "jobobject" | "landlock" | "bubblewrap" | "off";
/** 用户可选的沙盒模式；undefined = appcontainer（Windows 默认档，core 缺省即 AppContainer）/ POSIX 缺省不下发 mode（core 自选默认后端） */
export type SandboxMode = "appcontainer" | "wsb" | "jobobject" | "landlock" | "bubblewrap" | "off";
/** 沙盒网络策略：filtered = core 侧按规则过滤（仅 Windows；Landlock 无网络语义） */
export type SandboxNetwork = "allow" | "deny" | "filtered";
/** 自动 = 每轮用户消息前创建检查点；手动 = 仅由用户显式创建检查点。 */
export type SnapshotMode = "auto" | "manual";
/** 命令解释器后端（用户选择）；default 按平台探测顺序解析：Windows pwsh > Git Bash > cmd，POSIX bash > pwsh > $SHELL。 */
export type ShellBackend = "default" | "pwsh" | "bash" | "cmd";
/** 下发 core exec.run / job.start 的 shellBackend（协议枚举；cmd 映射为 default，bash 另随 shellPath 传绝对路径）。 */
export type CoreShellBackend = "default" | "pwsh" | "bash";
/** Python 运行环境：global = 本机已有环境（默认）；uv-workspace / uv-config = uv 管理的临时虚拟环境（项目工作区 / 配置目录）。 */
export type PythonEnv = "global" | "uv-workspace" | "uv-config";
/** Node 运行环境：global = 本机已有环境（默认）；project = 工作区 node_modules/.bin 前置 PATH；fnm / nvm = 版本管理器激活。 */
export type NodeEnv = "global" | "project" | "fnm" | "nvm";
/** 全局进程树资源限制（Windows Job Object / POSIX RLIMIT；字段缺省时 core 用内置默认值 4096 MB / 64 进程） */
export interface JobObjectLimits {
  memoryMB?: number;
  maxProcesses?: number;
}
/** 会话级 Bind Link 目录绑定（Windows 11 24H2+，bindflt；virtPath 必须落在会话 writeRoots 内，backingPath 必须是已存在目录；创建需管理员权限）。仅显式配置时下发 core。 */
export interface BindLinkSpec {
  virtPath: string;
  backingPath: string;
  readOnly?: boolean;
}
export interface SandboxPolicy {
  enabled: boolean;
  readRoots: string[];
  writeRoots: string[];
  /** AppContainer 额外可写目录；core 会与 cwd 合并、规范化并去重。 */
  allowPaths?: string[];
  denyPaths: string[];
  network: SandboxNetwork;
  /** filtered 网络档：sidecar 代理地址（host:port），由 server 编排层在 configure 时补发。 */
  proxyAddr?: string;
  /** 通用只读授予（≤32；Windows 只读 ACL / Linux 只读规则），filtered 档用于放行 node/sidecar 脚本目录。 */
  readOnlyPaths?: string[];
  mode?: SandboxBackendMode;
  /** 可选 Job Object 覆盖（正整数，上限 1048576 MB / 4096 进程）；不下发时 core 用默认值 */
  jobMemoryMB?: number;
  jobMaxProcesses?: number;
  /** 可选 Bind Link 目录绑定（面向 jobobject/appcontainer 模式；wsb 会话不下发，宿主路径在 VM 内无效）。 */
  bindLinks?: BindLinkSpec[];
}

/** 会话级备选模型（fallback 链）条目：主模型在 run 中可恢复错误重试耗尽后按序切换。 */
export interface FallbackModelEntry {
  provider: string;
  model: string;
}

export interface SessionMeta {
  id: string;
  cwd: string;
  /** 会话类型；undefined = 常规工作区会话。"local" = 本机会话：cwd=HOME、sandboxMode=off（命令直跑宿主机），
   * 文件工具 HOME 外路径走人工审批门（agent-runner authorizeTool），不做快照。 */
  kind?: "local";
  provider: string;
  model: string;
  /** 备选模型链（最多 3 个，校验时剔除与主模型重复或彼此重复项）；仅主循环 run 生效，子代理不继承（子代理走角色模型链）。 */
  fallbackModels?: FallbackModelEntry[];
  thinking?: "adaptive" | "enabled" | "disabled";
  effort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
  /** OpenAI 协议 service_tier（仅模型目录声明且端点支持时下发）。 */
  serviceTier?: string;
  /** OpenAI Responses reasoning.mode（仅模型目录声明 Pro 时下发）。 */
  reasoningMode?: "standard" | "pro";
  /** OpenAI Responses 持续思考（24h 后台任务；仅模型声明 persistentReasoning 时下发）。 */
  persistentReasoning?: boolean;
  agentMode?: "plan" | "code" | "goal";
  permissionMode?: PermissionMode;
  /** review 模式的审核模型来源；undefined = fast。 */
  reviewModel?: ReviewModel;
  permissionRules?: PermissionRule[];
  /** 追加高危命令前缀（全局基线不可删，只能追加）；仅使权限更严。 */
  permissionHighRiskCommands?: string[];
  /** 追加高危工具名（精确匹配）；仅使权限更严。 */
  permissionHighRiskTools?: string[];
  sandbox?: SandboxPolicy;
  /** 用户选择的沙盒模式；undefined = appcontainer（Windows 默认档；POSIX 未选择时不下发 mode） */
  sandboxMode?: SandboxMode;
  /** 沙盒内只读挂载 ~/.ssh（SSH 私钥）；undefined/false = 不挂载。默认关闭：只读不防外泄
   * （沙盒命令可读私钥且网络默认 allow）。 */
  sshCredentials?: boolean;
  /** 沙盒内只读挂载 git/gh 令牌文件（.git-credentials / .config/git/credentials / .config/gh）；
   * undefined/false = 不挂载。默认关闭：只读不防令牌经网络外发；身份配置 .gitconfig 仍默认挂载。 */
  gitCredentials?: boolean;
  /** WSB 会话初始化脚本，内联进 .wsb LogonCommand，先于 owc-exec 执行 */
  setupScript?: string;
  /** 探测到的快照后端名（zfs 附带数据集："zfs:<dataset>"），由 snapshots/index.ts 落盘 */
  snapshotBackend?: string;
  /** 快照创建模式；undefined 为向后兼容的自动模式。 */
  snapshotMode?: SnapshotMode;
  /** 命令解释器；undefined 为向后兼容的 default。 */
  shellBackend?: ShellBackend;
  /** Python 运行环境；undefined = 跟随全局默认（settings 的 pythonEnv，缺省本机环境）。 */
  pythonEnv?: PythonEnv;
  /** Node 运行环境；undefined = 跟随全局默认（settings 的 nodeEnv，缺省本机环境）。 */
  nodeEnv?: NodeEnv;
  /** Agent 预设 id（会话级覆盖）；undefined = 跟随扩展全局 config.preset；`classic` = 强制经典。 */
  preset?: string;
  /** 旧字段（env-sim 人格预设）；仅读取兼容，不再新写入。 */
  persona?: string;
  /** 会话级扩展状态（key=扩展 id，value 为该扩展自定义的 JSON 对象）；通用化替代官方扩展私货字段。 */
  extensionState?: Record<string, Record<string, unknown>>;
  /** 并行子代理（spawn_swarm）开关；true = 注入工具与鼓励段落，undefined/false = 关闭。 */
  swarmEnabled?: boolean;
  /** 会话级内置工具白名单：非空 = 仅暴露名单内内置工具（交互类工具始终保留；未知名静默忽略）。 */
  toolsAllow?: string[];
  /** 会话级内置工具黑名单：在 toolsAllow 结果上再剔除（同样不触及交互类与 MCP/扩展工具）。 */
  toolsDeny?: string[];
  /** 选择性上下文（§4.4）：pin 的消息 id/文件路径（不被驱逐）。 */
  contextPins?: string[];
  /** 上下文排除路径 glob（不进上下文组装/repo map/索引；不是安全边界）。 */
  contextExcludes?: string[];
  /** repo map 自动注入开关；undefined = 关，显式开启（=== true）才注入。 */
  repoMapEnabled?: boolean;
  /** repo map token 预算；undefined = 2048（DEFAULT_REPO_MAP_BUDGET）。 */
  repoMapBudget?: number;
  /** 托管工作区：cwd 指向稀疏镜像盘挂载点，originCwd 为创建时的复制来源（plan §6.4） */
  workspace?: ManagedWorkspaceMeta;
  title: string;
  /** 会话列表置顶；缺省/undefined = 不置顶。 */
  pinned?: boolean;
  /** 手工标签组名（单分组：一个会话属于一个组）；缺省/undefined = 未分组。 */
  group?: string;
  /** 已归档：默认列表不显示，可切到「已归档」查看；缺省/undefined = 未归档。
   *  归档不改变历史与快照，只影响列表展示与空闲资源（索引/监听随归档释放）。 */
  archived?: boolean;
  createdAt: string;
  updatedAt: string;
  /** Current history leaf; absent means a legacy linear session. */
  activeLeafId?: string;
  /** Derived on read when messages.jsonl was recovered or needs attention. Never persisted to meta.json. */
  recovery?: { state: "recovered" | "needs_repair"; message: string };
}

export interface SessionDetail extends SessionMeta {
  messages: ChatMessage[];
  /** UI-visible message count (excludes inj: context injections; may exceed messages.length when paginated) */
  messageCount?: number;
  /** Whether older messages exist beyond the returned page */
  hasMoreMessages?: boolean;
}

/** Paginated message page returned by GET /api/sessions/:id/messages */
export interface MessagesPage {
  messages: ChatMessage[];
  hasMore: boolean;
  totalLines: number;
}
