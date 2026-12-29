import type { ChatMessage } from "./message";

/** GET /api/sessions/:id/subagents/:taskId 响应：runSubAgent 边跑边落盘的子代理转录 */
export interface SubagentTranscript {
  id: string;
  prompt: string;
  agent?: string;
  startedAt: string;
  /** 最近一次写入时间：运行中的转录会按轮次/工具批次持续刷新。 */
  updatedAt?: string;
  /** 终态写入时间；运行中缺省。 */
  finishedAt?: string;
  /** 运行状态：旧转录/导入转录可能缺省，由实时运行状态兜底。 */
  status?: "running" | "done" | "failed";
  /** 失败原因（status=failed 时）。 */
  error?: string;
  turns: number;
  toolsUsed: string[];
  conclusion: string;
  messages: ChatMessage[];
}

/** swarm 批量派生中的单项序号（WS 事件与实时状态共用） */
export interface SubagentSwarmRef {
  index: number;
  total: number;
}

/** WS 事件 subagent.started 的 payload */
export interface SubagentStartedEvent {
  toolCallId: string;
  taskId: string;
  prompt: string;
  agent?: string;
  /** 子代理角色档（subagent/spawn_swarm 的 role 参数生效档；未指定时缺省）。 */
  role?: string;
  /** 实际生效模型（角色档/自定义 frontmatter 解析后）。 */
  model?: string;
  swarm?: SubagentSwarmRef;
  /** 后台运行（subagent background=true）：主代理不等它即返回，完成时自动通知主代理。 */
  background?: boolean;
}

/** WS 事件 subagent.progress 的 payload（仅元数据：轮次与已用工具，不含文本） */
export interface SubagentProgressEvent {
  toolCallId: string;
  taskId: string;
  turns: number;
  toolsUsed: string[];
  swarm?: SubagentSwarmRef;
}

/** WS 事件 subagent.finished 的 payload */
export interface SubagentFinishedEvent {
  toolCallId: string;
  taskId: string;
  status: "done" | "failed";
  turns?: number;
  toolsUsed?: string[];
  error?: string;
  swarm?: SubagentSwarmRef;
}

/** 客户端按会话维护的子代理运行状态（实时事件驱动，终态保留供子代理面板展示会话级历史；消息轨道卡片与面板共用） */
export interface LiveSubagentRun {
  taskId: string;
  toolCallId: string;
  prompt: string;
  agent?: string;
  role?: string;
  model?: string;
  swarm?: SubagentSwarmRef;
  /** 后台运行（subagent background=true）。 */
  background?: boolean;
  status: "running" | "done" | "failed";
  turns: number;
  toolsUsed: string[];
  error?: string;
}

/** WS 事件 subagent.synthesis 的 payload（spawn_swarm 合成轮；phase=started/finished） */
export interface SubagentSynthesisEvent {
  toolCallId: string;
  phase: "started" | "finished";
  model?: string;
  provider?: string;
  status?: "done" | "failed";
  error?: string;
}

/** 客户端按会话维护的 swarm 合成轮状态（sessionId → toolCallId → 条目） */
export interface LiveSubagentSynthesis {
  toolCallId: string;
  status: "running" | "done" | "failed";
  model?: string;
  error?: string;
}

/** GET /api/agents 响应项：内置与自定义子代理类型 */
export interface AgentInfo {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
}

/** GET /api/agents 响应 */
export interface AgentListResponse {
  agents: AgentInfo[];
}

/** POST /api/sessions/:id/subagents 202 响应（手动启动子代理）；toolCallId = "manual-" + taskId */
export interface StartSubagentResponse {
  taskId: string;
  toolCallId: string;
}

/** POST /api/sessions/:id/subagents/:taskId/messages 202 响应：用户要求已入队等待子代理下一轮读取 */
export interface SendSubagentMessageResponse {
  ok: true;
  id: string;
  taskId: string;
}
