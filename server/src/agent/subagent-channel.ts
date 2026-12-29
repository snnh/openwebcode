import { randomUUID } from "node:crypto";
import type { EventBus } from "../events/event-bus.js";

/** 单条代理消息长度上限（与 steering 队列上限一致，防单条消息撑爆主/子代理上下文）。 */
const AGENT_MESSAGE_MAX_CHARS = 8_000;
/** 每个收件箱最多积压的消息条数（防止对端不消费时无限增长）。 */
const AGENT_INBOX_LIMIT = 20;

export interface AgentMessage {
  id: string;
  ts: string;
  from: string;
  to: string;
  text: string;
  source: "agent" | "user";
}

export interface AgentMessageInput {
  from: string;
  to: string;
  text: string;
  source?: "agent" | "user";
}

export class AgentMessageError extends Error {
  constructor(message: string, readonly code: "invalid" | "not_running" | "full") {
    super(message);
    this.name = "AgentMessageError";
  }
}

/** 注入模型上下文时的统一信封：主代理/子代理/用户来源可区分。 */
export function formatAgentMessageForPrompt(message: AgentMessage): string {
  const sender = message.from === "main" ? "main" : message.from === "user" ? "user" : `subagent ${message.from}`;
  return `[message from ${sender}] ${message.text}`;
}

/** 截断超长消息，保留首尾信息不越界。 */
export function truncateAgentMessage(text: string, limit = AGENT_MESSAGE_MAX_CHARS): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…(truncated)`;
}

/**
 * 会话级代理消息通道：主代理（"main"）、运行中的子代理（taskId）与用户（"user"）之间
 * 的点对点消息。子代理收件箱由 runSubAgent 在每轮 provider 调用前 drain 注入为用户消息；
 * 发给 main 的消息由 AgentRunner 交付（运行中进 steering 队列，空闲时经 follow-up 唤醒）。
 * 消息不持久化到独立文件：注入后的内容随子代理转录/主会话消息落盘，事件 subagent.message
 * 只用于实时刷新转录视图。
 */
interface ActiveSubagent {
  /** 所属 Swarm id（普通子代理无此字段）。只有 Swarm 成员与主代理允许互相通信。 */
  swarmId?: string;
}

export class SubagentChannel {
  private readonly inboxes = new Map<string, Map<string, AgentMessage[]>>();
  private readonly active = new Map<string, Map<string, ActiveSubagent>>();

  constructor(private readonly deps: {
    events: EventBus;
    deliverToMain: (sessionId: string, message: AgentMessage) => Promise<void>;
  }) {}

  register(sessionId: string, taskId: string, options: { swarmId?: string } = {}): void {
    let map = this.active.get(sessionId);
    if (!map) {
      map = new Map<string, ActiveSubagent>();
      this.active.set(sessionId, map);
    }
    map.set(taskId, { ...(options.swarmId ? { swarmId: options.swarmId } : {}) });
  }

  unregister(sessionId: string, taskId: string): void {
    const map = this.active.get(sessionId);
    if (map) {
      map.delete(taskId);
      if (map.size === 0) this.active.delete(sessionId);
    }
    const boxes = this.inboxes.get(sessionId);
    if (boxes) {
      boxes.delete(taskId);
      if (boxes.size === 0) this.inboxes.delete(sessionId);
    }
  }

  isActive(sessionId: string, taskId: string): boolean {
    return this.active.get(sessionId)?.has(taskId) === true;
  }

  swarmIdOf(sessionId: string, taskId: string): string | undefined {
    return this.active.get(sessionId)?.get(taskId)?.swarmId;
  }

  activeTaskIds(sessionId: string): string[] {
    return [...(this.active.get(sessionId)?.keys() ?? [])];
  }

  async send(sessionId: string, input: AgentMessageInput): Promise<AgentMessage> {
    const from = input.from.trim();
    const to = input.to.trim();
    const text = input.text.trim();
    if (!from || !to) throw new AgentMessageError("agent message requires non-empty from and to", "invalid");
    if (!text) throw new AgentMessageError("agent message requires a non-empty text", "invalid");
    if (text.length > AGENT_MESSAGE_MAX_CHARS) {
      throw new AgentMessageError(`agent message exceeds ${AGENT_MESSAGE_MAX_CHARS} characters`, "invalid");
    }
    if (to === from) throw new AgentMessageError("agent message recipient must differ from sender", "invalid");
    if (to !== "main") {
      if (!this.isActive(sessionId, to)) throw new AgentMessageError(`Subagent is not running: ${to}`, "not_running");
      const targetSwarm = this.swarmIdOf(sessionId, to);
      if (from !== "user") {
        if (from === "main") {
          if (targetSwarm === undefined) throw new AgentMessageError("send_agent_message only supports running Swarm members; use subagent_wait for ordinary sub-agents", "invalid");
        } else {
          const senderSwarm = this.swarmIdOf(sessionId, from);
          if (senderSwarm === undefined) throw new AgentMessageError("Only Swarm members can send agent messages", "invalid");
          if (targetSwarm !== senderSwarm) throw new AgentMessageError("Swarm members can only message the main agent or members of the same Swarm", "invalid");
        }
      }
    } else if (from !== "user" && this.swarmIdOf(sessionId, from) === undefined) {
      throw new AgentMessageError("Only Swarm members can send messages to the main agent", "invalid");
    }
    const message: AgentMessage = {
      id: `msg_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
      ts: new Date().toISOString(),
      from,
      to,
      text,
      source: input.source ?? "agent",
    };
    if (to === "main") {
      await this.deps.deliverToMain(sessionId, message);
    } else {
      const box = this.box(sessionId, to);
      if (box.length >= AGENT_INBOX_LIMIT) {
        throw new AgentMessageError(`Subagent inbox is full: ${to}`, "full");
      }
      box.push(message);
    }
    this.deps.events.publish({
      source: "agent",
      type: "subagent.message",
      sessionId,
      payload: {
        id: message.id,
        ts: message.ts,
        from: message.from,
        to: message.to,
        text: message.text,
        source: message.source,
        ...(to !== "main" ? { taskId: to } : {}),
      },
    });
    return message;
  }

  drain(sessionId: string, recipient: string): AgentMessage[] {
    const boxes = this.inboxes.get(sessionId);
    const box = boxes?.get(recipient);
    if (!boxes || !box || box.length === 0) return [];
    boxes.delete(recipient);
    if (boxes.size === 0) this.inboxes.delete(sessionId);
    return box;
  }

  forgetSession(sessionId: string): void {
    this.active.delete(sessionId);
    this.inboxes.delete(sessionId);
  }

  private box(sessionId: string, recipient: string): AgentMessage[] {
    let boxes = this.inboxes.get(sessionId);
    if (!boxes) {
      boxes = new Map<string, AgentMessage[]>();
      this.inboxes.set(sessionId, boxes);
    }
    let box = boxes.get(recipient);
    if (!box) {
      box = [];
      boxes.set(recipient, box);
    }
    return box;
  }
}
