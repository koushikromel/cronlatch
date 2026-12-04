// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Outbound target guard for jobs and webhook channels.
 * Workers cannot reach private networks from the edge, so this exists mainly for
 * defence in depth, abuse prevention and loop prevention (no jobs that call cronlatch itself).
 */
export interface GuardOptions {
  /** Allow private/loopback targets (local development only). */
  allowPrivate?: boolean;
  /** Hostnames that must never be targeted (our own hosts). Matches exact host and subdomains. */
  blockedHosts?: string[];
  /** Allowed ports; empty string means the scheme default. */
  allowedPorts?: number[];
}

export type GuardResult = { ok: true; url: URL } | { ok: false; reason: string };

export const DEFAULT_PORTS = [80, 443, 8080, 8443];

function ipv4Parts(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.every((n) => n >= 0 && n <= 255) ? p : null;
}

export function isPrivateIPv4(p: number[]): boolean {
  const [a, b] = p as [number, number, number, number];
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local / metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && p[2] === 0) ||
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast + reserved + broadcast
  );
}

function expandIPv6(h: string): number[] | null {
  // h without brackets
  let s = h.toLowerCase();
  let tail: number[] = [];
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const p = ipv4Parts(v4[1]!);
    if (!p) return null;
    tail = [(p[0]! << 8) | p[1]!, (p[2]! << 8) | p[3]!];
    s = s.slice(0, -v4[1]!.length).replace(/:$/, ":0").replace(/::0$/, "::");
    if (s.endsWith(":") && !s.endsWith("::")) s = s.slice(0, -1);
  }
  const parts = s.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":").filter(Boolean) : [];
  const rest = parts.length === 2 && parts[1] ? parts[1].split(":").filter(Boolean) : [];
  const groups = 8 - tail.length;
  const fill = parts.length === 2 ? groups - head.length - rest.length : 0;
  if (fill < 0) return null;
  const all = [...head, ...Array(fill).fill("0"), ...rest].map((g) => parseInt(g, 16));
  if (all.length !== groups || all.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  return [...all, ...tail];
}

export function isPrivateIPv6(g: number[]): boolean {
  const allZeroPrefix = g.slice(0, 5).every((x) => x === 0);
  if (g.every((x) => x === 0)) return true; // ::
  if (allZeroPrefix && g[5] === 0 && g[6] === 0 && g[7] === 1) return true; // ::1
  if (allZeroPrefix && g[5] === 0xffff) return isPrivateIPv4([g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255]); // mapped
  if (allZeroPrefix && g[5] === 0) return true; // deprecated IPv4-compatible
  const first = g[0]!;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((first & 0xffc0) === 0xfe80) return true; // link-local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  if (first === 0x64 && g[1] === 0xff9b) return true; // NAT64
  if (first === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return false;
}

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan", ".intranet", ".corp"];

export function checkUrl(raw: string, opts: GuardOptions = {}): GuardResult {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "not a valid URL" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, reason: "only http and https URLs are allowed" };
  if (url.username || url.password) return { ok: false, reason: "credentials in URLs are not allowed; use a secret header" };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return { ok: false, reason: "missing host" };
  const ports = opts.allowedPorts ?? DEFAULT_PORTS;
  if (url.port && !ports.includes(Number(url.port)) && !opts.allowPrivate)
    return { ok: false, reason: `port ${url.port} is not allowed (allowed: ${ports.join(", ")})` };
  for (const b of opts.blockedHosts ?? []) {
    const bh = b.toLowerCase();
    if (host === bh || host.endsWith(`.${bh}`)) return { ok: false, reason: "this host cannot be targeted" };
  }
  if (opts.allowPrivate) return { ok: true, url };
  if (host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s)) || !host.includes("."))
    if (!host.startsWith("[")) return { ok: false, reason: "private or local hostnames are not allowed" };
  const v4 = ipv4Parts(host);
  if (v4 && isPrivateIPv4(v4)) return { ok: false, reason: "private, loopback or reserved addresses are not allowed" };
  if (host.startsWith("[")) {
    const g = expandIPv6(host.slice(1, -1));
    if (!g || isPrivateIPv6(g)) return { ok: false, reason: "private, loopback or reserved addresses are not allowed" };
  }
  return { ok: true, url };
}
