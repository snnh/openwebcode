import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { writeUtf8Atomically } from "./atomic-file.js";

/** 不跟随符号链接的 open 标志（Windows 不支持 O_NOFOLLOW 时退化为普通 open）。 */
const O_NOFOLLOW = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;

export function isMissing(error: unknown): boolean {
  // Error.isError：跨 realm 的 Error 也识别（沙盒/扩展宿主经 IPC 传回的错误对象常见）。
  return Error.isError(error) && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** POSIX 下对目标 chmod；Windows 无权限位语义，no-op。 */
export async function chmodPrivate(target: string, mode: number, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform === "win32") return;
  await chmod(target, mode);
}

/** mkdir -p 后收紧目录权限（如 0700，POSIX）；Windows 仅创建目录。 */
export async function ensureDirWithMode(dir: string, mode: number, platform: NodeJS.Platform = process.platform): Promise<void> {
  await mkdir(dir, { recursive: true });
  await chmodPrivate(dir, mode, platform);
}

/** 路径是否等于 root 或位于其下（纯字符串判定，不解析 symlink）。 */
export function isPathWithin(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function pathSecurityError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: "ESECURITY" });
}

/**
 * 逐级检查 dir 的每一段都不是符号链接，并返回解析后的真实目录。
 * create=true 时只创建缺失目录；已存在的 symlink 一律拒绝（即使指向 root 内部），
 * 避免项目 `.owc` 被替换成指向宿主文件的链接。
 */
async function realDirectoryInsideRoot(root: string, dir: string, create: boolean): Promise<string> {
  const rootAbs = path.resolve(root);
  const dirAbs = path.resolve(dir);
  if (!isPathWithin(rootAbs, dirAbs)) throw pathSecurityError(`Path escapes root: ${dir}`);
  let rootReal: string;
  try {
    rootReal = await realpath(rootAbs);
  } catch (error) {
    if (!create || !isMissing(error)) throw error;
    await mkdir(rootAbs, { recursive: true });
    rootReal = await realpath(rootAbs);
  }
  let current = rootAbs;
  const relative = path.relative(rootAbs, dirAbs);
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (!isMissing(error)) throw error;
      if (!create) throw error;
      await mkdir(current);
      info = await lstat(current);
    }
    if (info.isSymbolicLink()) throw pathSecurityError(`Refusing symbolic link in path: ${current}`);
    if (!info.isDirectory()) throw pathSecurityError(`Path component is not a directory: ${current}`);
  }
  const dirReal = await realpath(dirAbs);
  if (!isPathWithin(rootReal, dirReal)) throw pathSecurityError(`Path escapes root via symbolic link: ${dir}`);
  return dirReal;
}

/** 在 root 内创建/校验目录，拒绝路径上的任意符号链接。 */
export async function ensureDirectoryInsideRoot(root: string, dir: string): Promise<string> {
  return realDirectoryInsideRoot(root, dir, true);
}

/** 校验目标叶节点不是符号链接/目录，返回真实父目录下的安全路径。 */
async function safeLeaf(root: string, file: string, createParent: boolean): Promise<string> {
  const fileAbs = path.resolve(file);
  if (!isPathWithin(path.resolve(root), fileAbs)) throw pathSecurityError(`Path escapes root: ${file}`);
  const parentReal = await realDirectoryInsideRoot(root, path.dirname(fileAbs), createParent);
  const leaf = path.join(parentReal, path.basename(fileAbs));
  try {
    const info = await lstat(leaf);
    if (info.isSymbolicLink()) throw pathSecurityError(`Refusing symbolic link: ${file}`);
    if (!info.isFile()) throw pathSecurityError(`Not a regular file: ${file}`);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  return leaf;
}

async function openReadOnly(root: string, file: string): Promise<Awaited<ReturnType<typeof open>>> {
  const leaf = await safeLeaf(root, file, false);
  return open(leaf, constants.O_RDONLY | O_NOFOLLOW);
}

export interface InsideRootReadOptions {
  /** 超过该字节数时拒绝读取（不静默截断，调用方决定如何处理）。 */
  maxBytes?: number;
}

/** 读取 root 内的普通文本文件；拒绝路径上任意 symlink，避免项目文件指向宿主敏感文件。 */
export async function readTextFileInsideRoot(root: string, file: string, options: InsideRootReadOptions = {}): Promise<string> {
  const handle = await openReadOnly(root, file);
  try {
    if (options.maxBytes !== undefined) {
      const info = await handle.stat();
      if (info.size > options.maxBytes) throw new Error(`File exceeds ${options.maxBytes} bytes: ${file}`);
    }
    return await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
}

/** 读取 root 内的普通二进制文件；拒绝路径上任意 symlink，并可限制大小。 */
export async function readBufferInsideRoot(root: string, file: string, options: InsideRootReadOptions = {}): Promise<Buffer> {
  const handle = await openReadOnly(root, file);
  try {
    if (options.maxBytes !== undefined) {
      const info = await handle.stat();
      if (info.size > options.maxBytes) throw new Error(`File exceeds ${options.maxBytes} bytes: ${file}`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export interface InsideRootWriteOptions {
  mode?: number;
}

/** 写 root 内普通文件（截断）；拒绝路径上任意 symlink。 */
export async function writeFileInsideRoot(root: string, file: string, data: string | Buffer, options: InsideRootWriteOptions = {}): Promise<void> {
  const leaf = await safeLeaf(root, file, true);
  const handle = await open(leaf, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | O_NOFOLLOW, options.mode ?? 0o600);
  try {
    await handle.writeFile(data, typeof data === "string" ? { encoding: "utf8" } : undefined);
  } finally {
    await handle.close();
  }
}

/** 原子替换 root 内普通文件；拒绝路径上任意 symlink。 */
export async function writeUtf8AtomicallyInsideRoot(
  root: string,
  file: string,
  content: string,
  options: { mode?: number } = {},
): Promise<void> {
  const leaf = await safeLeaf(root, file, true);
  await writeUtf8Atomically(leaf, content, options);
}

/** 删除 root 内文件（symlink 本身可安全 unlink，但父路径不允许逃逸）。 */
export async function unlinkInsideRoot(root: string, file: string): Promise<void> {
  const fileAbs = path.resolve(file);
  if (!isPathWithin(path.resolve(root), fileAbs)) throw pathSecurityError(`Path escapes root: ${file}`);
  let parentReal: string;
  try {
    parentReal = await realDirectoryInsideRoot(root, path.dirname(fileAbs), false);
  } catch (error) {
    // 目标目录不存在等价于“要删的文件不存在”，保持旧 safeUnlink 语义。
    if (isMissing(error)) return;
    throw error;
  }
  const leaf = path.join(parentReal, path.basename(fileAbs));
  try {
    await unlink(leaf);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

/** 列出 root 内目录；目录自身及父路径上的 symlink 一律拒绝。 */
export async function readdirInsideRoot(root: string, dir: string): Promise<import("node:fs").Dirent[]> {
  const realDir = await realDirectoryInsideRoot(root, dir, false);
  return readdir(realDir, { withFileTypes: true });
}
