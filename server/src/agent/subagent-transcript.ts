import { readFile } from "node:fs/promises";
import path from "node:path";
import { isMissing } from "../fs-utils.js";

/** 子代理转录快照（.json）与运行期增量日志（.journal.jsonl）路径。 */
export function subagentTranscriptPaths(contextRoot: string, taskId: string): { snapshotPath: string; journalPath: string } {
  const directory = path.join(contextRoot, "subagents");
  return {
    snapshotPath: path.join(directory, `${taskId}.json`),
    journalPath: path.join(directory, `${taskId}.journal.jsonl`),
  };
}

interface JournalDelta {
  updatedAt?: unknown;
  turns?: unknown;
  toolsUsed?: unknown;
  conclusion?: unknown;
  status?: unknown;
  error?: unknown;
  finishedAt?: unknown;
  appendMessages?: unknown;
}

/**
 * 合并基快照与增量 journal：running 阶段每轮只追加新增消息/元数据（小行 append），
 * 免去每轮整份 JSON 原子重写（长任务 I/O 从 O(n²) 字节降为 O(n)）；终态写完整快照并删 journal。
 * 截断/损坏的最后一行（崩溃现场）忽略，快照本身非法时抛错供路由返回 500。
 */
export function mergeSubagentTranscript(snapshotRaw: string, journalRaw?: string): Record<string, unknown> {
  const parsed = JSON.parse(snapshotRaw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Subagent transcript snapshot is not an object");
  }
  const transcript: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
  const messages = Array.isArray(transcript.messages) ? [...transcript.messages] : [];
  if (journalRaw) {
    for (const line of journalRaw.split("\n")) {
      if (!line.trim()) continue;
      let delta: JournalDelta;
      try {
        const decoded = JSON.parse(line) as unknown;
        if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) continue;
        delta = decoded as JournalDelta;
      } catch {
        continue; // 崩溃时可能留下半行；忽略该行，已完整落盘的增量仍可用
      }
      if (Array.isArray(delta.appendMessages)) messages.push(...delta.appendMessages);
      for (const key of ["updatedAt", "turns", "toolsUsed", "conclusion", "status", "error", "finishedAt"] as const) {
        if (key in delta) transcript[key] = delta[key];
      }
    }
  }
  transcript.messages = messages;
  return transcript;
}

/** 读取子代理转录（存在 journal 时合并）；快照不存在返回 undefined。 */
export async function readSubagentTranscript(contextRoot: string, taskId: string): Promise<Record<string, unknown> | undefined> {
  const { snapshotPath, journalPath } = subagentTranscriptPaths(contextRoot, taskId);
  let snapshotRaw: string;
  try {
    snapshotRaw = await readFile(snapshotPath, "utf8");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  let journalRaw: string | undefined;
  try {
    journalRaw = await readFile(journalPath, "utf8");
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  return mergeSubagentTranscript(snapshotRaw, journalRaw);
}
