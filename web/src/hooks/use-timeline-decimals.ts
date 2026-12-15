import { useExtensionsQuery } from "../app/queries";

/** 读取 timeline 扩展配置 progressDecimals（0–3，默认 2）；扩展尚未加载/停用时回落默认值。 */
export function useTimelineProgressDecimals(): number {
  const extensions = useExtensionsQuery();
  const timeline = Array.isArray(extensions.data) ? extensions.data.find((item) => item.id === "timeline") : undefined;
  const raw = timeline?.config?.progressDecimals;
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.min(3, raw)) : 2;
}
