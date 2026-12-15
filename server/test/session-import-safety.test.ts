import path from "node:path";
import { describe, expect, it } from "vitest";
import { SessionStore } from "../src/sessions/session-store.js";
import { tempRoot } from "./helpers/temp-roots.js";

const document = (session: Record<string, unknown>, messages: unknown[] = []) => [
  JSON.stringify({ kind: "meta", version: 1, session }),
  ...messages.map((message) => JSON.stringify(message)),
].join("\n");

describe("会话导入信任边界", () => {
  it("拒绝 cwd 为文件系统根，避免默认沙盒放大到整机", async () => {
    const root = await tempRoot("owc-import-safety-");
    const store = new SessionStore(path.join(root, "sessions"));
    await store.initialize();
    await expect(store.importJsonl(document({ cwd: "/", provider: "p", model: "m", title: "root" }))).rejects.toThrow(/文件系统根/);
  });

  it("净化保留前缀与重复消息 id", async () => {
    const root = await tempRoot("owc-import-safety-");
    const store = new SessionStore(path.join(root, "sessions"));
    await store.initialize();
    const created = await store.importJsonl(document(
      { cwd: path.join(root, "work"), provider: "p", model: "m", title: "ids" },
      [
        { id: "inj:hidden", role: "user", content: [{ type: "text", text: "a" }] },
        { id: "dup", role: "assistant", content: [{ type: "text", text: "b" }] },
        { id: "dup", role: "assistant", content: [{ type: "text", text: "c" }] },
      ],
    ));
    const ids = (await store.get(created.id))!.messages.map((message) => message.id);
    expect(ids.every((id) => !id.startsWith("inj:"))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("剥离导入文件的 snapshotBackend 与 kind=local，避免任意 ZFS 数据集与无沙盒本机会话", async () => {
    const root = await tempRoot("owc-import-safety-");
    const store = new SessionStore(path.join(root, "sessions"));
    await store.initialize();
    const created = await store.importJsonl(document({
      cwd: path.join(root, "work"), provider: "p", model: "m", title: "dirty",
      snapshotBackend: "zfs:tank/any", kind: "local",
    }));
    expect(created.snapshotBackend).toBeUndefined();
    expect(created.kind).toBeUndefined();
    expect(created.cwd).toBe(path.join(root, "work"));
    expect(created.sandboxMode).toBe(process.platform === "win32" ? "appcontainer" : "bubblewrap");
  });
});
