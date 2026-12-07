import { mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { writeUtf8Atomically } from "../atomic-file.js";
import { isMissing } from "../fs-utils.js";

export type AgentRunState =
  | "accepted"
  | "starting"
  | "snapshotting"
  | "preparing_context"
  | "streaming"
  | "executing_tools"
  | "waiting_permission"
  | "advancing_turn"
  | "settling"
  | "budget_paused"
  | "completed"
  | "failed"
  | "aborted";

export interface AgentRunSnapshot {
  id: string;
  sessionId: string;
  triggerMessageId: string;
  state: AgentRunState;
  turnIndex: number;
  startedAt: string;
  since: string;
  settledAt?: string;
  error?: { code: string; message: string; retryable: boolean };
}

/**
 * Durable, replace-in-place snapshots for the current and historical runs of
 * one session. Message history remains append-only; these files only describe
 * lifecycle truth that can be rebuilt after a browser reconnect.
 */
export class RunStore {
  constructor(private readonly sessionRoot: string) {}

  async write(run: AgentRunSnapshot): Promise<void> {
    const directory = path.join(this.sessionRoot, "runs");
    await mkdir(directory, { recursive: true });
    const serialized = `${JSON.stringify(run, null, 2)}\n`;
    // 每次状态迁移只写 latest.json；历史 run 文件仅在终态落一次。
    // 旧实现每个瞬时状态都写两份，长 run 的磁盘写放大且历史文件从不被读取。
    const writes = [writeUtf8Atomically(path.join(directory, "latest.json"), serialized)];
    if (run.settledAt !== undefined) {
      writes.push(writeUtf8Atomically(path.join(directory, `${run.id}.json`), serialized));
    }
    await Promise.all(writes);
  }

  /** 每个会话最多保留的终态 run 文件数（latest.json 不计）。 */
  static readonly HISTORY_LIMIT = 20;

  /** 清理超过上限的终态 run 文件；按 mtime 保留最新，失败静默（GC 不应影响主流程）。 */
  async prune(limit = RunStore.HISTORY_LIMIT): Promise<void> {
    const directory = path.join(this.sessionRoot, "runs");
    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      return;
    }
    const history = names.filter((name) => name.endsWith(".json") && name !== "latest.json");
    if (history.length <= limit) return;
    const entries = await Promise.all(history.map(async (name) => {
      try {
        const info = await stat(path.join(directory, name));
        return { name, mtimeMs: info.mtimeMs };
      } catch {
        return undefined;
      }
    }));
    const expired = entries
      .filter((entry): entry is { name: string; mtimeMs: number } => entry !== undefined)
      .sort((left, right) => left.mtimeMs - right.mtimeMs)
      .slice(0, Math.max(0, history.length - limit));
    await Promise.all(expired.map((entry) => rm(path.join(directory, entry.name), { force: true }).catch(() => undefined)));
  }

  async readLatest(): Promise<AgentRunSnapshot | undefined> {
    try {
      const value = JSON.parse(await readFile(path.join(this.sessionRoot, "runs", "latest.json"), "utf8")) as AgentRunSnapshot;
      if (!value || typeof value.id !== "string" || typeof value.sessionId !== "string" || typeof value.state !== "string") {
        throw new Error("Invalid run snapshot");
      }
      return value;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }
}
