import type { ReactElement } from "react";
import type { SettingValue } from "../../lib/contracts";
import { ServerSettingsFields } from "./ServerSettingsFields";
import { MODEL_SELECTION_GROUPS, MODELS_TAB_GROUPS } from "./shared";

const ROLE_PARAM_MODE_DEFAULTS: Record<string, string> = {
  Premium: "follow",
  Balanced: "follow",
  Fast: "custom",
  Cheap: "follow",
};

/** 各档单独参数字段所属档位（仅参数来源为「单独设置」时显示） */
const CUSTOM_PARAM_FIELDS: Record<string, string> = {
  roleParamPremiumThinking: "Premium",
  roleParamPremiumEffort: "Premium",
  roleParamBalancedThinking: "Balanced",
  roleParamBalancedEffort: "Balanced",
  roleParamCheapThinking: "Cheap",
  roleParamCheapEffort: "Cheap",
  fastModelThinking: "Fast",
  fastModelEffort: "Fast",
};

/** 模型选择字段可见性：统一参数仅在任一档选「统一设置」时显示；单独参数仅对应档选「单独设置」时显示。 */
function modelSelectionFieldVisible(field: { key: string }, valueOf: (key: string) => SettingValue | null): boolean {
  const readMode = (tier: string): string => {
    const raw = valueOf(`roleParamMode${tier}`);
    return typeof raw === "string" ? raw : (ROLE_PARAM_MODE_DEFAULTS[tier] ?? "follow");
  };
  if (field.key === "roleParamUniformThinking" || field.key === "roleParamUniformEffort") {
    return Object.keys(ROLE_PARAM_MODE_DEFAULTS).some((tier) => readMode(tier) === "uniform");
  }
  const tier = CUSTOM_PARAM_FIELDS[field.key];
  return tier === undefined || readMode(tier) === "custom";
}

/** 模型选择分组字段：渲染在「模型选择」页签（会话默认 + 四档角色 + 快速模型及 thinking/effort）。 */
export function ModelSelectionSection({ onDirtyChange }: { onDirtyChange?(dirty: boolean): void }): ReactElement {
  return (
    <ServerSettingsFields
      showGroup={(groupId) => MODEL_SELECTION_GROUPS.has(groupId)}
      note={["会话默认模型、四档子代理角色模型与参数、快速模型设置；每个档位的参数可选择跟随主模型、使用统一设置或单独设置；子代理未指定角色时默认走平衡档。密钥仅脱敏显示；保存的密钥以明文存放在本机数据目录。", "Session default, four sub-agent role models and their parameters, and fast model settings. Each tier's parameters can follow the main model, use shared parameters, or be set individually; sub-agents default to the balanced tier when no role is given. Secrets are masked here but stored as plain text in the local data directory."]}
      onDirtyChange={onDirtyChange}
      hideGroupHeading
      fieldVisible={modelSelectionFieldVisible}
    />
  );
}

/** 模型目录与同步分组字段：渲染在「模型目录」页签，与服务商配置、模型目录同区。 */
export function ModelCatalogSyncSection({ onDirtyChange }: { onDirtyChange?(dirty: boolean): void }): ReactElement {
  return (
    <ServerSettingsFields
      showGroup={(groupId) => MODELS_TAB_GROUPS.has(groupId)}
      note={["远程模型目录同步设置。", "Remote model catalog sync settings."]}
      onDirtyChange={onDirtyChange}
      hideGroupHeading
    />
  );
}
