import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PricingCatalog } from "../src/cost/pricing-catalog.js";
import { ModelRegistry } from "../src/context/model-registry.js";
import { assertPublicHostname, assertSafeWebUrl } from "../src/net-guard.js";

/** 设置页可改的「远程同步地址」必须与 web_fetch 同一套 SSRF 网关：本地/内网目标在发请求前就被拒。 */

const lookupOf = (address: string, family = 4) => async () => [{ address, family }];

describe("远程同步 URL 的 SSRF 网关", () => {
  it("字面量私网/回环/元数据地址直接拒绝", () => {
    for (const url of [
      "http://127.0.0.1:8080/catalog.json",
      "http://localhost/catalog.json",
      "http://10.1.2.3/catalog.json",
      "http://192.168.1.10/pricing.json",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/catalog.json",
      "http://[::ffff:127.0.0.1]/catalog.json",
      "http://[64:ff9b::7f00:1]/catalog.json",
      "http://[2002:7f00:1::]/catalog.json",
      "http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/catalog.json",
      "http://[2001:10::1]/catalog.json",
      "file:///etc/passwd",
    ]) {
      expect(() => assertSafeWebUrl(url), url).toThrow();
    }
    expect(assertSafeWebUrl("https://registry.example.com/catalog.json").hostname).toBe("registry.example.com");
  });

  it("DNS 解析到内网时拒绝（域名指向 127.0.0.1 的绕过）", async () => {
    await expect(assertPublicHostname(new URL("https://catalog.example.com/x.json"), lookupOf("127.0.0.1"))).rejects.toThrow(/Local or private network/);
    await expect(assertPublicHostname(new URL("https://catalog.example.com/x.json"), lookupOf("fd00::1", 6))).rejects.toThrow(/Local or private network/);
    await expect(assertPublicHostname(new URL("https://catalog.example.com/x.json"), lookupOf("93.184.216.34"))).resolves.toBeUndefined();
  });

  it("价目同步：私网 URL 不发请求即返回 ok:false", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "owc-pricing-guard-"));
    const catalog = new PricingCatalog(path.join(root, "pricing.json"));
    await catalog.initialize();
    let called = false;
    const fetchImpl = (async () => { called = true; return new Response("{}"); }) as typeof fetch;
    const result = await catalog.syncFromUrl("http://127.0.0.1:8080/pricing.json", { fetchImpl });
    expect(result.ok).toBe(false);
    expect(called).toBe(false);
  });

  it("模型目录同步：内网域名（DNS 指向 10.0.0.5）不发请求即返回 ok:false", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "owc-catalog-guard-"));
    const registry = await ModelRegistry.load({
      snapshotPath: path.join(root, "models.json"),
      manualPath: path.join(root, "models.manual.json"),
      lookupImpl: lookupOf("10.0.0.5"),
    });
    let called = false;
    const fetchImpl = (async () => { called = true; return new Response("{\"models\":[]}"); }) as typeof fetch;
    const result = await registry.syncCatalogFromUrl("https://catalog.example.com/models.json", { fetchImpl, timeoutMs: 500 });
    expect(result.ok).toBe(false);
    expect(called).toBe(false);
  });
});
