import { mkdir, mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeTestApp } from "./helpers/test-app.js";

/** /api/browse 的根目录约束：符号链接不得把浏览范围带出 browseRoots。 */
describe("/api/browse 根目录约束", () => {
  it("根内目录可列；指向根外的目录符号链接与根外路径一律 403；首层 parent 为 null", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "owc-browse-"));
    const outside = await mkdtemp(path.join(tmpdir(), "owc-outside-"));
    await mkdir(path.join(root, "inside", "nested"), { recursive: true });
    await symlink(outside, path.join(root, "escape"));
    const { app } = await makeTestApp({ tempPrefix: "owc-browse-app-", settingsEnv: { OWC_BROWSE_ROOTS: root } });
    try {
      const listed = await app.inject({ method: "GET", url: `/api/browse?path=${encodeURIComponent(path.join(root, "inside"))}` });
      expect(listed.statusCode).toBe(200);
      expect(listed.json().entries.map((entry: { name: string }) => entry.name)).toEqual(["nested"]);
      // parent 只给根内上一级：根自身不回退到根外，根的下级回退到根本身
      expect(listed.json().parent).toBe(root);
      const atRoot = await app.inject({ method: "GET", url: `/api/browse?path=${encodeURIComponent(root)}` });
      expect(atRoot.statusCode).toBe(200);
      expect(atRoot.json().parent).toBe(null);

      const viaSymlink = await app.inject({ method: "GET", url: `/api/browse?path=${encodeURIComponent(path.join(root, "escape"))}` });
      expect(viaSymlink.statusCode).toBe(403);

      const direct = await app.inject({ method: "GET", url: `/api/browse?path=${encodeURIComponent(outside)}` });
      expect(direct.statusCode).toBe(403);

      const missing = await app.inject({ method: "GET", url: `/api/browse?path=${encodeURIComponent(path.join(root, "nope"))}` });
      expect(missing.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
