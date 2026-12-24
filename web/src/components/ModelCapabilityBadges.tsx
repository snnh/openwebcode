import type { ReactElement } from "react";
import type { ModelCapabilities } from "../lib/contracts";
import { useI18n } from "../i18n";
import { Icon } from "./Icon";

/** Compact, read-only capability markers for a model profile. */
export function ModelCapabilityBadges({ capabilities, empty = "dash" }: {
  capabilities: ModelCapabilities;
  empty?: "dash" | "hidden";
}): ReactElement | null {
  const { t } = useI18n();
  const badges: ReactElement[] = [];

  if (capabilities.modalities.includes("image")) {
    badges.push(
      <span className="pill small accent" key="image-input" title={t("图片输入", "Image input")}>
        <Icon name="image" size={11} />
        {t("图片输入", "Image in")}
      </span>,
    );
  }
  if (capabilities.modalities.includes("video")) {
    badges.push(
      <span className="pill small ok" key="video-input" title={t("视频输入", "Video input")}>
        <Icon name="video" size={11} />
        {t("视频输入", "Video in")}
      </span>,
    );
  }
  if (capabilities.modalities.includes("audio")) {
    badges.push(
      <span className="pill small accent" key="audio-input" title={t("音频输入", "Audio input")}>
        <Icon name="audio" size={11} />
        {t("音频输入", "Audio in")}
      </span>,
    );
  }
  if (capabilities.imageOutput) {
    badges.push(
      <span className="pill small ok" key="image-output" title={t("图片输出", "Image output")}>
        <Icon name="image" size={11} />
        {t("图片输出", "Image out")}
      </span>,
    );
  }
  if (capabilities.serviceTiers && capabilities.serviceTiers.length > 0) {
    badges.push(
      <span className="pill small" key="service-tier" title={t(`服务层级：${capabilities.serviceTiers.join("、")}`, `Service tiers: ${capabilities.serviceTiers.join(", ")}`)}>
        <Icon name="layers" size={11} />
        {t("服务层级", "Service tier")}
      </span>,
    );
  }
  if (capabilities.reasoningModes?.includes("pro")) {
    badges.push(
      <span className="pill small accent" key="reasoning-mode" title={t("支持 Responses 推理模式（Standard / Pro）", "Supports Responses reasoning modes (Standard / Pro)")}>
        {t("Pro 推理", "Pro reasoning")}
      </span>,
    );
  }
  if (capabilities.persistentReasoning) {
    badges.push(
      <span className="pill small" key="persistent-reasoning" title={t("支持 24 小时持续思考（后台长任务）", "Supports 24h persistent reasoning (background long-running job)")}>
        <Icon name="clock" size={11} />
        {t("持续思考", "Persistent")}
      </span>,
    );
  }
  if (capabilities.background) {
    badges.push(
      <span className="pill small" key="background" title={t("支持后台任务", "Supports background jobs")}>
        <Icon name="send" size={11} />
        {t("后台", "Background")}
      </span>,
    );
  }
  if (capabilities.decision) {
    badges.push(
      <span className="pill small accent" key="decision" title={t("决策模型（只走决策调用，不参与对话）", "Decision model (decision calls only, not chat)")}>
        <Icon name="layers" size={11} />
        {t("决策模型", "Decision")}
      </span>,
    );
  }

  if (badges.length === 0) return empty === "dash" ? <span className="capability-none">—</span> : null;
  return <span className="capability-badges">{badges}</span>;
}
