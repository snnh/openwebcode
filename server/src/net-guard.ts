/**
 * 出站 URL 的 SSRF 网关（web_fetch / media-fetch / 模型目录与价目同步共用）：
 * - 字面量层：拒绝非 http(s)、localhost、私网/回环/链路本地/组播/文档段等非公网地址；
 *   IPv4-mapped（::ffff:a.b.c.d）与 IPv4-compatible 继承 IPv4 黑名单。
 * - DNS 层：域名解析出的每个地址再查一次，挡住「域名指向内网 / DNS 重绑定」。
 * 从 web-tools.ts 抽出：同步类入口（settings 里的远程目录 URL）也要同一套策略，
 * 不该为了一个 20 行检查把 web_fetch 的整条 provider 依赖拖进来。
 */
import { lookup as dnsLookupCallback } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { fetch as undiciFetch, getGlobalDispatcher, interceptors, type Dispatcher } from "undici";

function parseIpv4(hostname: string): [number, number, number, number] | undefined {
  const octets = hostname.split(".").map(Number);
  if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return undefined;
  return octets as [number, number, number, number];
}

/** Block private, loopback, link-local, benchmark, documentation, multicast and other non-public IPv4 ranges. */
function blockedIpv4(hostname: string): boolean {
  const octets = parseIpv4(hostname);
  if (!octets) return false;
  const [a, b, c] = octets;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113);
}

function parseIpv6Side(value: string): number[] | undefined {
  if (!value) return [];
  const words: number[] = [];
  for (const part of value.split(":")) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return undefined;
    words.push(Number.parseInt(part, 16));
  }
  return words;
}

/** Parse enough of an IPv6 literal to identify IPv4-mapped and special-use ranges. */
function parseIpv6(hostname: string): number[] | undefined {
  let value = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (value.includes(".")) {
    const separator = value.lastIndexOf(":");
    if (separator === -1) return undefined;
    const tail = parseIpv4(value.slice(separator + 1));
    if (!tail) return undefined;
    const [a, b, c, d] = tail;
    value = `${value.slice(0, separator)}:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return undefined;
  const head = parseIpv6Side(halves[0]!);
  const tail = parseIpv6Side(halves[1] ?? "");
  if (!head || !tail) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const missing = 8 - head.length - tail.length;
  return missing < 1 ? undefined : [...head, ...Array<number>(missing).fill(0), ...tail];
}

function blockedIpv6(hostname: string): boolean {
  const words = parseIpv6(hostname);
  if (!words) return false;
  const first = words[0]!;
  const firstFiveZero = words.slice(0, 5).every((word) => word === 0);
  const firstSixZero = firstFiveZero && words[5] === 0;
  // IPv4-compatible (::a.b.c.d) and IPv4-mapped (::ffff:a.b.c.d) literals
  // must inherit the IPv4 deny list; otherwise ::ffff:127.0.0.1 bypasses it.
  if (firstSixZero || (firstFiveZero && words[5] === 0xffff)) {
    const ipv4 = `${words[6]! >>> 8}.${words[6]! & 0xff}.${words[7]! >>> 8}.${words[7]! & 0xff}`;
    if (blockedIpv4(ipv4)) return true;
  }
  // NAT64 well-known prefix 64:ff9b::/96 与 6to4 2002::/16 内嵌 IPv4：
  // 在 NAT64/6to4 网络中可映射到 127.0.0.1/10.x 等内网地址。
  if (first === 0x0064 && words[1] === 0xff9b && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) {
    const ipv4 = `${words[6]! >>> 8}.${words[6]! & 0xff}.${words[7]! >>> 8}.${words[7]! & 0xff}`;
    if (blockedIpv4(ipv4)) return true;
  }
  if (first === 0x2002) {
    const ipv4 = `${words[1]! >>> 8}.${words[1]! & 0xff}.${words[2]! >>> 8}.${words[2]! & 0xff}`;
    if (blockedIpv4(ipv4)) return true;
  }
  // :: is unspecified, ::1 is loopback.
  if (words.every((word) => word === 0) || (words.slice(0, 7).every((word) => word === 0) && words[7] === 1)) return true;
  // fc00::/7 unique local; fe80::/10 link-local; fec0::/10 deprecated site-local;
  // ff00::/8 multicast. Also reject discard, benchmark, documentation, Teredo,
  // ORCHID and 6to4 transition ranges.
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 ||
    (first & 0xffc0) === 0xfec0 || (first & 0xff00) === 0xff00 ||
    (first === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) ||
    (first === 0x2001 && (words[1] === 0x0000 || words[1] === 0x0002 || words[1] === 0x0db8 || (words[1]! & 0xfff0) === 0x0010)) ||
    (first === 0x2002);
}

export function assertSafeWebUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid URL: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Only http and https URLs are supported");
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost")) throw new Error("Local network URLs are not allowed");
  const kind = isIP(hostname);
  if ((kind === 4 && blockedIpv4(hostname)) || (kind === 6 && blockedIpv6(hostname))) {
    throw new Error("Local or private network URLs are not allowed");
  }
  return url;
}

/** dns.lookup({all:true}) 的可注入形态：测试用 stub 避免真实 DNS。 */
export type LookupAll = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const defaultLookup: LookupAll = (hostname) => dnsLookup(hostname, { all: true });

/**
 * 对非 IP 字面量的域名做 DNS 解析，逐地址套用与 assertSafeWebUrl 相同的私网/回环块表，
 * 挡住「域名解析结果就是内网地址」的 SSRF（含 DNS 重绑定到内网的情形）。
 * TOCTOU 残余：解析完成到 TCP 连接建立之间记录仍可能再变，彻底闭环需要在连接层
 * 校验对端 IP；此处先兜住解析期即可判定的内网结果。
 */
export async function assertPublicHostname(url: URL, lookup: LookupAll = defaultLookup): Promise<void> {
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (isIP(hostname)) return; // IP 字面量已由 assertSafeWebUrl 筛查
  const addresses = await lookup(hostname);
  for (const { address, family } of addresses) {
    if ((family === 4 && blockedIpv4(address)) || (family === 6 && blockedIpv6(address))) {
      throw new Error("Local or private network URLs are not allowed");
    }
  }
}

/** 把已解析地址按与字面量相同的块表校验；混入任何非公网地址都整体拒绝。 */
function isBlockedAddress(address: string): boolean {
  const kind = isIP(address);
  return (kind === 4 && blockedIpv4(address)) || (kind === 6 && blockedIpv6(address));
}

/**
 * DNS 固定（连接层校验）后的出站 fetch：undici dns 拦截器缓存校验通过的解析结果，
 * 并让实际 TCP 连接使用该结果，消除「校验后再次解析」的 DNS 重绑定 TOCTOU。
 * 默认全局 dispatcher（出站代理）与此 agent 二选一：需要 SSRF 保护的公开 URL 用本函数，
 * 用户显式配置的本机/局域网服务仍走 globalThis.fetch。
 */
const dnsGuard = interceptors.dns({
  lookup(origin, options, callback) {
    const hostname = origin.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
    const literal = isIP(hostname);
    if (literal) {
      if (isBlockedAddress(hostname)) {
        callback(Object.assign(new Error("Local or private network URLs are not allowed"), { code: "EACCES" }), []);
        return;
      }
      callback(null, [{ address: hostname, family: literal as 4 | 6, ttl: 60_000 }]);
      return;
    }
    dnsLookupCallback(hostname, { all: true, family: options.family ?? 0, order: "ipv4first" }, (error, addresses) => {
      if (error) {
        callback(error, []);
        return;
      }
      const records = addresses.map((entry) => ({
        address: entry.address,
        family: entry.family as 4 | 6,
        ttl: 60_000,
      }));
      if (records.length === 0 || records.some((entry) => isBlockedAddress(entry.address))) {
        callback(Object.assign(new Error("Local or private network URLs are not allowed"), { code: "EACCES" }), []);
        return;
      }
      callback(null, records);
    });
  },
});

// 按当前全局 dispatcher（含出站代理与热切换）缓存已组合 DNS 拦截器的包装器，
// 既保留代理路由，又让 TCP 连接使用校验通过的解析结果。
const guardedDispatchers = new WeakMap<Dispatcher, Dispatcher>();
function safeDispatcher(): Dispatcher {
  const base = getGlobalDispatcher();
  let guarded = guardedDispatchers.get(base);
  if (!guarded) {
    guarded = base.compose(dnsGuard);
    guardedDispatchers.set(base, guarded);
  }
  return guarded;
}

/** 带 SSRF DNS 固定校验的 fetch；调用方仍应先做 assertSafeWebUrl（字面量层）。 */
export const safeFetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const requestInit = { ...(init ?? {}), dispatcher: safeDispatcher() } as unknown as Parameters<typeof undiciFetch>[1];
  return undiciFetch(input as unknown as Parameters<typeof undiciFetch>[0], requestInit) as unknown as Promise<Response>;
}) as typeof fetch;
