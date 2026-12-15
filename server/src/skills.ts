import { lstat } from "node:fs/promises";
import path from "node:path";
import { readdirInsideRoot, readTextFileInsideRoot } from "./fs-utils.js";
import { parseFrontmatter } from "./frontmatter.js";

interface Skill {
  name: string;
  description: string;
  body: string;
  source: "global" | "project";
  path: string;
}

/**
 * 解析 SKILL.md：可选 --- frontmatter（name/description）+ Markdown 正文。
 * name 缺省回退为目录名；正文为空视为无效技能。
 */
function parseSkillMarkdown(text: string, fallbackName: string, source: "global" | "project", filePath: string): Skill | undefined {
  const { meta, body: rawBody } = parseFrontmatter(text);
  const body = rawBody.trim();
  if (body === "") return undefined;
  return {
    name: meta.name && meta.name !== "" ? meta.name : fallbackName,
    description: meta.description ?? "",
    body,
    source,
    path: filePath,
  };
}

/** 输入框 `/名称 补充` 命令解析；不匹配（普通文本/多行且非命令形态）返回 undefined。 */
export function parseSkillCommand(text: string): { name: string; rest: string } | undefined {
  const match = text.match(/^\/([A-Za-z0-9][\w-]*)(?:\s+([\s\S]*))?$/);
  if (!match) return undefined;
  return { name: match[1]!, rest: (match[2] ?? "").trim() };
}

/**
 * 目录扫描缓存条数上限：每个访问过的目录（全局技能目录 + 每个项目的 .owc/skills）都常驻
 * 一份技能正文全文，多项目长跑时目录数只增不减——限 64 个目录并按 LRU 逐出，缓存不再无限膨胀。
 */
const MAX_CACHED_DIRS = 64;

interface ScanCacheEntry {
  fingerprint: string;
  skills: Skill[];
}

/**
 * 技能注册表：全局 <dataDir>/skills/<name>/SKILL.md + 项目级 <cwd>/.owc/skills/<name>/SKILL.md。
 * 项目级覆盖同名全局技能；每次调用现扫（文件少、保证热更新，无需缓存失效逻辑）。
 */
export class SkillRegistry {
  private readonly scanCache = new Map<string, ScanCacheEntry>();

  constructor(private readonly globalDir: string) {}

  async listFor(cwd?: string): Promise<Skill[]> {
    const byName = new Map<string, Skill>();
    for (const skill of await this.scan(this.globalDir, "global", this.globalDir)) byName.set(skill.name, skill);
    if (cwd) {
      for (const skill of await this.scan(path.join(cwd, ".owc", "skills"), "project", cwd)) byName.set(skill.name, skill);
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async find(cwd: string | undefined, name: string): Promise<Skill | undefined> {
    return (await this.listFor(cwd)).find((skill) => skill.name === name);
  }

  private async scan(dir: string, source: "global" | "project", root: string): Promise<Skill[]> {
    let entries;
    try {
      entries = await readdirInsideRoot(root, dir);
    } catch {
      return [];
    }
    const files = await Promise.all(entries
      .filter((entry) => entry.isDirectory())
      .sort((left, right) => left.name.localeCompare(right.name))
      .map(async (entry) => {
        const filePath = path.join(dir, entry.name, "SKILL.md");
        try {
          const info = await lstat(filePath);
          return info.isFile() ? { name: entry.name, filePath, fingerprint: `${entry.name}:${info.size}:${info.mtimeMs}` } : undefined;
        } catch {
          return undefined;
        }
      }));
    const usable = files.filter((file): file is NonNullable<typeof file> => file !== undefined);
    const fingerprint = usable.map((file) => file.fingerprint).join("|");
    const cached = this.scanCache.get(dir);
    if (cached?.fingerprint === fingerprint) {
      this.rememberScan(dir, cached); // 命中同样刷新热度（真 LRU：频繁访问的目录不被逐出）
      return cached.skills.map((skill) => ({ ...skill }));
    }
    const skills = (await Promise.all(usable.map(async ({ name, filePath }) => {
      try { return parseSkillMarkdown(await readTextFileInsideRoot(root, filePath, { maxBytes: 1024 * 1024 }), name, source, filePath); } catch { return undefined; }
    }))).filter((skill): skill is Skill => skill !== undefined);
    this.rememberScan(dir, { fingerprint, skills });
    return skills.map((skill) => ({ ...skill }));
  }

  /** 扫描缓存落账（LRU）：写入/命中都先 delete 再 set 刷新热度（Map 迭代序即插入序），
   *  超出条数上限逐出最旧目录——条目含技能正文全文，不能按目录常驻不还。 */
  private rememberScan(dir: string, entry: ScanCacheEntry): void {
    this.scanCache.delete(dir);
    this.scanCache.set(dir, entry);
    while (this.scanCache.size > MAX_CACHED_DIRS) {
      this.scanCache.delete(this.scanCache.keys().next().value!);
    }
  }
}
