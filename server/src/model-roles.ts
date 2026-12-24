import type { ModelSelection, RoleModelParams, RoleParamMode } from "./config.js";
import type { EffortLevel, ThinkingMode } from "./context/model-profile.js";
import type { ProviderRegistry } from "./providers/provider.js";
import type { SettingsService } from "./settings-service.js";

/** 子代理模型角色四档：premium（极致）/ balanced（平衡）/ fast（快速）/ cheap（廉价）。 */
export type ModelRole = "premium" | "balanced" | "fast" | "cheap";

export const MODEL_ROLES: readonly ModelRole[] = ["premium", "balanced", "fast", "cheap"];

export function isModelRole(value: string): value is ModelRole {
  return (MODEL_ROLES as readonly string[]).includes(value);
}

/**
 * 角色 → 生效 provider+model 的解析器。每次调用现读 settings.effective()，
 * settings 热更新即生效，无需显式热应用回调。
 *
 * 存在性校验语义（选定并固定）：角色指向的 provider 已注销/未注册时返回 undefined
 * 而非抛错——角色是可选优化，失效后调用方沿回落链继续（balanced → 会话默认）；
 * 这与显式指定 provider 时的 "Provider X is not configured" 报错刻意区分开。
 */
export class ModelRoleResolver {
  constructor(
    private readonly settings: SettingsService | undefined,
    private readonly providers: ProviderRegistry,
  ) {}

  /** fast 档直接读现有 fastModel 配置；其余档读 roleModels。* 未配置或 provider 已注销返回 undefined。 */
  resolve(role: ModelRole): ModelSelection | undefined {
    const config = this.settings?.effective();
    if (!config) return undefined;
    const selection = role === "fast"
      ? (config.fastModel ? { provider: config.fastModel.provider, model: config.fastModel.model } : undefined)
      : config.roleModels?.[role];
    if (!selection || !this.providers.get(selection.provider)) return undefined;
    return { provider: selection.provider, model: selection.model };
  }

  /**
   * 解析某档实际生效的请求参数（thinking/effort）：
   * - follow：跟随会话主模型参数（main 为空则不下发）；
   * - uniform：使用统一档位参数；
   * - custom：使用该档单独参数（快速档沿用 fastModelThinking/fastModelEffort）。
   * 未配置 roleParams 的旧配置按 follow 处理（快速档按 fastModel 参数）。
   */
  resolveParams(role: ModelRole, main: RoleModelParams = {}): RoleModelParams {
    const config = this.settings?.effective();
    if (!config) return compactParams(main);
    const roleParams = config.roleParams;
    const mode: RoleParamMode = roleParams?.modes?.[role] ?? (role === "fast" ? "custom" : "follow");
    if (mode === "follow") return compactParams(main);
    if (mode === "uniform") return compactParams(roleParams?.uniform);
    const custom = roleParams?.custom?.[role];
    if (custom) return compactParams(custom);
    if (role === "fast" && config.fastModel) {
      return compactParams({
        ...(config.fastModel.thinking ? { thinking: config.fastModel.thinking } : {}),
        ...(config.fastModel.effort ? { effort: config.fastModel.effort } : {}),
      });
    }
    return compactParams(main);
  }

  /**
   * 解析角色模型与对应参数：角色未配置时按既有回落链（role → balanced → 调用方会话默认），
   * 参数跟随实际命中的档位（命中会话默认时走 follow 主模型参数）。
   */
  resolveRole(role: ModelRole, main: RoleModelParams = {}): (ModelSelection & RoleModelParams) | undefined {
    const own = this.resolve(role);
    if (own) return { ...own, ...this.resolveParams(role, main) };
    if (role === "balanced") return undefined;
    const balanced = this.resolve("balanced");
    return balanced ? { ...balanced, ...this.resolveParams("balanced", main) } : undefined;
  }

  /** 回落链由调用方提供终点：角色未配置 → balanced → fallback（通常是会话默认，调用方组合）。 */
  resolveWithFallback(role: ModelRole, fallback: ModelSelection | undefined): ModelSelection | undefined {
    return this.resolve(role) ?? (role === "balanced" ? undefined : this.resolve("balanced")) ?? fallback;
  }
}

function compactParams(params: RoleModelParams | undefined): RoleModelParams {
  if (!params) return {};
  const thinking: ThinkingMode | undefined = params.thinking === "adaptive" || params.thinking === "enabled" || params.thinking === "disabled"
    ? params.thinking
    : undefined;
  const effort: EffortLevel | undefined = params.effort === "minimal" || params.effort === "low" || params.effort === "medium"
    || params.effort === "high" || params.effort === "xhigh" || params.effort === "max" || params.effort === "ultra"
    ? params.effort
    : undefined;
  return { ...(thinking ? { thinking } : {}), ...(effort ? { effort } : {}) };
}

