#!/usr/bin/env node
/**
 * 设计 token 守卫（构建期）：
 *  1. 未定义的 `var(--x)`：CSS 自定义属性未定义时整条声明会静默失效（padding/颜色/圆角突然为 0），
 *     历史上出现过 `--sp-10` / `--panel` 这类残留。这里扫描 web/src 下所有 `var(--x)`，
 *     与 token 定义（styles/*.css 的 `--x:` 声明）比对。
 *  2. token 文件之外的 CSS 裸色值（#hex / rgb() / rgba() / hsl()）：颜色必须先落到语义 token。
 *     .ts/.tsx 不查：Monaco / xterm 主题与强调色预设需要具体色值。
 *
 * 动态写入的变量（JS setProperty / 内联 style 对象 / 模板拼接）走白名单：
 * 新增动态变量时在 DYNAMIC_TOKENS 里登记，并注明写入点。
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const TOKEN_FILES = /^styles[\\/]tokens-[a-z-]+\.css$/;
const SKIP_DIRS = new Set(["test", "__tests__", "node_modules"]);
/** JS 运行时写入或模板拼接的变量：CSS 里没有声明 */
const DYNAMIC_TOKENS = new Map([
  ["--pending-zone-max", "chat/ChatView.tsx setProperty"],
  ["--vvh", "app/visual-viewport.ts setProperty"],
  ["--shiki-dark", "shiki 内联变量"],
  ["--shiki-dark-font-style", "shiki 内联变量"],
  ["--shiki-dark-font-weight", "shiki 内联变量"],
  ["--shiki-dark-text-decoration", "shiki 内联变量"],
]);
/** 模板拼接的 var(--text-${name}) 等：只校验前缀，逐一展开成本高于收益 */
const DYNAMIC_PREFIXES = ["--text-"];

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(path.join(dir, entry.name));
    } else if (/\.(css|ts|tsx)$/.test(entry.name)) {
      yield path.join(dir, entry.name);
    }
  }
}

const defined = new Set();
const files = [];
for await (const file of walk(root)) files.push(file);

for (const file of files) {
  const text = await readFile(file, "utf8");
  for (const match of text.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) defined.add(match[1]);
}

const problems = [];
for (const file of files) {
  const rel = path.relative(root, file).replace(/\\/g, "/");
  const text = await readFile(file, "utf8");
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    for (const match of line.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g)) {
      const name = match[1];
      if (defined.has(name) || DYNAMIC_TOKENS.has(name)) continue;
      if (DYNAMIC_PREFIXES.some((prefix) => name === prefix || line.includes(`var(${prefix}\${`))) continue;
      problems.push(`${rel}:${index + 1} 未定义的 token ${name}`);
    }
    // 裸色值只查 CSS：Monaco / xterm 主题与强调色预设（.ts/.tsx）必须给具体色值，读不到 CSS 变量
    if (!rel.endsWith(".css") || TOKEN_FILES.test(rel)) return;
    for (const match of line.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g)) {
      // 注释里的示例色值不算（行内以 * 或 // 开头）
      const trimmed = line.trim();
      if (trimmed.startsWith("*") || trimmed.startsWith("//") || trimmed.startsWith("/*")) continue;
      problems.push(`${rel}:${index + 1} token 文件之外的裸色值 ${match[0]}`);
    }
  });
}

if (problems.length > 0) {
  console.error(`[check-tokens] ${problems.length} 处问题：`);
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`[check-tokens] 通过（${defined.size} 个 token 定义，${files.length} 个文件）`);
