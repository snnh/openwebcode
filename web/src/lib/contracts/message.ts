export interface MessageContent {
  type: "text" | "thinking" | "tool_call" | "tool_result" | "image" | "video" | "audio" | "web_search_call";
  text?: string;
  provider?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  toolCallId?: string;
  content?: string;
  isError?: boolean;
  mediaType?: string;
  data?: string;
  /** image 块引用形态（与 data 二选一）：uploads/|generated/ 相对路径，经 images 路由取字节。 */
  ref?: string;
  /** tool_result 附带的媒体块（read_media）：data 为 base64 内联；展示侧可按需渲染。 */
  media?: Array<{ type: "image" | "video" | "audio"; mediaType: string; data?: string; ref?: string }>;
  /** subagent/spawn_swarm 工具结果携带的子代理转录 id 列表 */
  subagentTaskIds?: string[];
  /** subagent/spawn_swarm 逐项终态（index 显式对应 swarm item 序号）；优先于 isError 启发式 */
  subagentTasks?: Array<{ taskId: string; index: number; status: "running" | "done" | "failed"; error?: string; role?: string; model?: string }>;
  /** web_search_call 块：服务端原始 item JSON（id/status/action），仅展示用 */
  signature?: string;
  /** web_search_call 块：状态（in_progress/completed/failed） */
  status?: string;
  /** Timeline 任务更新回执：仅展示，不进入 provider 请求。 */
  timeline?: import("./timeline").TimelineReceipt;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  content: MessageContent[];
  createdAt: string;
}

/** @文件引用：消息发送时附带的工作区文件路径，server 在 appendMessage 前读取并注入为前置 text 块 */
export interface MessageAttachment {
  path: string;
}
