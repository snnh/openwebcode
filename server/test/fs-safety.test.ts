import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MemorySectionBuilder } from "../src/agent/memory-section.js";
import { writeProjectPromptOverride } from "../src/agent/prompts/prompt-overrides.js";
import { appendMemory } from "../src/memory.js";
import { readTextFileInsideRoot, writeFileInsideRoot } from "../src/fs-utils.js";
import { chatTools } from "../src/chat/chat-tools.js";
import { tempRoot } from "./helpers/temp-roots.js";

/** 项目文件/会话文件的 symlink 逃逸回归：读取、写入、记忆沉淀都不得跟随链接。 */
describe.skipIf(process.platform === "win32")("safe project file primitives", () => {
  it("叶节点 symlink：读取/写入均拒绝，且不触碰外部目标", async () => {
    const root = await tempRoot("owc-fs-safety-");
    const cwd = path.join(root, "work");
    const outside = path.join(root, "outside.txt");
    await mkdir(cwd, { recursive: true });
    await writeFile(outside, "SECRET", "utf8");
    const link = path.join(cwd, "AGENTS.md");
    await symlink(outside, link);

    await expect(readTextFileInsideRoot(cwd, link)).rejects.toThrow(/symbolic link/i);
    await expect(writeFileInsideRoot(cwd, link, "PWNED")).rejects.toThrow(/symbolic link/i);
    expect(await readFile(outside, "utf8")).toBe("SECRET");
  });

  it("chat read_file/write_file 不跟随会话内 symlink", async () => {
    const root = await tempRoot("owc-fs-safety-");
    const cwd = path.join(root, "session");
    const outside = path.join(root, "outside.txt");
    await mkdir(cwd, { recursive: true });
    await writeFile(outside, "SECRET", "utf8");
    const ref = "uploads/link.txt";
    await mkdir(path.join(cwd, "uploads"), { recursive: true });
    await symlink(outside, path.join(cwd, ref));
    const tools = chatTools();
    const read = tools.find((tool) => tool.name === "read_file")!;
    const write = tools.find((tool) => tool.name === "write_file")!;
    const ctx = { sessionDir: cwd, signal: new AbortController().signal } as unknown as Parameters<typeof read.handler>[1];
    await expect(read.handler({ path: ref }, ctx)).rejects.toThrow(/symbolic link/i);
    await expect(write.handler({ path: ref, content: "PWNED" }, ctx)).rejects.toThrow(/symbolic link/i);
    expect(await readFile(outside, "utf8")).toBe("SECRET");
  });

  it("父目录 symlink：.owc -> 外部目录时记忆/提示词写入拒绝", async () => {
    const root = await tempRoot("owc-fs-safety-");
    const cwd = path.join(root, "work");
    const outsideDir = path.join(root, "outside");
    await mkdir(cwd, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, "memory.md"), "# external\n", "utf8");
    await symlink(outsideDir, path.join(cwd, ".owc"), "dir");

    await expect(appendMemory(path.join(cwd, ".owc", "memory.md"), ["- pwn"], cwd)).rejects.toThrow(/symbolic link/i);
    await expect(writeProjectPromptOverride(cwd, { baseOverride: "pwn" })).rejects.toThrow(/symbolic link/i);
    expect(await readFile(path.join(outsideDir, "memory.md"), "utf8")).toBe("# external\n");
    expect(await readFile(path.join(outsideDir, "system-prompt.md"), "utf8").catch(() => "missing")).toBe("missing");
  });

  it("记忆注入忽略 AGENTS.md symlink", async () => {
    const root = await tempRoot("owc-fs-safety-");
    const cwd = path.join(root, "work");
    const outside = path.join(root, "id_rsa");
    await mkdir(cwd, { recursive: true });
    await writeFile(outside, "PRIVATE KEY", "utf8");
    await symlink(outside, path.join(cwd, "AGENTS.md"));

    const builder = new MemorySectionBuilder();
    expect(await builder.build(cwd)).not.toContain("PRIVATE KEY");
  });
});
