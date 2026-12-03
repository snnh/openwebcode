import type { CoreClientLike, ExecResult } from "../core-client.js";
import type { ShellBackend } from "../sessions/types.js";
import { decodeProcessOutputChunks, type EncodedProcessOutput } from "./output-decoder.js";
import { coreExecShell } from "./shell-detect.js";

interface BackgroundTaskInfo {
  taskId: string;
  sessionId: string;
  cmd: string;
  cwd: string;
  status: "running" | "done" | "failed" | "stopped";
  exitCode?: number;
  startedAt: string;
  finishedAt?: string;
}

interface TaskEntry {
  info: BackgroundTaskInfo;
  output: EncodedProcessOutput[];
  outputBytes: number;
  nextOutputSeq: number;
  truncated: boolean;
  client: CoreClientLike;
  settled: boolean;
  /** 完成态 TTL 驱逐定时器（unref，不拖住进程退出） */
  evictTimer?: NodeJS.Timeout;
}

/** 后台任务内存策略（按运行模式注入；缺省保持历史 256KB/1h/不限总量）。 */
export interface BackgroundTaskMemoryPolicy {
  /** 单任务输出环形缓冲字节上限。 */
  maxOutputBytes: number;
  /** 完成态驻留 TTL（毫秒）。 */
  finishedTtlMs: number;
  /** 全部任务输出缓冲总字节上限；超出时先驱逐最旧的已结束任务。 */
  totalOutputBytes: number;
}

export interface BackgroundTaskMemoryStats {
  tasks: number;
  running: number;
  settled: number;
  outputBytes: number;
  maxTotalOutputBytes: number;
  overBudget: boolean;
}

/** core 客户端生命周期观察者：内存预算/指标据此登记与注销独立 core 进程。 */
export interface BackgroundTaskClientObserver {
  created(client: CoreClientLike, sessionId: string): void;
  released(client: CoreClientLike): void;
}

/**
 * 每个后台任务独占一个 core 进程。registry 通过 coreFactory 为该任务启动独立 CoreClient，
 * 走与主循环相同的 configureSession + sandbox 策略，然后发起 run 但不 await。
 * 主循环的 core 连接完全不受影响。
 *
 * 输出环形缓冲：每任务原始字节总量上限 256KB，超限丢头部（记 truncated 标志）。
 * 保留字节至读取时再解码，避免多字节 UTF-8/GBK 字符恰好被 pipe 分片时变成替换字符。
 * 终态 entry 不永久驻留：stopForSession（会话删除）purge 该会话全部 entry，其余终态
 * entry 按 TTL（默认 1 小时）驱逐。
 * task_stop 即 kill 该任务专属 CoreClient 进程（Windows Job Object KILL_ON_JOB_CLOSE 保证
 *  kill core 进程即杀尽孙进程树）。posix 平台 kill 后孙进程可能孤儿化。
 */
/** 每会话未读提示上限（未 drain 时的驻留保护）。 */
const MAX_NOTICES_PER_SESSION = 20;

export class BackgroundTaskRegistry {
  private readonly tasks = new Map<string, TaskEntry>();
  private readonly notices = new Map<string, string[]>();
  /** 全部任务输出字节总数（与 entry.outputBytes 同步维护，避免每次 stats 全表求和）。 */
  private totalOutputBytes = 0;
  private memoryPolicy: (() => BackgroundTaskMemoryPolicy) | undefined;
  private clientObserver: BackgroundTaskClientObserver | undefined;

  constructor(
    private readonly coreFactory: () => CoreClientLike,
    private readonly configureSession: (client: CoreClientLike, sessionId: string, cwd: string) => Promise<void>,
    private readonly onFinished?: (info: BackgroundTaskInfo) => void,
    /** 完成态 entry 的驻留 TTL（测试可注入小值）；到期驱逐，防输出缓冲无限期占内存 */
    private readonly finishedTtlMs = 60 * 60_000,
    /** 任务成功发起（core 连接与沙盒配置完成、run 已下发）后回调；供 WS 即时通知，替代前端盲轮询 */
    private readonly onStarted?: (info: BackgroundTaskInfo) => void,
  ) {}

  /** 注入按运行模式现读的内存策略；未注入时沿用构造参数/历史默认值。 */
  setMemoryPolicy(policy: () => BackgroundTaskMemoryPolicy): void {
    this.memoryPolicy = policy;
  }

  /** 注入 core 生命周期观察者（内存预算/指标登记）。 */
  setClientObserver(observer: BackgroundTaskClientObserver | undefined): void {
    this.clientObserver = observer;
  }

  /** 当前生效策略：模式策略优先，否则回退构造参数与历史默认值。 */
  private policy(): BackgroundTaskMemoryPolicy {
    return this.memoryPolicy?.() ?? {
      maxOutputBytes: 256 * 1024,
      finishedTtlMs: this.finishedTtlMs,
      totalOutputBytes: Number.MAX_SAFE_INTEGER,
    };
  }

  stats(): BackgroundTaskMemoryStats {
    let running = 0;
    let settled = 0;
    for (const entry of this.tasks.values()) {
      if (entry.settled) settled += 1;
      else running += 1;
    }
    const maxTotalOutputBytes = this.policy().totalOutputBytes;
    return {
      tasks: this.tasks.size,
      running,
      settled,
      outputBytes: this.totalOutputBytes,
      maxTotalOutputBytes,
      overBudget: this.totalOutputBytes > maxTotalOutputBytes,
    };
  }

  async start(opts: {
    sessionId: string;
    taskId: string;
    cmd: string;
    cwd: string;
    timeoutMs?: number;
    shellBackend?: ShellBackend;
  }): Promise<BackgroundTaskInfo> {
    const { sessionId, taskId, cmd, cwd, timeoutMs, shellBackend } = opts;
    const client = this.coreFactory();
    const info: BackgroundTaskInfo = {
      taskId,
      sessionId,
      cmd,
      cwd,
      status: "running",
      startedAt: new Date().toISOString(),
    };

    const entry: TaskEntry = {
      info,
      output: [],
      outputBytes: 0,
      nextOutputSeq: 0,
      truncated: false,
      client,
      settled: false,
    };
    this.tasks.set(taskId, entry);

    // 收集输出
    client.on("event", (event: { type: string; payload?: { execId?: string; stream?: string; data?: string; seq?: number } }) => {
      if (event.type === "exec.output" && event.payload?.data && typeof event.payload.data === "string") {
        const seq = typeof event.payload.seq === "number" ? event.payload.seq : entry.nextOutputSeq;
        this.appendOutput(entry, {
          stream: event.payload.stream ?? "stdout",
          data: event.payload.data,
          seq,
        });
        entry.nextOutputSeq = Math.max(entry.nextOutputSeq, seq + 1);
      }
    });

    // 启动 core 连接；失败时移除 entry 并停掉 client，避免泄漏未配置完成的任务与进程
    try {
      await client.start();
      await this.configureSession(client, sessionId, cwd);
    } catch (error) {
      this.deleteEntry(taskId, entry);
      try {
        await client.stop();
      } catch {
        // 清理失败的进程不影响原始错误抛出
      }
      throw error;
    }

    // 握手期间可能被 stop/stopForSession 标记终态：不再登记/起跑，直接收掉 core。
    if (entry.settled) {
      try {
        await client.stop();
      } catch {
        // 已停止的 core 再停一次失败不影响返回
      }
      return info;
    }
    // 握手/配置完成后再登记：避免内存采样在 core 尚未握手时调 stats 触发额外 spawn。
    this.clientObserver?.created(client, sessionId);
    // 发起 run（不 await），完成后处理终态；run 同步抛错也回填失败终态。
    try {
      void client.run({ sessionId, execId: taskId, cmd, cwd, ...(timeoutMs === undefined ? {} : { timeoutMs }), ...coreExecShell(shellBackend ?? "default") })
        .then((result: ExecResult) => this.finish(entry, "done", result.exitCode))
        .catch((error: Error) => {
          if (entry.settled) return; // 已由 stop 标记为 stopped
          this.finish(entry, "failed", undefined, error.message);
        });
    } catch (error) {
      this.finish(entry, "failed", undefined, error instanceof Error ? error.message : String(error));
    }

    this.onStarted?.(info);
    return info;
  }

  get(taskId: string): (BackgroundTaskInfo & { output: string; truncated?: boolean }) | undefined {
    const entry = this.tasks.get(taskId);
    if (!entry) return undefined;
    const output = decodeProcessOutputChunks(entry.output).map((chunk) => chunk.data).join("");
    return { ...entry.info, output, ...(entry.truncated ? { truncated: true } : {}) };
  }

  listForSession(sessionId: string): BackgroundTaskInfo[] {
    const result: BackgroundTaskInfo[] = [];
    for (const entry of this.tasks.values()) {
      if (entry.info.sessionId === sessionId) {
        result.push(entry.info);
      }
    }
    return result;
  }

  /** Snapshot/managed-workspace mutations must not unmount a directory used by a task's dedicated core process. */
  hasRunningForSession(sessionId: string): boolean {
    for (const entry of this.tasks.values()) {
      if (entry.info.sessionId === sessionId && !entry.settled && entry.info.status === "running") return true;
    }
    return false;
  }

  async stop(taskId: string): Promise<boolean> {
    const entry = this.tasks.get(taskId);
    if (!entry) return false;
    if (entry.settled) return true;
    entry.settled = true;
    entry.info.status = "stopped";
    entry.info.finishedAt = new Date().toISOString();
    try {
      await entry.client.stop();
    } catch {
      // 停止进程时的异常不影响状态标记
    }
    this.clientObserver?.released(entry.client);
    this.pushNotice(entry.info.sessionId, `后台任务 ${taskId} 已停止`);
    this.onFinished?.(entry.info);
    this.scheduleEviction(taskId, entry);
    return true;
  }

  /** 二级内存压缩：释放全部已结束任务的输出缓冲（运行中任务不动）；返回释放条数。 */
  clearSettled(): number {
    let released = 0;
    for (const [taskId, entry] of [...this.tasks]) {
      if (!entry.settled) continue;
      this.deleteEntry(taskId, entry);
      released += 1;
    }
    return released;
  }

  async stopForSession(sessionId: string): Promise<void> {
    const promises: Promise<void>[] = [];
    for (const [taskId, entry] of this.tasks) {
      if (entry.info.sessionId === sessionId && !entry.settled) {
        promises.push(this.stop(taskId).then(() => undefined));
      }
    }
    await Promise.all(promises);
    // 会话删除后该会话的任务 entry（含至多 256KB 输出缓冲）一并 purge，不再驻留内存
    for (const [taskId, entry] of this.tasks) {
      if (entry.info.sessionId !== sessionId) continue;
      this.deleteEntry(taskId, entry);
    }
    this.notices.delete(sessionId);
  }

  drainNotices(sessionId: string): string[] {
    const notices = this.notices.get(sessionId);
    if (!notices) return [];
    this.notices.delete(sessionId);
    return notices;
  }

  async shutdown(): Promise<void> {
    const promises: Promise<void>[] = [];
    for (const [, entry] of this.tasks) {
      if (!entry.settled) {
        entry.settled = true;
        promises.push(
          (async () => {
            try {
              await entry.client.stop();
            } catch {
              // 关停时忽略单个进程异常
            }
          })(),
        );
      }
    }
    await Promise.all(promises);
    for (const [, entry] of this.tasks) {
      if (entry.evictTimer) clearTimeout(entry.evictTimer);
      this.clientObserver?.released(entry.client);
    }
    this.tasks.clear();
    this.notices.clear();
    this.totalOutputBytes = 0;
  }

  private finish(entry: TaskEntry, status: "done" | "failed", exitCode?: number, errorMessage?: string): void {
    if (entry.settled) return;
    entry.settled = true;
    entry.info.status = status;
    if (exitCode !== undefined) entry.info.exitCode = exitCode;
    entry.info.finishedAt = new Date().toISOString();

    const cmdPreview = entry.info.cmd.length > 80 ? entry.info.cmd.slice(0, 80) + "..." : entry.info.cmd;
    const notice = status === "failed"
      ? `后台任务 ${entry.info.taskId} 失败：${errorMessage ?? "未知错误"}（${cmdPreview}）`
      : `后台任务 ${entry.info.taskId} 已结束（exit ${exitCode}）：${cmdPreview}`;
    this.pushNotice(entry.info.sessionId, notice);

    // 释放 core 进程（进程退出后从内存预算登记中注销；entry 仅保留输出到 TTL）。
    // 等 stop 完成再注销，避免把仍在退出的 RSS 提前从预算口径里抹掉。
    void entry.client.stop()
      .catch(() => undefined)
      .finally(() => this.clientObserver?.released(entry.client));

    this.onFinished?.(entry.info);
    this.scheduleEviction(entry.info.taskId, entry);
    this.enforceTotalOutputBudget();
  }

  /** 完成态 entry 的 TTL 驱逐：输出缓冲不能无限期留在 Map 里；unref 防定时器拖住进程退出。 */
  private scheduleEviction(taskId: string, entry: TaskEntry): void {
    if (entry.evictTimer) clearTimeout(entry.evictTimer);
    entry.evictTimer = setTimeout(() => {
      // 仅驱逐仍处于终态的同一个 entry（防御 entry 被替换时误删）
      if (this.tasks.get(taskId) === entry && entry.settled) this.deleteEntry(taskId, entry);
    }, this.policy().finishedTtlMs);
    entry.evictTimer.unref();
  }

  /** 删除 entry 并同步输出总字节记账；调用方负责先清定时器或由这里统一清。 */
  private deleteEntry(taskId: string, entry: TaskEntry): void {
    if (entry.evictTimer) {
      clearTimeout(entry.evictTimer);
      delete entry.evictTimer;
    }
    if (this.tasks.get(taskId) === entry) this.tasks.delete(taskId);
    this.totalOutputBytes = Math.max(0, this.totalOutputBytes - entry.outputBytes);
    entry.outputBytes = 0;
    entry.output = [];
  }

  /** 输出总量超预算时只驱逐已结束任务（运行中任务的尾部输出保留）；从最旧完成态开始。 */
  private enforceTotalOutputBudget(): void {
    const limit = this.policy().totalOutputBytes;
    if (!Number.isFinite(limit) || this.totalOutputBytes <= limit) return;
    const settled = [...this.tasks.entries()]
      .filter(([, entry]) => entry.settled)
      .sort((a, b) => (a[1].info.finishedAt ?? a[1].info.startedAt).localeCompare(b[1].info.finishedAt ?? b[1].info.startedAt));
    for (const [taskId, entry] of settled) {
      if (this.totalOutputBytes <= limit) break;
      this.deleteEntry(taskId, entry);
    }
  }

  private pushNotice(sessionId: string, notice: string): void {
    const list = this.notices.get(sessionId) ?? [];
    list.push(notice);
    // 未 drain 的提示按会话设上限：会话长期保留（不删）时也不会无限攒字符串；
    // 前端只消费最近几条，丢弃最早的与既有语义一致。
    if (list.length > MAX_NOTICES_PER_SESSION) list.splice(0, list.length - MAX_NOTICES_PER_SESSION);
    this.notices.set(sessionId, list);
  }

  private appendOutput(entry: TaskEntry, chunk: EncodedProcessOutput): void {
    // entry 已被 TTL/会话删除 purge 后，迟到的 core 输出不得再计入总账。
    if (this.tasks.get(entry.info.taskId) !== entry) return;
    const maxOutputBytes = this.policy().maxOutputBytes;
    const raw = Buffer.from(chunk.data, "base64");
    const previousBytes = entry.outputBytes;
    if (raw.length >= maxOutputBytes) {
      // Core normally emits 4KB frames, but preserve the tail if an injected or
      // future transport frame is larger than the entire ring buffer.
      const tail = raw.subarray(raw.length - maxOutputBytes);
      entry.output = [{ ...chunk, data: tail.toString("base64") }];
      entry.outputBytes = tail.length;
      entry.truncated = true;
    } else {
      const byteLength = raw.length;
      entry.output.push(chunk);
      entry.outputBytes += byteLength;
      while (entry.outputBytes > maxOutputBytes && entry.output.length > 0) {
        const oldest = entry.output.shift()!;
        entry.outputBytes -= Buffer.from(oldest.data, "base64").length;
        entry.truncated = true;
      }
    }
    this.totalOutputBytes = Math.max(0, this.totalOutputBytes + entry.outputBytes - previousBytes);
    this.enforceTotalOutputBudget();
  }
}
