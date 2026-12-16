import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/styles/timeline.css"), "utf8");
function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`selector not found: ${selector}`);
  return css.slice(start, css.indexOf("}", start) + 1);
}

describe("时间线任务表单 CSS 回归", () => {
  it("编辑表单的权重输入框不被纵向 flex 拉高，并保持与其它控件一致的高度", () => {
    const base = rule(".plan-timeline-weight-input");
    expect(base).toContain("height: var(--control-h-sm)");
    expect(base).not.toContain("flex: 0 0 60px");
    const editor = rule(".plan-timeline-task-editor .plan-timeline-weight-input");
    expect(editor).toContain("flex: none");
    expect(editor).toContain("width: 72px");
    expect(editor).toContain("height: var(--control-h-sm)");
  });
});
