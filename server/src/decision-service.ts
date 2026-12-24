import { createLLM, isLLMError, type DecisionRequest, type DecisionResult } from "@snnh/llm-api";
import { withTimeout } from "./http-utils.js";
import type { ProviderProfilesService } from "./provider-profiles.js";
import { isDecisionInterfaceType, type DecisionInterfaceType } from "./providers/interface-types.js";
import { llmApiProviderId } from "./providers/llm-api-provider.js";

/** 决策模型调用入参：provider 必填（对应服务商档案），模型走 llm-api decision 请求。 */
export type DecisionServiceRequest = Omit<DecisionRequest, "provider"> & { provider: string };

const DECISION_TIMEOUT_MS = 120_000;

/**
 * 决策模型服务（@snnh/llm-api 0.4.5 的 systemone / openai-decisions）：
 * 复用已启用服务商档案（Base URL / 路径 / 认证头 / API Key），每次调用现读档案，
 * 配置变更热生效。决策模型不进入对话 ProviderRegistry，只经本服务调用。
 */
export class DecisionService {
  constructor(
    private readonly profiles: ProviderProfilesService,
    private readonly options: { fetch?: typeof fetch } = {},
  ) {}

  async decide(request: DecisionServiceRequest): Promise<DecisionResult> {
    const providerId = request.provider;
    const profile = this.profiles.modelProfiles().find((item) => item.id === providerId);
    if (!profile) throw new Error(`Provider ${providerId} is not configured`);
    if (!profile.enabled) throw new Error(`Provider ${providerId} is disabled`);
    if (!isDecisionInterfaceType(profile.interfaceType)) {
      throw new Error(`Provider ${providerId} is not a decision model provider (interfaceType must be systemone or openai-decisions)`);
    }
    const interfaceType: DecisionInterfaceType = profile.interfaceType;
    const apiProviderId = llmApiProviderId(profile.id);
    const customAuth = profile.authHeader !== undefined || profile.authScheme !== undefined;
    const llm = createLLM({
      version: 1,
      force: true,
      providers: [{
        id: apiProviderId,
        displayName: profile.id,
        interfaceType,
        ...(profile.baseURL ? { baseUrl: profile.baseURL } : {}),
        ...(profile.path ? { path: profile.path } : {}),
        ...(profile.apiKey ? { apiKey: profile.apiKey } : {}),
        ...(customAuth ? { auth: {
          ...(profile.authHeader ? { header: profile.authHeader } : {}),
          ...(profile.authScheme !== undefined ? { scheme: profile.authScheme } : {}),
        } } : {}),
        retry: { maxAttempts: 1 },
      }],
      families: [{ id: "default", provider: apiProviderId, match: ["^"], force: true }],
    }, {
      env: process.env,
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
    });
    try {
      const result = await llm.decide({
        ...request,
        provider: apiProviderId,
        signal: withTimeout(request.signal, DECISION_TIMEOUT_MS),
      });
      // 结果里回传 OWC 服务商名（库内使用映射后的内部 id）。
      return { ...result, provider: providerId };
    } catch (error) {
      if (isLLMError(error)) throw new Error(`决策模型请求失败：${error.message}`);
      throw new Error(`决策模型请求失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
