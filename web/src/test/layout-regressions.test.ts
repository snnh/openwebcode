import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** 两条布局回归的护栏（纯 CSS，难以用 DOM 单测覆盖，这里直接断言关键规则存在/不存在）。 */
const css = (name: string): string => readFileSync(resolve(process.cwd(), "src/styles", name), "utf8");

describe("布局回归：会话操作菜单不被裁 / 回到底部不占行", () => {
  it("菜单展开时该行取消 content-visibility（行上的 paint containment 会把行内下拉裁掉，点击穿透到下一行）", () => {
    expect(css("sidebar.css")).toContain(".sessions-view .session-item:has(.session-more-menu) { content-visibility: visible; }");
  });

  it("回到底部是浮钮：滚动区容器回到单行网格，可见时只补底部内边距", () => {
    const list = css("chat-list.css");
    // 旧的「第 2 行 auto」会为按钮长期留一整行高度
    expect(list).not.toContain("grid-template-rows: minmax(0, 1fr) auto;");
    expect(list).toContain("grid-template-rows: minmax(0, 1fr);");
    expect(list).toContain(".chat-track-wrap.has-scroll-bottom .chat-track { padding-bottom: 68px; }");
    // 按钮绝对定位在滚动区右下角，而不是网格行
    expect(list).toMatch(/\.scroll-bottom\s*\{[^}]*position:\s*absolute;/);
  });

  it("工作台与聊天模式都按「脱离跟随」给容器加 has-scroll-bottom", () => {
    for (const file of ["chat/MessageList.tsx", "chat-mode/ChatMessageList.tsx"]) {
      expect(readFileSync(resolve(process.cwd(), "src", file), "utf8")).toContain("has-scroll-bottom");
    }
  });
});

describe("接缝可见性：待回答区与对话区相接处不能被「吃掉半行」", () => {
  it("待回答区有卡时才画分隔线与向上的投影（空容器不画）", () => {
    const cards = css("chat-cards.css");
    expect(cards).toMatch(/\.pending-zone:not\(:empty\)\s*\{[^}]*border-top:\s*1px solid var\(--border\)/);
    expect(cards).toMatch(/\.pending-zone:not\(:empty\)\s*\{[^}]*box-shadow:\s*var\(--shadow-edge-up\)/);
    // 接缝投影是有色值含义的 token，必须同时定义亮/暗两套
    const shape = css("tokens-shape.css");
    expect(shape.match(/--shadow-edge-up:/g)?.length).toBe(2);
    expect(shape.match(/--shadow-edge-down:/g)?.length).toBe(2);
  });

  it("吸顶卡头自带不透明底 + 分隔线（正文滑到下面时不能露半截字）", () => {
    const cards = css("chat-cards.css");
    const head = cards.match(/\.pending-zone \.pending-block:not\(\.collapsed\) > \.pending-head\s*\{[^}]*\}/)?.[0] ?? "";
    expect(head).toContain("position: sticky");
    expect(head).toContain("background: inherit");
    expect(head).toContain("border-bottom: 1px solid var(--border-subtle)");
    // 收起态操作行并入卡头行，不能被展开态的 sticky 上边线画出一道横线
    expect(cards).toMatch(/\.permission-actions\.compact[^}]*border-top:\s*none/);
  });

  it("消息流上下缘渐隐，且渐隐带不超过移动端内边距（停在顶/底时正文不能变淡）", () => {
    const list = css("chat-list.css");
    expect(list).toMatch(/\.chat-track\s*\{[^}]*--chat-fade-bottom:\s*24px;/);
    expect(list).toMatch(/\.chat-track\s*\{[^}]*mask-image:\s*linear-gradient\(to bottom, transparent 0, currentColor/);
    expect(list).toContain("-webkit-mask-image: linear-gradient(to bottom, transparent 0, currentColor");
    const mobile = list.match(/@media \(max-width: 768px\)\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
    // 上内边距 14 ≥ 上渐隐 12、下内边距 24 ≥ 下渐隐 24
    expect(mobile).toContain("padding: 14px 12px 24px; --chat-fade-top: 12px; --chat-fade-bottom: 24px;");
  });

  it("待回答区出现时「回到底部」浮钮上移避让接缝", () => {
    expect(css("chat-list.css")).toContain(".workbench:has(> .pending-zone > *) .scroll-bottom { bottom: 18px; }");
  });
});

describe("移动端空间：待回答区上限与顶栏/底栏行距", () => {
  it("待回答区上限按比例分：桌面一半、移动端 65%，且都给对话区留保底", () => {
    const src = readFileSync(resolve(process.cwd(), "src/chat/cards/pending-accordion.ts"), "utf8");
    expect(src).toContain("const PENDING_RATIO_MOBILE = 0.65;");
    expect(src).toContain("const PENDING_CONVERSATION_FLOOR_MOBILE = 120;");
  });

  it("移动端顶栏压缩留白：标题行/状态行内边距与行距收紧，字号不变", () => {
    const layout = css("layout.css");
    const mobile = layout.slice(layout.indexOf("@media (max-width: 768px)"));
    expect(mobile).toContain("padding: calc(2px + env(safe-area-inset-top)) 12px 3px; row-gap: 2px;");
    expect(mobile).toContain("padding: calc(2px + env(safe-area-inset-top)) 12px 2px; row-gap: 0;");
    expect(mobile).toContain("margin-top: -12px; line-height: var(--lh-tight);");
  });

  it("底栏标签行与状态行只收留白（不合并信息）", () => {
    const panels = css("panels.css");
    expect(panels).toContain("padding: 6px 7px 5px;");
    expect(panels).toContain("padding: 2px 8px calc(2px + env(safe-area-inset-bottom));");
  });
});

describe("消息流高度必须等于真实内容（不能用 content-visibility 估值占位）", () => {
  it("消息卡禁用 content-visibility：屏外估值会在可见区域留下 100px+ 空行", () => {
    const list = css("chat-list.css");
    // 只允许出现在注释里说明历史原因，不允许落在声明里
    const decl = list.split("\n").filter((line) => !line.trim().startsWith("/*") && !line.trim().startsWith("*"));
    expect(decl.join("\n")).not.toContain("content-visibility:");
    expect(decl.join("\n")).not.toContain("contain-intrinsic-size:");
    // 会话列表行高度统一，仍保留该优化（写好这层意图，避免被一起删掉）
    expect(css("sidebar.css")).toContain(".sessions-view .session-item { content-visibility: auto; contain-intrinsic-size: auto 42px; }");
  });
});

describe("新建会话对话框：字段区独立滚动", () => {
  it("字段区声明 overflow-y:auto（结构由 new-session-dialog 组件测试锁定为 div）", () => {
    const layout = css("layout.css");
    expect(layout).toMatch(/\.new-session-dialog \.session-dialog-body\s*\{[^}]*overflow-y:\s*auto;/);
  });
});

describe("Agent 预设编辑器：长开关文案不能撑宽窄屏表单", () => {
  it("预设编辑器内的开关允许换行并允许收缩（nowrap 会把表单最小宽度撑出卡片）", () => {
    const settings = css("settings.css");
    expect(settings).toMatch(/\.preset-preview \.extension-switch\s*\{[^}]*white-space:\s*normal/);
    expect(settings).toMatch(/\.preset-preview \.extension-switch\s*\{[^}]*min-width:\s*0/);
  });
});


describe("空态布局与搜索条避让", () => {
  it("欢迎页空态水平居中且安全垂直居中（内容溢出时不被裁掉顶部）", () => {
    const layout = css("layout.css");
    const block = layout.match(/\.empty-state\s*\{[^}]*\}/)?.[0] ?? "";
    expect(block).toContain("align-items: center;");
    expect(block).not.toContain("align-items: start;");
    expect(layout).toContain(".empty-state > :first-child { margin-top: auto; }");
    expect(layout).toContain(".empty-state > :last-child { margin-bottom: auto; }");
  });

  it("会话内搜索打开时给消息轨道预留顶部空间（桌面 / 移动各有规则）", () => {
    const list = css("chat-list.css");
    expect(list).toContain(".chat-track-wrap.has-conversation-search .chat-track { padding-top: 56px; }");
    const mobile = list.match(/@media \(max-width: 768px\)\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
    expect(mobile).toContain(".chat-track-wrap.has-conversation-search .chat-track { padding-top: 52px; }");
  });
});
