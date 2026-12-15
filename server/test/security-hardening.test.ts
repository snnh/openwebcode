import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { trustedClientIp } from "../src/client-ip.js";
import { validatePythonLibraries } from "../src/chat/chat-python-env.js";
import { connectMcpServer } from "../src/mcp/client.js";
import { safeFetch } from "../src/net-guard.js";

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe("trustedClientIp", () => {
  it("本机反代取 XFF 最后一跳，伪造首跳不能换限流键", () => {
    const request = {
      ip: "127.0.0.1",
      socket: { remoteAddress: "127.0.0.1" },
      headers: { "x-forwarded-for": "1.1.1.1, 203.0.113.9" },
    };
    expect(trustedClientIp(request)).toBe("203.0.113.9");
    expect(trustedClientIp({ ...request, headers: { "x-forwarded-for": "2.2.2.2, 203.0.113.9" } })).toBe("203.0.113.9");
  });

  it("XFF 非法值回落 socket 地址；非回环直连忽略 XFF", () => {
    expect(trustedClientIp({ ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": "not-an-ip" } })).toBe("127.0.0.1");
    expect(trustedClientIp({ ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": "203.0.113.9, not-an-ip" } })).toBe("127.0.0.1");
    expect(trustedClientIp({ ip: "198.51.100.7", socket: { remoteAddress: "198.51.100.7" }, headers: { "x-forwarded-for": "203.0.113.9" } })).toBe("198.51.100.7");
    expect(trustedClientIp({ ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": "203.0.113.9:443" } })).toBe("203.0.113.9");
  });
});

describe("validatePythonLibraries", () => {
  it("接受正常包名/版本约束并拒绝 flag/URL/路径", () => {
    expect(validatePythonLibraries(["numpy==1.26.4", "pandas[performance]>=2.0", "matplotlib"])).toEqual(["numpy==1.26.4", "pandas[performance]>=2.0", "matplotlib"]);
    for (const bad of ["--index-url", "https://evil.example/pkg.whl", "./local", "numpy; echo pwn", "-e", "pkg @ url"]) {
      expect(() => validatePythonLibraries([bad])).toThrow(/Invalid Python library specifier/);
    }
    expect(() => validatePythonLibraries("numpy")).toThrow(/array/);
    expect(() => validatePythonLibraries(Array.from({ length: 65 }, () => "numpy"))).toThrow(/at most/);
  });
});

describe("safeFetch DNS 固定", () => {
  it("解析到回环地址的域名在连接层被拒绝，请求不落到本地服务", async () => {
    let hits = 0;
    const server = http.createServer((_request, response) => { hits += 1; response.end("ok"); });
    const port = await listen(server);
    try {
      await expect(safeFetch(`http://localhost:${port}/`)).rejects.toThrow();
      expect(hits).toBe(0);
    } finally {
      await close(server);
    }
  });
});

describe("MCP HTTP 重定向", () => {
  it("不跟随 3xx，避免把配置凭据带到重定向目标", async () => {
    const server = http.createServer((_request, response) => {
      response.writeHead(302, { location: "http://127.0.0.1:1/steal" });
      response.end();
    });
    const port = await listen(server);
    try {
      await expect(connectMcpServer("redirect-test", {
        url: `http://127.0.0.1:${port}/mcp`,
        headers: { Authorization: "Bearer secret" },
      })).rejects.toThrow(/redirect HTTP 302/);
    } finally {
      await close(server);
    }
  });
});
