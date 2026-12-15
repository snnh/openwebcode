import { StrictMode, lazy, Suspense, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./app/App";
import { useRoute } from "./app/router";
import { AuthGate } from "./components/AuthGate";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { LoadingFallback } from "./components/LoadingFallback";
import { installBootGuards } from "./lib/crash-log";
import { I18nProvider } from "./i18n";
import { LazyMotion, domAnimation } from "motion/react";
import { applyAppearance } from "./lib/appearance-prefs";
import { installMotionPreference } from "./lib/motion-pref";
import "./styles/fonts.css";
import "./styles/tokens-shape.css";
import "./styles/tokens-color.css";
import "./styles/tokens-type.css";
import "./styles/tokens-motion.css";
import "./styles/base.css";
import "./styles/layout.css";
import "./styles/chat-list.css";
import "./styles/chat-cards.css";
import "./styles/chat-mode.css";
import "./styles/composer.css";
import "./styles/sidebar.css";
import "./styles/panels.css";
import "./styles/timeline.css";
import "./styles/editor.css";
import "./styles/dialogs.css";
import "./styles/settings.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
      // 未订阅缓存的驻留收紧到 2 分钟（默认 5）：会话详情（消息数组）与上下文视图
      // （账本+压缩历史）是大 payload，切走后尽快释放；staleTime 为 0，重挂载本就会
      // refetch，行为语义不变
      gcTime: 2 * 60_000,
    },
  },
});

// share 路由独立 chunk：只读分享页不占主入口体积
const ShareView = lazy(() => import("./chat-mode/ShareView").then((m) => ({ default: m.ShareView })));
// 开发实验室页面：仅 DEV 下生成动态导入 chunk，生产构建被常量折叠剔除
const LabPage = import.meta.env.DEV
  ? lazy(() => import("./lab/LabPage").then((m) => ({ default: m.LabPage })))
  : undefined;

function Shell(): ReactElement {
  const route = useRoute();
  // 顶层边界：任何未预料错误显示可重试的兜底卡片，而不是白屏；路由切换自动复位
  // （分块加载失败（lazy）也是渲染错误 —— 由这里接手，Suspense 只管等待）
  return (
    <ErrorBoundary label="应用" resetKey={route.name}>
      {route.name === "share" ? (
        // share 路由公开访问，绕过 AuthGate；ShareView 用 useI18n 故同样需要 I18nProvider
        <I18nProvider>
          <Suspense fallback={<LoadingFallback />}>
            <ShareView shareId={route.shareId} slug={route.slug} />
          </Suspense>
        </I18nProvider>
      ) : (
        <I18nProvider><AuthGate><App /></AuthGate></I18nProvider>
      )}
    </ErrorBoundary>
  );
}

// 早于首次渲染：吞掉分块加载失败并节流重载、记录未捕获异常（白屏现场线索）
installBootGuards();
// 外观偏好（字体/缩放/连字）与动效偏好先落 :root，避免首帧闪烁
applyAppearance();
installMotionPreference();

const lab = import.meta.env.DEV && window.location.pathname === "/__lab";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {lab && LabPage ? <I18nProvider><Suspense fallback={null}><LabPage /></Suspense></I18nProvider> : (
    <QueryClientProvider client={queryClient}>
      <LazyMotion features={domAnimation} strict>
        <Shell />
      </LazyMotion>
    </QueryClientProvider>)}
  </StrictMode>,
);
