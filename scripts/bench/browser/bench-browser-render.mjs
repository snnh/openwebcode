// 基准：浏览器渲染（Playwright + 真实 server，5000 消息会话）。
// 三项指标：
//   1. 滚动帧率：自动滚动 5000 消息会话，rAF 采样帧间隔，fps p50（目标 >= 50）
//   2. 输入回显延迟：Composer 输入字符，keydown → DOM 更新（目标 <= 50ms）
//   3. 内存增长：循环滚动 N 次，performance.memory 首尾差值比（目标 <= 20%）
// 用法：server/node_modules/.bin/tsx scripts/bench/browser/bench-browser-render.mjs [--out path]
// 前置：先跑 generate-dataset.mjs；需要 web/dist 已构建（npm run build --prefix web）；
//       需要 playwright chromium（server/node_modules/.bin/playwright install chromium）

import path from "node:path";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { DATA_DIR, parseArgs, percentile, startBenchServer, writeResult } from "../lib/common.mjs";

const SESSION_ID = "01234567-89ab-4def-8012-3456789abcde";
const SCROLL_ROUNDS = 60; // 循环滚动次数（模拟 10 分钟使用的加速版）
const WINDOW_WIDTH = 1280;
const WINDOW_HEIGHT = 720;

const args = parseArgs(process.argv.slice(2));
const benchRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const storeRoot = path.join(DATA_DIR, "long-history", ".sessions");
if (!existsSync(path.join(storeRoot, SESSION_ID, "messages.jsonl"))) {
  console.error("数据集不存在，请先运行：tsx scripts/bench/generate-dataset.mjs");
  process.exit(2);
}

// Playwright 从 server 的 node_modules 解析（避免在仓库根新增依赖）
const serverRequire = createRequire(path.join(benchRoot, "..", "..", "server", "package.json"));
let chromium;
try {
  ({ chromium } = serverRequire("playwright"));
} catch {
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    console.error("playwright 未安装。请运行：npm --prefix server install && server/node_modules/.bin/playwright install chromium");
    process.exit(2);
  }
}

// 启动真实 server（SessionStore 指向 long-history 数据集）
const { SessionStore } = await import("../../../server/src/sessions/session-store.ts");
const { buildServer } = await import("../../../server/src/app.ts");
const { EventBus } = await import("../../../server/src/events/event-bus.ts");
const { PricingCatalog } = await import("../../../server/src/cost/pricing-catalog.ts");
const { ProviderRegistry } = await import("../../../server/src/providers/provider.ts");

const sessions = new SessionStore(storeRoot);
await sessions.initialize();
const pricing = new PricingCatalog(path.join(storeRoot, "..", "pricing.json"));
await pricing.initialize();
const events = new EventBus();
const stubCore = { on() { return stubCore; }, async ping() { return { version: "bench" }; } };
const app = await buildServer({
  core: stubCore,
  sessions,
  agent: { isRunning: () => false, getPerf: () => [] },
  events,
  providers: new ProviderRegistry(),
  pricing,
  webDist: path.join(benchRoot, "..", "..", "web", "dist"),
});
await app.listen({ port: 0, host: "127.0.0.1" });
const address = app.server.address();
const serverBase = `http://127.0.0.1:${address.port}`;
console.log(`Server 已启动：${serverBase}`);

// 启动浏览器；OWC_CHROMIUM_PATH 可指向已安装的 Chromium/Chrome（Playwright 版本与缓存浏览器不匹配时使用）
const browser = await chromium.launch({
  executablePath: process.env.OWC_CHROMIUM_PATH || undefined,
  args: ["--enable-precise-memory-info"],
});
const page = await browser.newPage({ viewport: { width: WINDOW_WIDTH, height: WINDOW_HEIGHT } });

/**
 * Request browser-side garbage collection before reading the heap. A single
 * performance.memory snapshot is dominated by Chromium's nondeterministic GC
 * schedule on shared CI runners, so sample three post-GC low-water marks.
 */
async function measureSettledHeap() {
  const samples = [];
  for (let i = 0; i < 3; i++) {
    await page.requestGC();
    await page.waitForTimeout(50);
    samples.push(await page.evaluate(() => /** @type {any} */(performance).memory?.usedJSHeapSize ?? 0));
  }
  const available = samples.filter((value) => value > 0);
  return available.length > 0 ? Math.min(...available) : 0;
}

// 导航到真实 Web 页面，并把分页历史全部载入后再采样。任何 selector 缺失都必须失败，
// 避免 404/空白页被误测成高帧率。
const response = await page.goto(`${serverBase}/`, { waitUntil: "networkidle" });
if (!response?.ok()) throw new Error(`Web 页面加载失败：HTTP ${response?.status() ?? "unknown"}`);
// 点链接的标题区（左上角空白处）：会话行右侧悬浮操作钮会覆盖链接中心，
// 直接 click() 会被按钮图标 intercept（真实用户也只会点标题文字区域）。
const firstScreenStart = Date.now();
await page.locator(".session-link").first().click({ position: { x: 20, y: 12 } });
await page.locator("#composer-input").waitFor({ state: "visible" });
await page.locator(".chat-track").waitFor({ state: "visible" });
await page.locator(".chat-track article[data-message-id]").first().waitFor({ state: "visible" });
const firstScreenMs = Date.now() - firstScreenStart;

// 新 UI 的分页由顶部哨兵经 IntersectionObserver 自动触发（IO 环境不再渲染「加载更早」按钮）：
// 反复滚到顶部逼哨兵入视，直到哨兵消失（hasMore 耗尽）。必须在采样前载完——
// 否则滚动测量本身触发分页挂载，会把「历史加载的正当驻留」误算成「滚动泄漏」。
let pageLoads = 0;
while ((await page.locator(".chat-top-sentinel").count()) > 0) {
  await page.evaluate(() => {
    const track = document.querySelector(".chat-track");
    if (track) track.scrollTop = 0;
  });
  await page.waitForTimeout(150);
  pageLoads++;
  if (pageLoads > 80) throw new Error("历史分页超过 80 次，疑似未收敛");
}
console.log(`真实 Web 已就绪：历史分页加载 ${pageLoads} 次`);

// ---- 指标 1：滚动帧率 ----
console.log("测量滚动帧率…");
const fpsSamples = await page.evaluate(async (opts) => {
  const { scrollRounds } = opts;
  const container = document.querySelector(".chat-track");
  if (!(container instanceof HTMLElement)) throw new Error("找不到 chat-track");
  if (container.scrollHeight <= container.clientHeight) throw new Error("chat-track 没有可滚动内容");
  const intervals = [];
  let lastTs = 0;
  let rafCount = 0;
  const maxFrames = scrollRounds * 60; // 每轮约 60 帧

  function measureFrame(ts) {
    if (lastTs > 0) intervals.push(ts - lastTs);
    lastTs = ts;
    rafCount++;
    if (rafCount < maxFrames) requestAnimationFrame(measureFrame);
  }

  // 启动 rAF 采样
  requestAnimationFrame(measureFrame);

  // 自动滚动：循环滚到底部再回顶部
  const scrollHeight = container.scrollHeight || document.body.scrollHeight;
  for (let i = 0; i < scrollRounds; i++) {
    const target = i % 2 === 0 ? scrollHeight : 0;
    container.scrollTo?.({ top: target, behavior: "instant" }) ?? window.scrollTo(0, target);
    await new Promise((r) => setTimeout(r, 100));
  }
  // 等 rAF 采样完成
  await new Promise((r) => setTimeout(r, 200));
  return intervals;
}, { scrollRounds: SCROLL_ROUNDS });

const fpsValues = fpsSamples.filter((v) => v > 0).map((v) => 1000 / v);
fpsValues.sort((a, b) => a - b);
const fpsP50 = fpsValues.length > 0 ? fpsValues[Math.floor(fpsValues.length * 0.5)] : 0;
const fpsP95 = fpsValues.length > 0 ? fpsValues[Math.floor(fpsValues.length * 0.05)] : 0; // p5 of fps = p95 of intervals

// ---- 指标 2：输入回显延迟 ----
console.log("测量输入回显延迟…");
const inputLatencies = [];
for (let i = 0; i < 10; i++) {
  const latency = await page.evaluate(async () => {
    const textarea = document.querySelector("#composer-input");
    if (!(textarea instanceof HTMLTextAreaElement)) throw new Error("找不到 composer 输入框");
    const start = performance.now();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(textarea, `bench input ${Date.now()}`);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return performance.now() - start;
  });
  inputLatencies.push(latency);
  await page.waitForTimeout(50);
}
inputLatencies.sort((a, b) => a - b);
const inputP50 = inputLatencies.length > 0 ? inputLatencies[Math.floor(inputLatencies.length * 0.5)] : 0;

// ---- 指标 3：内存增长 ----
console.log("测量内存增长…");
const memBefore = await measureSettledHeap();
// 加速滚动模拟长时间使用
await page.evaluate(async (rounds) => {
  const container = document.querySelector(".chat-track");
  if (!(container instanceof HTMLElement)) throw new Error("找不到 chat-track");
  const scrollHeight = container.scrollHeight || document.body.scrollHeight;
  for (let i = 0; i < rounds; i++) {
    const target = i % 2 === 0 ? scrollHeight : 0;
    container.scrollTo?.({ top: target, behavior: "instant" }) ?? window.scrollTo(0, target);
    await new Promise((r) => setTimeout(r, 50));
  }
}, SCROLL_ROUNDS * 3);
const memAfter = await measureSettledHeap();
const rawMemGrowthPct = memBefore > 0 ? ((memAfter - memBefore) / memBefore) * 100 : 0;
// Heap shrinking is healthy and should be reported as zero growth, not a
// negative percentage that makes cross-release comparisons misleading.
const memGrowthPct = Math.max(0, rawMemGrowthPct);

// 清理
await browser.close();
await app.close();

// 输出结果
const ms = (v) => Math.round(v * 100) / 100;
console.log(`\n滚动帧率 p50: ${ms(fpsP50)} fps（目标 >= 50）`);
console.log(`输入回显 p50: ${ms(inputP50)} ms（目标 <= 50）`);
console.log(`内存增长: ${ms(memGrowthPct)}%（${ms(memBefore / 1024 / 1024)} → ${ms(memAfter / 1024 / 1024)} MiB，目标 <= 20%）`);

await writeResult("browser-render", [
  { name: "firstScreen.ms", value: firstScreenMs, unit: "ms", direction: "lower-better" },
  { name: "scroll.fps.p50", value: ms(fpsP50), unit: "fps", direction: "higher-better" },
  { name: "scroll.fps.p95", value: ms(fpsP95), unit: "fps", direction: "higher-better" },
  { name: "input.latency.p50", value: ms(inputP50), unit: "ms", direction: "lower-better" },
  { name: "memory.growthPct", value: ms(memGrowthPct), unit: "%", direction: "lower-better" },
  { name: "memory.heapBeforeMiB", value: ms(memBefore / 1024 / 1024), unit: "MiB", direction: "none" },
  { name: "memory.heapAfterMiB", value: ms(memAfter / 1024 / 1024), unit: "MiB", direction: "none" },
  { name: "scroll.samples", value: fpsSamples.length, unit: "count", direction: "none" },
], args.out, {
  params: { scrollRounds: SCROLL_ROUNDS, windowWidth: WINDOW_WIDTH, windowHeight: WINDOW_HEIGHT, messages: 5000, pageLoads },
});

const violations = [];
if (fpsP50 < 50) violations.push(`滚动帧率 ${ms(fpsP50)} fps < 50 fps`);
if (inputP50 > 50) violations.push(`输入回显 ${ms(inputP50)} ms > 50 ms`);
if (memBefore <= 0) violations.push("performance.memory 不可用");
if (memGrowthPct > 20) violations.push(`内存增长 ${ms(memGrowthPct)}% > 20%`);
if (fpsSamples.length < 100) violations.push(`帧率样本不足：${fpsSamples.length}`);
if (violations.length > 0) throw new Error(`浏览器性能门禁失败：${violations.join("；")}`);
