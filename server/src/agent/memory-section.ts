import { lstat } from "node:fs/promises";
import path from "node:path";
import { readTextFileInsideRoot } from "../fs-utils.js";

const MEMORY_SECTION_LIMIT = 8_000;

/**
 * 记忆文件指纹缓存条目上限：缓存按绝对路径跨会话共享，长期运行会随访问过的
 * cwd/dataDir 无界增长；超限逐出最旧条目（LRU，纯缓存逐出只多一次重读）。
 */
const MEMORY_FILE_CACHE_LIMIT = 64;

/**
 * 长期记忆/项目约定注入段构建（自 agent-runner.ts 抽出的纯代码移动，行为不变）：
 * host fs 直读 CLAUDE.md、AGENTS.md、项目 .owc/memory.md 与全局 <dataDir>/memory.md；
 * 每节独立标题、上限 8000 字符，读失败一律按不存在处理，绝不 throw 阻断 agent 循环。
 */
export class MemorySectionBuilder {
  /** 记忆文件指纹缓存（绝对路径 → mtimeMs+size+内容）：每轮注入不重读未变文件；多会话按路径共享。 */
  private readonly memoryFileCache = new Map<string, { mtimeMs: number; size: number; content: string }>();

  constructor(private readonly dataDir?: string) {}

  /** 会话销毁/工作区回收时清理缓存：cwd 缺失时全清（缓存可重建，不影响正确性）。 */
  discard(cwd?: string): void {
    if (!cwd) {
      this.memoryFileCache.clear();
      return;
    }
    const prefix = `${cwd}${path.sep}`;
    for (const filePath of [...this.memoryFileCache.keys()]) {
      if (filePath === cwd || filePath.startsWith(prefix)) this.memoryFileCache.delete(filePath);
    }
  }

  async build(
    cwd: string,
    mode: "content" | "paths" | "none" | "first-turn" = "content",
    options: { firstTurn?: boolean } = {},
  ): Promise<string> {
    if (mode === "none") return "";
    if (mode === "paths") return this.buildPathsOnly(cwd);
    if (mode === "first-turn") return this.buildFirstTurn(cwd, options.firstTurn === true);
    const sections: string[] = [];
    const add = (title: string, body: string): void => {
      const trimmed = body.trim();
      if (trimmed === "") return;
      const text = trimmed.length > MEMORY_SECTION_LIMIT ? `${trimmed.slice(0, MEMORY_SECTION_LIMIT)}…(truncated)` : trimmed;
      sections.push(`## ${title}\n${text}`);
    };
    for (const name of ["CLAUDE.md", "AGENTS.md"]) {
      add(name, await this.readMemoryFileCached(cwd, path.join(cwd, name)));
    }
    add("Project memory (.owc/memory.md)", await this.readMemoryFileCached(cwd, path.join(cwd, ".owc", "memory.md")));
    if (this.dataDir) add("Global memory", await this.readMemoryFileCached(this.dataDir, path.join(this.dataDir, "memory.md")));
    return sections.length === 0 ? "" : `\n\n${sections.join("\n\n")}`;
  }

  /**
   * 标准预设首轮/后续的项目上下文：
   * - 首轮：注入 CLAUDE.md、AGENTS.md 与全局 memory 完整内容；
   * - 后续：只列工作区 CLAUDE.md / AGENTS.md 路径，不再重复注入全局 memory；
   * - 项目 `.owc/memory.md` 两阶段都不注入、也不列路径。
   */
  private async buildFirstTurn(cwd: string, firstTurn: boolean): Promise<string> {
    if (!firstTurn) {
      const found = await this.listWorkspaceFiles(cwd, ["CLAUDE.md", "AGENTS.md"]);
      return found.length === 0
        ? ""
        : `\n\n## Workspace instruction files (read as needed)\n${found.map((file) => `- ${file}`).join("\n")}`;
    }
    const sections: string[] = [];
    const add = (title: string, body: string): void => {
      const trimmed = body.trim();
      if (trimmed === "") return;
      const text = trimmed.length > MEMORY_SECTION_LIMIT ? `${trimmed.slice(0, MEMORY_SECTION_LIMIT)}…(truncated)` : trimmed;
      sections.push(`## ${title}\n${text}`);
    };
    for (const name of ["CLAUDE.md", "AGENTS.md"]) {
      add(name, await this.readMemoryFileCached(cwd, path.join(cwd, name)));
    }
    if (this.dataDir) add("Global memory", await this.readMemoryFileCached(this.dataDir, path.join(this.dataDir, "memory.md")));
    return sections.length === 0 ? "" : `\n\n${sections.join("\n\n")}`;
  }

  private async listWorkspaceFiles(cwd: string, candidates: string[]): Promise<string[]> {
    const found: string[] = [];
    for (const relative of candidates) {
      try {
        const info = await lstat(path.join(cwd, relative));
        if (info.isFile() && !info.isSymbolicLink()) found.push(relative.split(path.sep).join("/"));
      } catch {
        // 不存在即跳过
      }
    }
    return found;
  }

  /**
   * 带 mtimeMs+size 指纹缓存的记忆文件读取：文件未变（指纹一致）直接返回缓存内容，
   * 避免每轮 4 次无缓存磁盘读；不存在/不可读一律按空串处理（同注入路径语义）。
   */
  private async readMemoryFileCached(root: string, filePath: string): Promise<string> {
    let stats: Awaited<ReturnType<typeof lstat>>;
    try {
      stats = await lstat(filePath);
    } catch {
      this.memoryFileCache.delete(filePath);
      return "";
    }
    // 项目文件不允许 symlink：否则 AGENTS.md -> ~/.ssh/id_rsa 会被注入系统提示词。
    if (stats.isSymbolicLink() || !stats.isFile()) {
      this.memoryFileCache.delete(filePath);
      return "";
    }
    const cached = this.memoryFileCache.get(filePath);
    if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
      // LRU 接触：命中的条目移到最新位（Map 保留插入顺序，逐出取最旧）
      this.memoryFileCache.delete(filePath);
      this.memoryFileCache.set(filePath, cached);
      return cached.content;
    }
    let content = "";
    try {
      content = await readTextFileInsideRoot(root, filePath, { maxBytes: 1024 * 1024 });
    } catch {
      // stat 成功但读失败（权限/竞态删除）：按不存在处理，不写缓存
      this.memoryFileCache.delete(filePath);
      return "";
    }
    this.memoryFileCache.set(filePath, { mtimeMs: stats.mtimeMs, size: stats.size, content });
    while (this.memoryFileCache.size > MEMORY_FILE_CACHE_LIMIT) {
      const oldest = this.memoryFileCache.keys().next().value;
      if (oldest === undefined) break;
      this.memoryFileCache.delete(oldest);
    }
    return content;
  }

  /** 精简模式：全局 memory 注入内容，工作区约定文件只列相对路径（按需让模型自己读）。 */
  private async buildPathsOnly(cwd: string): Promise<string> {
    const candidates = ["CLAUDE.md", "AGENTS.md", path.join(".owc", "memory.md")];
    const found = await this.listWorkspaceFiles(cwd, candidates);
    const globalMemory = this.dataDir
      ? await this.readMemoryFileCached(this.dataDir, path.join(this.dataDir, "memory.md"))
      : "";
    const sections: string[] = [];
    if (found.length > 0) sections.push(`## Workspace instruction files (read as needed)\n${found.map((file) => `- ${file}`).join("\n")}`);
    if (globalMemory.trim()) {
      const trimmed = globalMemory.trim();
      const text = trimmed.length > MEMORY_SECTION_LIMIT ? `${trimmed.slice(0, MEMORY_SECTION_LIMIT)}…(truncated)` : trimmed;
      sections.push(`## Global memory\n${text}`);
    }
    return sections.length === 0 ? "" : `\n\n${sections.join("\n\n")}`;
  }
}
