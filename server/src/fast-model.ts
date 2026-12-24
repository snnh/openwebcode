import { randomUUID } from "node:crypto";
import type { EffortLevel, ThinkingMode } from "./context/model-profile.js";
import type { RoleModelParams, RoleParamMode } from "./config.js";
import type { ProviderRegistry } from "./providers/provider.js";
import { streamProviderTurn } from "./providers/retry.js";
import { ProviderTurnAccumulator } from "./providers/turn-accumulator.js";
import { withTimeout } from "./http-utils.js";

export interface FastModelConfig {
  provider: string;
  model: string;
  thinking?: ThinkingMode;
  effort?: EffortLevel;
  /** 快速档参数模式（settings roleParamModeFast）：follow 时若调用方传入会话主模型参数则覆盖
   * thinking/effort；无会话参数（扩展调用）仍用此处的 thinking/effort 作为兜底。 */
  paramMode?: RoleParamMode;
  /** 单次模型尝试的超时上限（毫秒）；缺省 60s（见 DEFAULT_FAST_MODEL_TIMEOUT_MS）。
   * 由设置项 fastModelTimeoutMs 驱动（热生效），慢速思考型模型可调大。 */
  timeoutMs?: number;
}

/** 快速模型单次尝试的默认超时（60s）：设置项 fastModelTimeoutMs 缺省值，单一来源。 */
export const DEFAULT_FAST_MODEL_TIMEOUT_MS = 60_000;

interface FastModelCompletion {
  text: string;
  usage: { inputTokens: number; outputTokens: number };
}

interface FastModelAttempt {
  text: string;
  thinking: string;
  usage: { inputTokens: number; outputTokens: number };
  stopReason: string | undefined;
}

/** Internal low-latency completion client backed by the normal provider
 * registry. Credentials, interface type, and endpoint always come from the
 * selected named model provider; the fast-model setting only selects a model
 * and request parameters. */
export class FastModelClient {
  private config: FastModelConfig | undefined;

  constructor(private readonly providers: ProviderRegistry, config?: FastModelConfig) {
    this.config = config;
  }

  setConfig(config: FastModelConfig | undefined): void {
    this.config = config;
  }

  get configured(): boolean {
    return this.config !== undefined;
  }

  get provider(): string | undefined {
    return this.config?.provider;
  }

  get model(): string | undefined {
    return this.config?.model;
  }

  /** 解析本次请求实际下发的 thinking/effort：follow 且提供了会话主模型参数时跟随之，否则用配置值。 */
  resolvedParams(main?: RoleModelParams): RoleModelParams {
    const config = this.config;
    if (!config) return {};
    const source = config.paramMode === "follow" && main !== undefined ? main : config;
    return {
      ...(source.thinking ? { thinking: source.thinking } : {}),
      ...(source.effort ? { effort: source.effort } : {}),
    };
  }

  async complete(input: { system: string; prompt: string; maxTokens: number }, main?: RoleModelParams): Promise<FastModelCompletion> {
    const config = this.config;
    if (!config) throw new Error("快速模型未配置");
    // 无全局输出上限：maxTokens 由调用方按任务显式指定
    let attempt = await this.singleAttempt(config, input, main);
    if (attempt.text.trim() === "" && attempt.stopReason === "max_tokens") {
      // 思考型模型把预算全烧在推理上时正文可能为空：翻倍预算重试一次（不循环），usage 合并累加
      const retried = await this.singleAttempt(config, { ...input, maxTokens: input.maxTokens * 2 }, main);
      attempt = {
        ...retried,
        usage: {
          inputTokens: attempt.usage.inputTokens + retried.usage.inputTokens,
          outputTokens: attempt.usage.outputTokens + retried.usage.outputTokens,
        },
      };
    }
    // 思考模型常把结论放在推理通道：正文为空时用 thinking 兜底（与 compact-vault 直连路径同款）
    const text = attempt.text.trim() !== "" ? attempt.text : attempt.thinking.trim();
    if (text === "") throw new Error("快速模型返回为空");
    return { text, usage: attempt.usage };
  }

  /** 单次调用：走 streamProviderTurn（小 maxAttempts），事件到达即折叠正文/推理/usage。 */
  private async singleAttempt(
    config: FastModelConfig,
    input: { system: string; prompt: string; maxTokens: number },
    main?: RoleModelParams,
  ): Promise<FastModelAttempt> {
    const provider = this.providers.get(config.provider);
    if (!provider) throw new Error(`快速模型服务商不可用：${config.provider}`);
    const params = this.resolvedParams(main);
    try {
      // 与主循环同一条重试路径（小 maxAttempts）：瞬时限流/半开连接可自愈，不再一次失败即报错
      const accumulator = new ProviderTurnAccumulator({
        providerName: provider.name,
        dedupeLabel: "fast-model",
      });
      await streamProviderTurn(provider, {
        model: config.model,
        ...(params.thinking ? { thinking: params.thinking } : {}),
        ...(params.effort ? { effort: params.effort } : {}),
        system: input.system,
        messages: [{
          id: randomUUID(),
          role: "user",
          content: [{ type: "text", text: input.prompt }],
          createdAt: new Date().toISOString(),
        }],
        tools: [],
        maxTokens: input.maxTokens,
        signal: withTimeout(undefined, config.timeoutMs ?? DEFAULT_FAST_MODEL_TIMEOUT_MS),
      }, {
        maxAttempts: 2,
        // 重试 attempt 从头重推 delta：丢掉上一 attempt 已折叠的块。
        onRetry: () => accumulator.reset(),
        onEvent: (event) => accumulator.push(event),
      });
      if (accumulator.stopReason === "refusal" || accumulator.stopReason === "error") {
        throw new Error(`模型停止原因：${accumulator.stopReason}`);
      }
      const usage = accumulator.usages.reduce((total, event) => ({
        inputTokens: total.inputTokens + event.inputTokens,
        outputTokens: total.outputTokens + event.outputTokens,
      }), { inputTokens: 0, outputTokens: 0 });
      return {
        text: accumulator.text,
        thinking: accumulator.thinking,
        usage,
        stopReason: accumulator.stopReason,
      };
    } catch (error) {
      throw new Error(`快速模型请求失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
