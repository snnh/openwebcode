import { describe, expect, it } from "vitest";
import { highlightCode, highlightLines } from "../highlight";

describe("高亮输出转义", () => {
  it("代码中的 HTML 标签只作为文本转义，不进入 dangerouslySetInnerHTML", async () => {
    const code = `<img src=x onerror="alert(1)"><script>alert(2)</script>`;
    const html = await highlightCode(code, "html");
    expect(html).toBeDefined();
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toMatch(/&lt;|&#x3C;/);
  });

  it("逐行高亮同样转义标签与属性", async () => {
    const lines = await highlightLines(`<div onclick="x()">hi</div>`, "html");
    expect(lines).toBeDefined();
    const joined = lines!.join("\n");
    expect(joined).not.toContain("<div");
    expect(joined).toMatch(/&lt;|&#x3C;/);
  });
});
