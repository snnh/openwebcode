/**
 * matchMedia 响应式 Hook（0.4.0 Phase 5b §6.8）：
 * 移动端正判定用 CSS 媒体查询；JS 侧仅在需要状态联动（如抽屉选中后收起）
 * 时读取同一断点，不做 UA 嗅探。
 */
import { useEffect, useState } from "react";

/**
 * 手机断点：与 styles/layout.css 保持一致。≤768px 走移动布局（抽屉/两行顶栏）。
 * 769–1100px 保留活动栏但侧栏改为覆盖式抽屉（COMPACT_SIDEBAR_BREAKPOINT）；
 * 更宽的桌面才使用常驻侧栏。
 */
export const MOBILE_BREAKPOINT = "(max-width: 768px)";

/**
 * 窄桌面：769–1100px 保留活动栏，但把 280px 的常驻侧栏改为覆盖式抽屉。
 * 避免 769px 时主区只剩 441px、顶栏折成三行、底部面板标签大面积被截。
 */
export const COMPACT_SIDEBAR_BREAKPOINT = "(min-width: 769px) and (max-width: 1100px)";

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query).matches : false,
  );

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return undefined;
    const mql = window.matchMedia(query);
    setMatches(mql.matches);
    const onChange = (event: MediaQueryListEvent): void => setMatches(event.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);

  return matches;
}
