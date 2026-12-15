import { useEffect, useRef, type RefObject } from "react";

/**
 * textarea 自适应高度：内容变化、容器宽度变化（旋转/侧栏开合）与视口变化时
 * 先收 auto 再按 scrollHeight 撑开。传 maxHeightPx 时由 JS 封顶（chat 模式 200px）；
 * 默认时上限交给 CSS max-height，并根据是否真实溢出切换 overflowY（workbench Composer）。
 */
export function useAutosizeTextarea(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  maxHeightPx?: number,
): void {
  const resizeRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const resize = (): void => {
      el.style.height = "auto";
      if (maxHeightPx === undefined) {
        const height = el.scrollHeight;
        if (el.style.height !== `${height}px`) el.style.height = `${height}px`;
        el.style.overflowY = height > el.clientHeight ? "auto" : "hidden";
      } else {
        const height = Math.min(el.scrollHeight, maxHeightPx);
        if (el.style.height !== `${height}px`) el.style.height = `${height}px`;
      }
    };
    resizeRef.current = resize;
    resize();
    window.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("resize", resize);
    let lastWidth = el.clientWidth;
    const observer = typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          // 只对宽度变化重算：自己写 height 触发的观察回调直接返回，避免循环
          if (el.clientWidth === lastWidth) return;
          lastWidth = el.clientWidth;
          resize();
        })
      : undefined;
    observer?.observe(el);
    return () => {
      window.removeEventListener("resize", resize);
      window.visualViewport?.removeEventListener("resize", resize);
      observer?.disconnect();
      resizeRef.current = () => undefined;
    };
  }, [ref, maxHeightPx]);
  // 内容变化只触发一次重算，不重建监听器/ResizeObserver（避免每次击键强制布局 + 重新观察）
  useEffect(() => {
    resizeRef.current();
  }, [value]);
}
