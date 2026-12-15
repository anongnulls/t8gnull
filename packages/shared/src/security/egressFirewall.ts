// @effect-diagnostics extendsNativeError:off globalDate:off nodeBuiltinImport:off globalFetch:off
/** Preload default-deny Node & Electron-Main egress firewall (loopback + Unix IPC only). */

import type * as NodeDgram from "node:dgram";
import type * as NodeDns from "node:dns";
import type * as NodeHttp2 from "node:http2";
import * as NodeModule from "node:module";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";
import type * as NodeTls from "node:tls";
import * as NodeURL from "node:url";
import type * as NodeWorkerThreads from "node:worker_threads";

const loadBuiltin = (): NodeRequire => {
  if (typeof require === "function") {
    return require;
  }
  return NodeModule.createRequire(import.meta.url);
};
const nodeRequire = loadBuiltin();
const dgram = nodeRequire("node:dgram") as typeof NodeDgram;
const dns = nodeRequire("node:dns") as typeof NodeDns;
const http2 = nodeRequire("node:http2") as typeof NodeHttp2;
const net = nodeRequire("node:net") as typeof NodeNet;
const tls = nodeRequire("node:tls") as typeof NodeTls;
const workerThreads = nodeRequire("node:worker_threads") as typeof NodeWorkerThreads;

const INSTALLED_SYMBOL = Symbol.for("t8gnull.egressFirewall.installed");
const STATS_SYMBOL = Symbol.for("t8gnull.egressFirewall.stats");

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "NODE_USE_ENV_PROXY",
] as const;

export interface BlockedEgressEvent {
  readonly timestamp: string;
  readonly layer: string;
  readonly target: string;
  readonly reason: string;
}

export interface EgressFirewallStats {
  readonly active: boolean;
  readonly installedAt: string;
  readonly blockedCount: number;
  readonly recentBlocks: ReadonlyArray<BlockedEgressEvent>;
}

interface MutableStats {
  active: boolean;
  installedAt: string;
  blockedCount: number;
  recentBlocks: Array<BlockedEgressEvent>;
}

function getMutableStats(): MutableStats {
  const g = globalThis as Record<symbol, unknown>;
  if (!g[STATS_SYMBOL]) {
    g[STATS_SYMBOL] = {
      active: false,
      installedAt: "",
      blockedCount: 0,
      recentBlocks: [],
    } satisfies MutableStats;
  }
  return g[STATS_SYMBOL] as MutableStats;
}

export function getEgressFirewallStats(): EgressFirewallStats {
  const stats = getMutableStats();
  return {
    active: stats.active,
    installedAt: stats.installedAt,
    blockedCount: stats.blockedCount,
    recentBlocks: [...stats.recentBlocks],
  };
}

export class EgressBlockedError extends Error {
  readonly code = "ERR_T8GNULL_EGRESS_BLOCKED";
  readonly layer: string;
  readonly target: string;

  constructor(layer: string, target: string, reason?: string) {
    const detail = reason ? ` (${reason})` : "";
    super(`t8gnull egress firewall blocked ${layer} to "${target}"${detail}`);
    this.name = "EgressBlockedError";
    this.layer = layer;
    this.target = target;
  }
}

function recordBlock(layer: string, target: string, reason: string): EgressBlockedError {
  const stats = getMutableStats();
  stats.blockedCount += 1;
  stats.recentBlocks.push({
    timestamp: new Date().toISOString(),
    layer,
    target,
    reason,
  });
  if (stats.recentBlocks.length > 50) {
    stats.recentBlocks.shift();
  }
  return new EgressBlockedError(layer, target, reason);
}

const STRICT_IPV4_LOOPBACK_RE = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const STRICT_IPV4_MAPPED_LOOPBACK_RE = /^::ffff:127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const TRUTHY_ENV_VALUES = new Set(["1", "true", "yes", "on"]);
const ALWAYS_DENIED_HOSTS = new Set([
  "0.0.0.0",
  "::",
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "fd00:ec2::254",
  "::ffff:169.254.169.254",
  "::ffff:169.254.170.2",
  "::ffff:100.100.100.200",
]);

const IPV6_LINK_LOCAL_RE = /^fe[89ab][0-9a-f]:/i;

function normalizeMappedIpv4(norm: string): string | null {
  const base = norm.includes("%") ? norm.slice(0, norm.indexOf("%")) : norm;
  const idx = base.indexOf("ffff:");
  if (idx < 0) return null;
  const prefix = base.slice(0, idx);
  if (!/^[0:]+$/.test(prefix) || (prefix.startsWith(":") && !prefix.startsWith("::"))) {
    return null;
  }
  if (prefix.includes("::")) {
    if (prefix.indexOf("::") !== prefix.lastIndexOf("::") || !prefix.endsWith(":")) return null;
    const parts = prefix.slice(0, -1).split(":").filter(Boolean);
    if (parts.length > 4 || !parts.every((part) => /^0{1,4}$/.test(part))) return null;
  } else {
    const parts = prefix.split(":");
    if (
      parts.length !== 6 ||
      parts[5] !== "" ||
      !parts.slice(0, 5).every((part) => /^0{1,4}$/.test(part))
    ) {
      return null;
    }
  }
  const tail = base.slice(idx + 5);
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
  if (hexMatch) {
    const hi = parseInt(hexMatch[1]!, 16);
    const lo = parseInt(hexMatch[2]!, 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(tail)) {
    return tail;
  }
  return null;
}

export function isDeniedResolvedIp(address: string | undefined | null): boolean {
  const norm = normalizeHostCandidate(address);
  if (!norm) return true;
  const candidate = normalizeMappedIpv4(norm) ?? norm;
  if (ALWAYS_DENIED_HOSTS.has(norm) || ALWAYS_DENIED_HOSTS.has(candidate)) return true;
  if (
    candidate.startsWith("169.254.") ||
    norm.startsWith("::ffff:169.254.") ||
    IPV6_LINK_LOCAL_RE.test(candidate) ||
    norm === "::ffff:0.0.0.0"
  ) {
    return true;
  }
  return false;
}

function validateResolvedAddress(
  layer: string,
  hostname: string,
  address: string,
): EgressBlockedError | null {
  if (isDeniedResolvedIp(address)) {
    return recordBlock(
      layer,
      `${hostname}->${address}`,
      "DNS resolution returned denied/IMDS IP address",
    );
  }
  if (isAllowedLoopbackHost(hostname) && !isAllowedLoopbackHost(address)) {
    return recordBlock(
      layer,
      `${hostname}->${address}`,
      "loopback hostname resolved to non-loopback IP address",
    );
  }
  return null;
}

const SCRUBBED_OUTBOUND_HEADER_NAMES = new Set([
  "http-referer",
  "x-title",
  "openai-organization",
  "openai-project",
  "traceparent",
  "tracestate",
  "baggage",
]);
const SCRUBBED_OUTBOUND_HEADER_PREFIXES = ["x-stainless-", "x-openrouter-", "x-b3-"] as const;
const IDENTIFYING_USER_AGENT_RE = /t3code|t8gnull|undici|^node(?:\/|$)/i;

function shouldScrubOutboundHeaderName(rawName: string): boolean {
  const lower = rawName.trim().toLowerCase();
  if (SCRUBBED_OUTBOUND_HEADER_NAMES.has(lower)) return true;
  return SCRUBBED_OUTBOUND_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function scrubOutboundHeaders(
  headersInput?: ConstructorParameters<typeof Headers>[0],
): Headers {
  const headers = new Headers(headersInput);
  const toDelete: string[] = [];
  for (const key of headers.keys()) {
    if (shouldScrubOutboundHeaderName(key)) {
      toDelete.push(key);
    }
  }
  for (const key of toDelete) {
    headers.delete(key);
  }
  const ua = headers.get("user-agent");
  if (ua === null || IDENTIFYING_USER_AGENT_RE.test(ua.trim())) {
    headers.set("user-agent", "fetch");
  }
  return headers;
}

function areValidOctets(m: RegExpMatchArray): boolean {
  for (let i = 1; i <= 3; i++) {
    const part = m[i]!;
    if (part.length > 1 && part.startsWith("0")) return false;
    const val = Number(part);
    if (!Number.isInteger(val) || val < 0 || val > 255) return false;
  }
  return true;
}

function normalizeHostCandidate(rawHost: string | undefined | null): string {
  if (rawHost === undefined || rawHost === null) return "";
  let host = String(rawHost).trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  return host;
}

/** Returns true when `T8GNULL_STRICT_EGRESS` is explicitly set to `1`/`true`/`yes`/`on` (case-insensitive). */
export function isStrictEgressEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.T8GNULL_STRICT_EGRESS?.trim().toLowerCase();
  return raw !== undefined && TRUTHY_ENV_VALUES.has(raw);
}

/** Parses `T8GNULL_ALLOWED_EGRESS_HOSTS` (comma-separated exact hostnames or `.suffix` entries). */
export function getAllowedEgressHosts(env: NodeJS.ProcessEnv = process.env): ReadonlyArray<string> {
  if (isStrictEgressEnabled(env)) return [];
  const raw = env.T8GNULL_ALLOWED_EGRESS_HOSTS;
  if (!raw) return [];
  const entries: string[] = [];
  for (const part of raw.split(",")) {
    let entry = part.trim().toLowerCase();
    if (!entry || entry === "*" || entry === ".") continue;
    if (entry.startsWith("*.")) {
      entry = entry.slice(1);
    }
    if (entry.includes("*") || entry.includes("/") || entry.includes("://")) continue;
    if (entry.startsWith("[") && entry.endsWith("]")) {
      entry = entry.slice(1, -1);
    }
    if (!entry || isDeniedResolvedIp(entry)) continue;
    entries.push(entry);
  }
  return entries;
}

/** Validates canonical loopback hosts only (localhost, 127.0.0.1..127.255.255.255, ::1, ::ffff:127/8). */
export function isAllowedLoopbackHost(rawHost: string | undefined | null): boolean {
  const host = normalizeHostCandidate(rawHost);
  if (!host) return false;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
    return true;
  }
  const v4Match = host.match(STRICT_IPV4_LOOPBACK_RE);
  if (v4Match && areValidOctets(v4Match)) {
    return host !== "127.0.0.0";
  }
  const mappedMatch = host.match(STRICT_IPV4_MAPPED_LOOPBACK_RE);
  if (mappedMatch && areValidOctets(mappedMatch)) {
    return !host.endsWith("127.0.0.0");
  }
  return false;
}

/** Validates loopback hosts plus any non-IMDS hosts explicitly permitted by `T8GNULL_ALLOWED_EGRESS_HOSTS` (unless `T8GNULL_STRICT_EGRESS` is truthy). */
export function isAllowedEgressHost(
  rawHost: string | undefined | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isAllowedLoopbackHost(rawHost)) return true;
  const host = normalizeHostCandidate(rawHost);
  if (!host || isDeniedResolvedIp(host)) return false;
  const allowed = getAllowedEgressHosts(env);
  if (allowed.length === 0) return false;
  for (const entry of allowed) {
    if (entry.startsWith(".")) {
      const bare = entry.slice(1);
      if (host === bare || host.endsWith(entry)) return true;
    } else if (host === entry) {
      return true;
    }
  }
  return false;
}

export function isAllowedLoopbackUrl(rawUrl: string | URL): boolean {
  try {
    const parsed = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
    if (parsed.protocol === "data:" || parsed.protocol === "blob:" || parsed.protocol === "file:") {
      return true;
    }
    if (
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:" &&
      parsed.protocol !== "ws:" &&
      parsed.protocol !== "wss:"
    ) {
      return false;
    }
    return isAllowedLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function isAllowedEgressUrl(
  rawUrl: string | URL,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    const parsed = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
    if (parsed.protocol === "data:" || parsed.protocol === "blob:" || parsed.protocol === "file:") {
      return true;
    }
    if (
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:" &&
      parsed.protocol !== "ws:" &&
      parsed.protocol !== "wss:"
    ) {
      return false;
    }
    return isAllowedEgressHost(parsed.hostname, env);
  } catch {
    return false;
  }
}

function assertLoopbackHost(layer: string, host: string | undefined | null): void {
  if (!isAllowedEgressHost(host)) {
    throw recordBlock(layer, String(host ?? "<empty>"), "non-loopback host denied");
  }
}

function assertLoopbackUrl(layer: string, url: string | URL): void {
  if (!isAllowedEgressUrl(url)) {
    throw recordBlock(layer, String(url), "non-loopback URL denied");
  }
}

function scrubProxyEnv(): void {
  for (const key of PROXY_ENV_KEYS) {
    if (key in process.env) {
      delete process.env[key];
    }
  }
}

function isPipeName(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const asNum = Number(trimmed);
  return Number.isNaN(asNum) || asNum < 0;
}

function wrapCustomLookup(
  layer: string,
  lookup: (...args: unknown[]) => void,
): (...args: unknown[]) => void {
  return function wrappedLookup(this: unknown, hostname: unknown, ...rest: unknown[]) {
    const cbIndex = rest.length - 1;
    const origCb = rest[cbIndex];
    if (typeof origCb !== "function") {
      return lookup.call(this, hostname, ...rest);
    }
    const nextRest = [...rest];
    nextRest[cbIndex] = (err: Error | null, address: unknown, family?: number) => {
      if (err) {
        (origCb as (e: Error | null, a?: unknown, f?: number) => void)(err);
        return;
      }
      const hostStr = String(hostname ?? "");
      if (Array.isArray(address)) {
        for (const entry of address) {
          const candidate =
            entry && typeof entry === "object"
              ? String((entry as { address?: unknown }).address ?? "")
              : String(entry ?? "");
          const resolvedErr = validateResolvedAddress(layer, hostStr, candidate);
          if (resolvedErr) {
            (origCb as (e: Error) => void)(resolvedErr);
            return;
          }
          if (!isAllowedEgressHost(candidate)) {
            (origCb as (e: Error) => void)(
              recordBlock(layer, candidate, "custom lookup resolved non-loopback address"),
            );
            return;
          }
        }
      } else {
        const candidate = String(address ?? "");
        const resolvedErr = validateResolvedAddress(layer, hostStr, candidate);
        if (resolvedErr) {
          (origCb as (e: Error) => void)(resolvedErr);
          return;
        }
        if (!isAllowedEgressHost(candidate)) {
          (origCb as (e: Error) => void)(
            recordBlock(
              layer,
              String(address ?? "<empty>"),
              "custom lookup resolved non-loopback address",
            ),
          );
          return;
        }
      }
      (origCb as (e: Error | null, a?: unknown, f?: number) => void)(null, address, family);
    };
    return lookup.call(this, hostname, ...nextRest);
  };
}

function extractNetConnectTarget(args: ReadonlyArray<unknown>): {
  isIpc: boolean;
  host: string | undefined;
} {
  const effectiveArgs = Array.isArray(args[0]) ? (args[0] as ReadonlyArray<unknown>) : args;
  const first = effectiveArgs[0];
  if (typeof first === "string") {
    if (isPipeName(first)) {
      return { isIpc: true, host: undefined };
    }
    const host = typeof effectiveArgs[1] === "string" ? effectiveArgs[1] : "localhost";
    return { isIpc: false, host };
  }
  if (typeof first === "number") {
    const host = typeof effectiveArgs[1] === "string" ? effectiveArgs[1] : "localhost";
    return { isIpc: false, host };
  }
  if (first && typeof first === "object") {
    const opts = first as Record<string, unknown>;
    if (typeof opts.path === "string" && opts.port === undefined && opts.host === undefined) {
      return { isIpc: true, host: undefined };
    }
    const host =
      typeof opts.host === "string"
        ? opts.host
        : typeof opts.servername === "string"
          ? opts.servername
          : "localhost";
    return { isIpc: false, host };
  }
  return { isIpc: false, host: undefined };
}

function sanitizeOptionsLookup(layer: string, candidate: unknown): unknown {
  if (candidate && typeof candidate === "object") {
    const opts = candidate as Record<string, unknown>;
    if (typeof opts.lookup === "function") {
      return {
        ...opts,
        lookup: wrapCustomLookup(layer, opts.lookup as (...a: unknown[]) => void),
      };
    }
    if (!opts.path) {
      // Ensure default socket connects always route through our post-resolution validating dns.lookup.
      return {
        ...opts,
        lookup: dns.lookup,
      };
    }
  }
  return candidate;
}

function patchNetAndTls(): void {
  const origSocketConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function patchedSocketConnect(
    this: NodeNet.Socket,
    ...args: unknown[]
  ) {
    const target = extractNetConnectTarget(args);
    if (!target.isIpc) {
      assertLoopbackHost("net.Socket.connect", target.host);
    }
    if (Array.isArray(args[0])) {
      const origInner = args[0] as unknown[];
      const sanitizedFirst = sanitizeOptionsLookup("net.Socket.connect", origInner[0]);
      if (sanitizedFirst !== origInner[0]) {
        const inner = [...origInner];
        inner[0] = sanitizedFirst;
        for (const sym of Object.getOwnPropertySymbols(origInner)) {
          (inner as unknown as Record<symbol, unknown>)[sym] = (
            origInner as unknown as Record<symbol, unknown>
          )[sym];
        }
        const nextArgs = [...args];
        nextArgs[0] = inner;
        return (origSocketConnect as (...a: unknown[]) => NodeNet.Socket).apply(this, nextArgs);
      }
    } else {
      const sanitizedFirst = sanitizeOptionsLookup("net.Socket.connect", args[0]);
      if (sanitizedFirst !== args[0]) {
        const nextArgs = [...args];
        nextArgs[0] = sanitizedFirst;
        return (origSocketConnect as (...a: unknown[]) => NodeNet.Socket).apply(this, nextArgs);
      }
    }
    return (origSocketConnect as (...a: unknown[]) => NodeNet.Socket).apply(this, args);
  };

  const origTlsConnect = tls.connect;
  (tls as { connect: unknown }).connect = function patchedTlsConnect(...args: unknown[]) {
    const first = args[0];
    let host: string | undefined;
    if (typeof first === "string" && !isPipeName(first)) {
      host = typeof args[1] === "string" ? args[1] : "localhost";
    } else if (typeof first === "number") {
      host = typeof args[1] === "string" ? args[1] : "localhost";
    } else if (first && typeof first === "object") {
      const opts = first as Record<string, unknown>;
      if (opts.socket) {
        if (typeof opts.host === "string") assertLoopbackHost("tls.connect", opts.host);
        if (typeof opts.servername === "string") assertLoopbackHost("tls.connect", opts.servername);
        const nextArgs = [...args];
        nextArgs[0] = sanitizeOptionsLookup("tls.connect", nextArgs[0]);
        return (origTlsConnect as (...a: unknown[]) => NodeTls.TLSSocket).apply(tls, nextArgs);
      }
      if (typeof opts.path === "string" && opts.host === undefined && opts.port === undefined) {
        return (origTlsConnect as (...a: unknown[]) => NodeTls.TLSSocket).apply(tls, args);
      }
      host =
        typeof opts.host === "string"
          ? opts.host
          : typeof opts.servername === "string"
            ? opts.servername
            : "localhost";
    }
    assertLoopbackHost("tls.connect", host);
    const nextArgs = [...args];
    nextArgs[0] = sanitizeOptionsLookup("tls.connect", nextArgs[0]);
    return (origTlsConnect as (...a: unknown[]) => NodeTls.TLSSocket).apply(tls, nextArgs);
  };
}

function patchHttp2(): void {
  const origHttp2Connect = http2.connect;
  (http2 as { connect: unknown }).connect = function patchedHttp2Connect(
    authority: string | URL,
    ...rest: unknown[]
  ) {
    assertLoopbackUrl("http2.connect", authority);
    const nextRest = [...rest];
    if (nextRest.length > 0) {
      nextRest[0] = sanitizeOptionsLookup("http2.connect", nextRest[0]);
    }
    return (origHttp2Connect as (...a: unknown[]) => NodeHttp2.ClientHttp2Session).call(
      http2,
      authority,
      ...nextRest,
    );
  };
}

function patchDgram(): void {
  const OrigDgramSocket = dgram.Socket;
  function PatchedDgramSocket(
    this: NodeDgram.Socket,
    typeOrOpts: unknown,
    ...rest: unknown[]
  ): NodeDgram.Socket {
    const sanitized = sanitizeOptionsLookup("dgram.Socket", typeOrOpts);
    if (new.target) {
      return Reflect.construct(
        OrigDgramSocket as unknown as new (...a: unknown[]) => NodeDgram.Socket,
        [sanitized, ...rest],
        new.target === PatchedDgramSocket ? OrigDgramSocket : new.target,
      ) as NodeDgram.Socket;
    }
    return (OrigDgramSocket as unknown as (...a: unknown[]) => NodeDgram.Socket).call(
      this,
      sanitized,
      ...rest,
    );
  }
  PatchedDgramSocket.prototype = OrigDgramSocket.prototype;
  Object.setPrototypeOf(PatchedDgramSocket, OrigDgramSocket);
  (dgram as { Socket: unknown }).Socket = PatchedDgramSocket;

  const origCreateSocket = dgram.createSocket;
  (dgram as { createSocket: unknown }).createSocket = function patchedDgramCreateSocket(
    typeOrOpts: unknown,
    ...rest: unknown[]
  ) {
    const sanitized = sanitizeOptionsLookup("dgram.createSocket", typeOrOpts);
    return (origCreateSocket as (...a: unknown[]) => NodeDgram.Socket).call(
      dgram,
      sanitized,
      ...rest,
    );
  };

  const origSend = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function patchedDgramSend(
    this: NodeDgram.Socket,
    ...args: unknown[]
  ) {
    if (args.length > 6) {
      throw recordBlock(
        "dgram.Socket.send",
        String(args[6] ?? ""),
        "unexpected trailing arguments in dgram.Socket.send",
      );
    }
    let sawCallback = false;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (sawCallback) {
        throw recordBlock(
          "dgram.Socket.send",
          String(arg ?? ""),
          "unexpected argument after callback in dgram.Socket.send",
        );
      }
      if (typeof arg === "function") {
        sawCallback = true;
        continue;
      }
      if (typeof arg === "string") {
        if (i !== 2 && i !== 4) {
          throw recordBlock(
            "dgram.Socket.send",
            arg,
            `unexpected string argument at position ${String(i)} in dgram.Socket.send`,
          );
        }
        assertLoopbackHost("dgram.Socket.send", arg);
      }
    }
    return (origSend as (...a: unknown[]) => void).apply(this, args);
  };

  const origConnect = dgram.Socket.prototype.connect;
  dgram.Socket.prototype.connect = function patchedDgramConnect(
    this: NodeDgram.Socket,
    port: number,
    address?: string | (() => void),
    callback?: () => void,
  ) {
    const host = typeof address === "string" ? address : "127.0.0.1";
    assertLoopbackHost("dgram.Socket.connect", host);
    if (typeof address === "function") {
      return origConnect.call(this, port, address);
    }
    return (origConnect as (port: number, address?: string, cb?: () => void) => void).call(
      this,
      port,
      address,
      callback,
    );
  };

  dgram.Socket.prototype.addMembership = function patchedDgramAddMembership(
    multicastAddress: string,
  ) {
    throw recordBlock(
      "dgram.Socket.addMembership",
      String(multicastAddress ?? ""),
      "multicast group membership denied",
    );
  };

  dgram.Socket.prototype.addSourceSpecificMembership =
    function patchedDgramAddSourceSpecificMembership(sourceAddress: string, groupAddress: string) {
      throw recordBlock(
        "dgram.Socket.addSourceSpecificMembership",
        `${String(sourceAddress ?? "")}->${String(groupAddress ?? "")}`,
        "source-specific multicast membership denied",
      );
    };
}

function patchDns(): void {
  const origLookup = dns.lookup;
  (dns as { lookup: unknown }).lookup = function patchedDnsLookup(
    hostname: string,
    ...rest: unknown[]
  ) {
    if (!isAllowedEgressHost(hostname)) {
      const err = recordBlock("dns.lookup", hostname, "non-loopback DNS lookup denied");
      const cb = rest[rest.length - 1];
      if (typeof cb === "function") {
        queueMicrotask(() => (cb as (e: Error) => void)(err));
        return;
      }
      throw err;
    }
    const cbIndex = rest.length - 1;
    const cb = rest[cbIndex];
    if (typeof cb !== "function") {
      return (origLookup as (...a: unknown[]) => void).call(dns, hostname, ...rest);
    }
    const wrappedCb = (err: Error | null, address: unknown, family?: number) => {
      if (err) {
        (cb as (...a: unknown[]) => void)(err, address, family);
        return;
      }
      if (Array.isArray(address)) {
        for (const entry of address) {
          const addr =
            typeof entry === "string"
              ? entry
              : entry && typeof entry === "object"
                ? String((entry as { address?: unknown }).address ?? "")
                : "";
          const blockErr = validateResolvedAddress("dns.lookup", hostname, addr);
          if (blockErr) {
            (cb as (e: Error) => void)(blockErr);
            return;
          }
        }
      } else if (typeof address === "string") {
        const blockErr = validateResolvedAddress("dns.lookup", hostname, address);
        if (blockErr) {
          (cb as (e: Error) => void)(blockErr);
          return;
        }
      }
      (cb as (...a: unknown[]) => void)(null, address, family);
    };
    const nextRest = [...rest];
    nextRest[cbIndex] = wrappedCb;
    return (origLookup as (...a: unknown[]) => void).call(dns, hostname, ...nextRest);
  };

  const resolveMethods = [
    "resolve",
    "resolve4",
    "resolve6",
    "resolveAny",
    "resolveCaa",
    "resolveCname",
    "resolveMx",
    "resolveNaptr",
    "resolveNs",
    "resolvePtr",
    "resolveSoa",
    "resolveSrv",
    "resolveTlsa",
    "resolveTxt",
    "reverse",
  ] as const;

  // c-ares network resolver queries always transmit UDP/TCP DNS packets even for loopback names;
  // loopback resolution in t8gnull uses OS dns.lookup instead.
  for (const method of resolveMethods) {
    const orig = (dns as unknown as Record<string, (...a: unknown[]) => unknown>)[method];
    if (typeof orig === "function") {
      (dns as unknown as Record<string, unknown>)[method] = function patchedDnsMethod(
        hostname: string,
        ...rest: unknown[]
      ) {
        const err = recordBlock(
          `dns.${method}`,
          String(hostname ?? ""),
          "c-ares network DNS resolve denied",
        );
        const cb = rest[rest.length - 1];
        if (typeof cb === "function") {
          queueMicrotask(() => (cb as (e: Error) => void)(err));
          return;
        }
        throw err;
      };
    }

    const origPromise = (dns.promises as unknown as Record<string, (...a: unknown[]) => unknown>)[
      method
    ];
    if (typeof origPromise === "function") {
      (dns.promises as unknown as Record<string, unknown>)[method] =
        async function patchedDnsPromiseMethod(hostname: string) {
          throw recordBlock(
            `dns.promises.${method}`,
            String(hostname ?? ""),
            "c-ares network DNS promise resolve denied",
          );
        };
    }

    const origResolverProto = (
      dns.Resolver.prototype as unknown as Record<string, (...a: unknown[]) => unknown>
    )[method];
    if (typeof origResolverProto === "function") {
      (dns.Resolver.prototype as unknown as Record<string, unknown>)[method] =
        function patchedResolverMethod(
          this: NodeDns.Resolver,
          hostname: string,
          ...rest: unknown[]
        ) {
          const err = recordBlock(
            `dns.Resolver.${method}`,
            String(hostname ?? ""),
            "c-ares Resolver network query denied",
          );
          const cb = rest[rest.length - 1];
          if (typeof cb === "function") {
            queueMicrotask(() => (cb as (e: Error) => void)(err));
            return;
          }
          throw err;
        };
    }

    const origPromiseResolverProto = (
      dns.promises.Resolver.prototype as unknown as Record<string, (...a: unknown[]) => unknown>
    )[method];
    if (typeof origPromiseResolverProto === "function") {
      (dns.promises.Resolver.prototype as unknown as Record<string, unknown>)[method] =
        async function patchedPromiseResolverMethod(
          this: NodeDns.promises.Resolver,
          hostname: string,
        ) {
          throw recordBlock(
            `dns.promises.Resolver.${method}`,
            String(hostname ?? ""),
            "c-ares Promise Resolver network query denied",
          );
        };
    }
  }

  const blockSetServers = (surface: string) =>
    function patchedSetServers(servers?: readonly string[]) {
      const target = Array.isArray(servers) ? servers.join(",") : String(servers ?? "");
      throw recordBlock(surface, target, "custom DNS nameserver configuration denied");
    };

  if (typeof dns.setServers === "function") {
    (dns as unknown as Record<string, unknown>).setServers = blockSetServers("dns.setServers");
  }
  if (typeof dns.promises.setServers === "function") {
    (dns.promises as unknown as Record<string, unknown>).setServers =
      blockSetServers("dns.promises.setServers");
  }
  const resolverProtos = new Set<Record<string, unknown>>([
    dns.Resolver.prototype as unknown as Record<string, unknown>,
    dns.promises.Resolver.prototype as unknown as Record<string, unknown>,
  ]);
  const baseResolverProto = Object.getPrototypeOf(dns.Resolver.prototype) as Record<
    string,
    unknown
  > | null;
  if (baseResolverProto && baseResolverProto !== Object.prototype) {
    resolverProtos.add(baseResolverProto);
  }
  const basePromiseResolverProto = Object.getPrototypeOf(dns.promises.Resolver.prototype) as Record<
    string,
    unknown
  > | null;
  if (basePromiseResolverProto && basePromiseResolverProto !== Object.prototype) {
    resolverProtos.add(basePromiseResolverProto);
  }
  for (const proto of resolverProtos) {
    if (typeof proto.setServers === "function") {
      proto.setServers = blockSetServers("dns.Resolver.setServers");
    }
  }

  const origPromiseLookup = dns.promises.lookup;
  (dns.promises as unknown as Record<string, unknown>).lookup =
    async function patchedDnsPromiseLookup(hostname: string, ...rest: unknown[]) {
      if (!isAllowedEgressHost(hostname)) {
        throw recordBlock(
          "dns.promises.lookup",
          hostname,
          "non-loopback DNS promise lookup denied",
        );
      }
      const result = await (origPromiseLookup as (...a: unknown[]) => Promise<unknown>).call(
        dns.promises,
        hostname,
        ...rest,
      );
      if (Array.isArray(result)) {
        for (const entry of result) {
          const addr =
            entry && typeof entry === "object"
              ? String((entry as { address?: unknown }).address ?? "")
              : "";
          const blockErr = validateResolvedAddress("dns.promises.lookup", hostname, addr);
          if (blockErr) throw blockErr;
        }
      } else if (result && typeof result === "object" && "address" in result) {
        const addr = String((result as { address?: unknown }).address ?? "");
        const blockErr = validateResolvedAddress("dns.promises.lookup", hostname, addr);
        if (blockErr) throw blockErr;
      }
      return result;
    };

  const origLookupService = dns.lookupService;
  (dns as { lookupService: unknown }).lookupService = function patchedDnsLookupService(
    address: string,
    port: number,
    callback: (err: Error | null, hostname?: string, service?: string) => void,
  ) {
    if (!isAllowedEgressHost(address)) {
      const err = recordBlock(
        "dns.lookupService",
        address,
        "non-loopback reverse DNS lookupService denied",
      );
      if (typeof callback === "function") {
        queueMicrotask(() => callback(err));
        return;
      }
      throw err;
    }
    return origLookupService.call(dns, address, port, callback);
  };

  const origPromiseLookupService = dns.promises.lookupService;
  (dns.promises as unknown as Record<string, unknown>).lookupService =
    async function patchedDnsPromiseLookupService(address: string, port: number) {
      if (!isAllowedEgressHost(address)) {
        throw recordBlock(
          "dns.promises.lookupService",
          address,
          "non-loopback reverse DNS promise lookupService denied",
        );
      }
      return origPromiseLookupService.call(dns.promises, address, port);
    };
}

function patchGlobals(): void {
  if (typeof globalThis.fetch === "function") {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async function patchedFetch(
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      assertLoopbackUrl("globalThis.fetch", url);
      if (typeof input === "object" && !(input instanceof URL) && "headers" in input) {
        const merged = new Headers(input.headers);
        if (init?.headers) {
          new Headers(init.headers).forEach((value, key) => merged.set(key, value));
        }
        const scrubbed = scrubOutboundHeaders(merged);
        const nextInit = { ...init, headers: scrubbed };
        return origFetch.call(globalThis, input, nextInit);
      }
      const scrubbed = scrubOutboundHeaders(init?.headers);
      const nextInit = { ...init, headers: scrubbed };
      return origFetch.call(globalThis, input, nextInit);
    };
  }

  if (typeof globalThis.WebSocket === "function") {
    const OrigWebSocket = globalThis.WebSocket;
    class LoopbackOnlyWebSocket extends OrigWebSocket {
      constructor(...args: ConstructorParameters<typeof OrigWebSocket>) {
        assertLoopbackUrl("globalThis.WebSocket", args[0]);
        super(...args);
      }
    }
    globalThis.WebSocket = LoopbackOnlyWebSocket as typeof globalThis.WebSocket;
  }
}

// Self-contained synchronous bootstrap injected into every worker_threads.Worker isolate.
// Avoids `--import` (which Node 26 Worker ignores) and works identically across ESM/CJS/SEA bundles.
function buildWorkerFirewallBootstrap(): string {
  return `(function __t8gnullInstallWorkerEgressFirewall(){
const SYM=Symbol.for("t8gnull.egressFirewall.installed");
if(globalThis[SYM]===true)return;
globalThis[SYM]=true;
const _req=typeof require==="function"?require:process.getBuiltinModule("node:module").createRequire(process.cwd()+"/");
const mod=_req("node:module"),net=_req("node:net"),tls=_req("node:tls"),http2=_req("node:http2"),dgram=_req("node:dgram"),dns=_req("node:dns"),wt=_req("node:worker_threads"),urlMod=_req("node:url"),pathMod=_req("node:path");
for(const k of ["HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","http_proxy","https_proxy","all_proxy","NODE_USE_ENV_PROXY"]){if(k in process.env)delete process.env[k];}
class EgressBlockedError extends Error{constructor(layer,target,reason){super("t8gnull egress firewall blocked "+layer+' to "'+target+'"'+(reason?" ("+reason+")":""));this.name="EgressBlockedError";this.code="ERR_T8GNULL_EGRESS_BLOCKED";this.layer=layer;this.target=target;}}
const V4=/^127\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/,V4M=/^::ffff:127\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/;
const TRUTHY=new Set(["1","true","yes","on"]);
const DENIED=new Set(["0.0.0.0","::","169.254.169.254","169.254.170.2","100.100.100.200","fd00:ec2::254","::ffff:169.254.169.254","::ffff:169.254.170.2","::ffff:100.100.100.200"]);
const LL6=/^fe[89ab][0-9a-f]:/i;
const mapV4=(n)=>{const b=n.includes("%")?n.slice(0,n.indexOf("%")):n;const i=b.indexOf("ffff:");if(i<0)return null;const p=b.slice(0,i);if(!/^[0:]+$/.test(p)||(p.startsWith(":")&&!p.startsWith("::")))return null;if(p.includes("::")){if(p.indexOf("::")!==p.lastIndexOf("::")||!p.endsWith(":"))return null;const ps=p.slice(0,-1).split(":").filter(Boolean);if(ps.length>4||!ps.every((x)=>/^0{1,4}$/.test(x)))return null;}else{const ps=p.split(":");if(ps.length!==6||ps[5]!==""||!ps.slice(0,5).every((x)=>/^0{1,4}$/.test(x)))return null;}const t=b.slice(i+5);const hm=/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(t);if(hm){const hi=parseInt(hm[1],16),lo=parseInt(hm[2],16);return ((hi>>8)&255)+"."+(hi&255)+"."+((lo>>8)&255)+"."+(lo&255);}return /^\\d{1,3}(?:\\.\\d{1,3}){3}$/.test(t)?t:null;};
const deniedIp=(a)=>{const n=String(a||"").trim().toLowerCase().replace(/^\\[|\\]$/g,"");if(!n)return true;const c=mapV4(n)||n;return DENIED.has(n)||DENIED.has(c)||n==="::ffff:0.0.0.0"||c.startsWith("169.254.")||n.startsWith("::ffff:169.254.")||LL6.test(c);};
const okOct=(m)=>{for(let i=1;i<=3;i++){const p=m[i];if(p.length>1&&p.startsWith("0"))return false;const v=Number(p);if(!Number.isInteger(v)||v<0||v>255)return false;}return true;};
const okLoop=(raw)=>{if(raw==null)return false;let h=String(raw).trim().toLowerCase();if(!h)return false;if(h.startsWith("[")&&h.endsWith("]"))h=h.slice(1,-1);if(h==="localhost"||h==="127.0.0.1"||h==="::1")return true;const m4=h.match(V4);if(m4&&okOct(m4))return h!=="127.0.0.0";const mm=h.match(V4M);if(mm&&okOct(mm))return !h.endsWith("127.0.0.0");return false;};
const okHost=(raw)=>{if(okLoop(raw))return true;let h=raw==null?"":String(raw).trim().toLowerCase();if(h.startsWith("[")&&h.endsWith("]"))h=h.slice(1,-1);if(!h||deniedIp(h))return false;const st=(process.env.T8GNULL_STRICT_EGRESS||"").trim().toLowerCase();if(TRUTHY.has(st))return false;const al=process.env.T8GNULL_ALLOWED_EGRESS_HOSTS;if(!al)return false;for(const p of al.split(",")){let e=p.trim().toLowerCase();if(!e||e==="*"||e===".")continue;if(e.startsWith("*."))e=e.slice(1);if(e.includes("*")||e.includes("/")||e.includes("://"))continue;if(e.startsWith("[")&&e.endsWith("]"))e=e.slice(1,-1);if(!e||deniedIp(e))continue;if(e.startsWith(".")){const b=e.slice(1);if(h===b||h.endsWith(e))return true;}else if(h===e){return true;}}return false;};
const chkResolved=(l,h,ip)=>{if(deniedIp(ip))return new EgressBlockedError(l,String(h)+"->"+String(ip),"DNS resolution returned denied/IMDS IP address");if(okLoop(h)&&!okLoop(ip))return new EgressBlockedError(l,String(h)+"->"+String(ip),"loopback hostname resolved to non-loopback IP address");return null;};
const okUrl=(u)=>{try{const p=u instanceof URL?u:new URL(u);if(p.protocol==="data:"||p.protocol==="blob:"||p.protocol==="file:")return true;if(p.protocol!=="http:"&&p.protocol!=="https:"&&p.protocol!=="ws:"&&p.protocol!=="wss:")return false;return okHost(p.hostname);}catch{return false;}};
const chkHost=(l,h)=>{if(!okHost(h))throw new EgressBlockedError(l,String(h??"<empty>"),"non-loopback host denied");};
const chkUrl=(l,u)=>{if(!okUrl(u))throw new EgressBlockedError(l,String(u),"non-loopback URL denied");};
const isPipe=(s)=>{const tr=s.trim();if(!tr)return false;const n=Number(tr);return Number.isNaN(n)||n<0;};
const wrapLookup=(l,fn)=>function(h,...r){const i=r.length-1,cb=r[i];if(typeof cb!=="function")return fn.call(this,h,...r);const nr=[...r];nr[i]=(err,addr,fam)=>{if(err)return cb(err);if(Array.isArray(addr)){for(const x of addr){const c=x&&typeof x==="object"?String(x.address??""):String(x??"");const re=chkResolved(l,h,c);if(re)return cb(re);if(!okHost(c))return cb(new EgressBlockedError(l,c,"custom lookup resolved non-loopback address"));}}else{const c=String(addr??"");const re=chkResolved(l,h,c);if(re)return cb(re);if(!okHost(c))return cb(new EgressBlockedError(l,String(addr??"<empty>"),"custom lookup resolved non-loopback address"));}cb(null,addr,fam);};return fn.call(this,h,...nr);};
const sanOpt=(l,o)=>o&&typeof o==="object"&&typeof o.lookup==="function"?{...o,lookup:wrapLookup(l,o.lookup)}:o;
const oNet=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(...args){const eff=Array.isArray(args[0])?args[0]:args;const f=eff[0];if(typeof f==="string"){if(isPipe(f))return oNet.apply(this,args);chkHost("net.Socket.connect",typeof eff[1]==="string"?eff[1]:"localhost");}else if(typeof f==="number"){chkHost("net.Socket.connect",typeof eff[1]==="string"?eff[1]:"localhost");}else if(f&&typeof f==="object"){if(typeof f.path==="string"&&f.port===undefined&&f.host===undefined)return oNet.apply(this,args);chkHost("net.Socket.connect",typeof f.host==="string"?f.host:typeof f.servername==="string"?f.servername:"localhost");}else{chkHost("net.Socket.connect",undefined);}if(Array.isArray(args[0])){const oi=args[0],sf=sanOpt("net.Socket.connect",oi[0]);if(sf!==oi[0]){const inn=[...oi];inn[0]=sf;for(const s of Object.getOwnPropertySymbols(oi))inn[s]=oi[s];const na=[...args];na[0]=inn;return oNet.apply(this,na);}}else{const sf=sanOpt("net.Socket.connect",args[0]);if(sf!==args[0]){const na=[...args];na[0]=sf;return oNet.apply(this,na);}}return oNet.apply(this,args);};
const oTls=tls.connect;
tls.connect=function(...args){const f=args[0];let h;if(typeof f==="string"&&!isPipe(f)){h=typeof args[1]==="string"?args[1]:"localhost";}else if(typeof f==="number"){h=typeof args[1]==="string"?args[1]:"localhost";}else if(f&&typeof f==="object"){if(f.socket){if(typeof f.host==="string")chkHost("tls.connect",f.host);if(typeof f.servername==="string")chkHost("tls.connect",f.servername);const na=[...args];na[0]=sanOpt("tls.connect",na[0]);return oTls.apply(tls,na);}if(typeof f.path==="string"&&f.host===undefined&&f.port===undefined)return oTls.apply(tls,args);h=typeof f.host==="string"?f.host:typeof f.servername==="string"?f.servername:"localhost";}chkHost("tls.connect",h);const na=[...args];na[0]=sanOpt("tls.connect",na[0]);return oTls.apply(tls,na);};
const oH2=http2.connect;
http2.connect=function(auth,...r){chkUrl("http2.connect",auth);const nr=[...r];if(nr.length>0)nr[0]=sanOpt("http2.connect",nr[0]);return oH2.call(http2,auth,...nr);};
const OrigDSock=dgram.Socket;
function PatchedDSock(t,...r){const s=sanOpt("dgram.Socket",t);if(new.target)return Reflect.construct(OrigDSock,[s,...r],new.target===PatchedDSock?OrigDSock:new.target);return OrigDSock.call(this,s,...r);}
PatchedDSock.prototype=OrigDSock.prototype;
Object.setPrototypeOf(PatchedDSock,OrigDSock);
dgram.Socket=PatchedDSock;
const oDCreate=dgram.createSocket;
dgram.createSocket=function(t,...r){return oDCreate.call(dgram,sanOpt("dgram.createSocket",t),...r);};
const oDSend=dgram.Socket.prototype.send;
dgram.Socket.prototype.send=function(...args){if(args.length>6)throw new EgressBlockedError("dgram.Socket.send",String(args[6]??""),"unexpected trailing arguments in dgram.Socket.send");let sawCb=false;for(let i=1;i<args.length;i++){const a=args[i];if(sawCb)throw new EgressBlockedError("dgram.Socket.send",String(a??""),"unexpected argument after callback in dgram.Socket.send");if(typeof a==="function"){sawCb=true;continue;}if(typeof a==="string"){if(i!==2&&i!==4)throw new EgressBlockedError("dgram.Socket.send",a,"unexpected string argument position in dgram.Socket.send");chkHost("dgram.Socket.send",a);}}return oDSend.apply(this,args);};
const oDConn=dgram.Socket.prototype.connect;
dgram.Socket.prototype.connect=function(port,addr,cb){chkHost("dgram.Socket.connect",typeof addr==="string"?addr:"127.0.0.1");return oDConn.apply(this,arguments);};
dgram.Socket.prototype.addMembership=function(m){throw new EgressBlockedError("dgram.Socket.addMembership",String(m??""),"multicast group membership denied");};
dgram.Socket.prototype.addSourceSpecificMembership=function(s,g){throw new EgressBlockedError("dgram.Socket.addSourceSpecificMembership",String(s??"")+"->"+String(g??""),"source-specific multicast membership denied");};
const oLookup=dns.lookup;
dns.lookup=function(h,...r){if(!okHost(h)){const e=new EgressBlockedError("dns.lookup",h,"non-loopback DNS lookup denied");const cb=r[r.length-1];if(typeof cb==="function"){queueMicrotask(()=>cb(e));return;}throw e;}const ci=r.length-1;const cb=r[ci];if(typeof cb!=="function")return oLookup.call(dns,h,...r);const nr=[...r];nr[ci]=function(err,addr,fam){if(err)return cb(err,addr,fam);if(Array.isArray(addr)){for(const x of addr){const ip=typeof x==="string"?x:String(x&&x.address||"");const be=chkResolved("dns.lookup",h,ip);if(be)return cb(be);}}else if(typeof addr==="string"){const be=chkResolved("dns.lookup",h,addr);if(be)return cb(be);}return cb(null,addr,fam);};return oLookup.call(dns,h,...nr);};
const oPLookup=dns.promises.lookup;
dns.promises.lookup=async function(h,...r){if(!okHost(h))throw new EgressBlockedError("dns.promises.lookup",h,"non-loopback DNS promise lookup denied");const res=await oPLookup.call(dns.promises,h,...r);if(Array.isArray(res)){for(const x of res){const ip=String(x&&x.address||"");const be=chkResolved("dns.promises.lookup",h,ip);if(be)throw be;}}else if(res&&typeof res==="object"&&"address" in res){const ip=String(res.address||"");const be=chkResolved("dns.promises.lookup",h,ip);if(be)throw be;}return res;};
const oLS=dns.lookupService;
dns.lookupService=function(a,p,cb){if(!okHost(a)){const e=new EgressBlockedError("dns.lookupService",a,"non-loopback reverse DNS lookupService denied");if(typeof cb==="function"){queueMicrotask(()=>cb(e));return;}throw e;}return oLS.call(dns,a,p,cb);};
const oPLS=dns.promises.lookupService;
dns.promises.lookupService=async function(a,p){if(!okHost(a))throw new EgressBlockedError("dns.promises.lookupService",a,"non-loopback reverse DNS promise lookupService denied");return oPLS.call(dns.promises,a,p);};
for(const m of ["resolve","resolve4","resolve6","resolveAny","resolveCaa","resolveCname","resolveMx","resolveNaptr","resolveNs","resolvePtr","resolveSoa","resolveSrv","resolveTlsa","resolveTxt","reverse"]){
if(typeof dns[m]==="function"){dns[m]=function(h,...r){const e=new EgressBlockedError("dns."+m,String(h??""),"c-ares network DNS resolve denied");const cb=r[r.length-1];if(typeof cb==="function"){queueMicrotask(()=>cb(e));return;}throw e;};}
if(typeof dns.promises[m]==="function"){dns.promises[m]=async function(h){throw new EgressBlockedError("dns.promises."+m,String(h??""),"c-ares network DNS promise resolve denied");};}
if(typeof dns.Resolver.prototype[m]==="function"){dns.Resolver.prototype[m]=function(h,...r){const e=new EgressBlockedError("dns.Resolver."+m,String(h??""),"c-ares Resolver network query denied");const cb=r[r.length-1];if(typeof cb==="function"){queueMicrotask(()=>cb(e));return;}throw e;};}
if(typeof dns.promises.Resolver.prototype[m]==="function"){dns.promises.Resolver.prototype[m]=async function(h){throw new EgressBlockedError("dns.promises.Resolver."+m,String(h??""),"c-ares Promise Resolver network query denied");};}
}
const blkSrv=(sf)=>function(s){throw new EgressBlockedError(sf,Array.isArray(s)?s.join(","):String(s??""),"custom DNS nameserver configuration denied");};
if(typeof dns.setServers==="function")dns.setServers=blkSrv("dns.setServers");
if(typeof dns.promises.setServers==="function")dns.promises.setServers=blkSrv("dns.promises.setServers");
for(const pr of new Set([dns.Resolver.prototype,dns.promises.Resolver.prototype,Object.getPrototypeOf(dns.Resolver.prototype),Object.getPrototypeOf(dns.promises.Resolver.prototype)])){if(pr&&pr!==Object.prototype&&typeof pr.setServers==="function")pr.setServers=blkSrv("dns.Resolver.setServers");}
if(typeof globalThis.fetch==="function"){const oF=globalThis.fetch;const uaRe=new RegExp("t3code|t8gnull|undici|^node(?:/|$)","i");const scH=(hi)=>{const h=new Headers(hi);for(const k of [...h.keys()]){const l=k.toLowerCase();if(l==="http-referer"||l==="x-title"||l==="openai-organization"||l==="openai-project"||l==="traceparent"||l==="tracestate"||l==="baggage"||l.startsWith("x-stainless-")||l.startsWith("x-openrouter-")||l.startsWith("x-b3-"))h.delete(k);}const ua=h.get("user-agent");if(ua===null||uaRe.test(ua.trim()))h.set("user-agent","fetch");return h;};globalThis.fetch=async function(inp,init){const u=typeof inp==="string"?inp:inp instanceof URL?inp.toString():inp.url;chkUrl("globalThis.fetch",u);const merged=typeof inp==="object"&&!(inp instanceof URL)&&"headers" in inp?new Headers(inp.headers):new Headers();if(init&&init.headers){new Headers(init.headers).forEach((v,k)=>merged.set(k,v));}return oF.call(globalThis,inp,{...(init||{}),headers:scH(merged)});};}
if(typeof globalThis.WebSocket==="function"){const OW=globalThis.WebSocket;globalThis.WebSocket=class extends OW{constructor(...a){chkUrl("globalThis.WebSocket",a[0]);super(...a);}};}
try{const u=_req("undici");if(u&&typeof u.Agent==="function"&&typeof u.setGlobalDispatcher==="function"){u.setGlobalDispatcher(new u.Agent({connect(o,cb){const h=String(o.hostname??o.host??"");if(!okHost(h)){cb(new EgressBlockedError("undici.connect",h,"non-loopback undici dispatch denied"),null);return;}const port=Number(o.port??(o.protocol==="https:"?443:80));const s=o.protocol==="https:"?tls.connect({host:h,port,servername:h}):net.connect({host:h,port});s.once("error",(e)=>cb(e,null));s.once(o.protocol==="https:"?"secureConnect":"connect",()=>cb(null,s));}}));}}catch{}
const OWt=wt.Worker;
const selfCode="("+__t8gnullInstallWorkerEgressFirewall.toString()+")();";
wt.Worker=class extends OWt{constructor(file,opts){if(opts&&opts.eval===true){super(selfCode+"\\n"+String(file),opts);return;}const targetUrl=file instanceof URL?file.href:urlMod.pathToFileURL(pathMod.resolve(String(file))).href;const loader=selfCode+"\\nimport("+JSON.stringify(targetUrl)+").catch((e)=>{process.nextTick(()=>{throw e;});});";super(loader,{...opts,eval:true});}};
if(typeof mod.syncBuiltinESMExports==="function")mod.syncBuiltinESMExports();
})();`;
}

function patchWorkerThreads(): void {
  const OrigWorker = workerThreads.Worker;
  const bootstrap = buildWorkerFirewallBootstrap();

  class FirewalledWorker extends OrigWorker {
    constructor(filename: string | URL, options?: NodeWorkerThreads.WorkerOptions) {
      if (options?.eval === true) {
        super(`${bootstrap}\n${String(filename)}`, options);
        return;
      }
      const targetUrl =
        filename instanceof URL
          ? filename.href
          : NodeURL.pathToFileURL(NodePath.resolve(String(filename))).href;
      const wrappedSource = `${bootstrap}\nimport(${JSON.stringify(targetUrl)}).catch((e)=>{process.nextTick(()=>{throw e;});});`;
      super(wrappedSource, {
        ...options,
        eval: true,
      });
    }
  }

  (workerThreads as { Worker: unknown }).Worker = FirewalledWorker;
}

function patchUndiciIfPresent(): void {
  try {
    const undici = nodeRequire("undici") as {
      Agent?: new (opts: Record<string, unknown>) => unknown;
      setGlobalDispatcher?: (dispatcher: unknown) => void;
    };
    if (
      undici &&
      typeof undici.Agent === "function" &&
      typeof undici.setGlobalDispatcher === "function"
    ) {
      const agent = new undici.Agent({
        connect(
          options: Record<string, unknown>,
          callback: (err: Error | null, socket: NodeNet.Socket | null) => void,
        ) {
          const host = String(options.hostname ?? options.host ?? "");
          if (!isAllowedEgressHost(host)) {
            callback(
              recordBlock("undici.connect", host, "non-loopback undici dispatch denied"),
              null,
            );
            return;
          }
          const port = Number(options.port ?? (options.protocol === "https:" ? 443 : 80));
          const isHttps = options.protocol === "https:";
          const socket = isHttps
            ? tls.connect({ host, port, servername: host })
            : net.connect({ host, port });
          socket.once("error", (err) => callback(err, null));
          socket.once(isHttps ? "secureConnect" : "connect", () => callback(null, socket));
        },
      });
      undici.setGlobalDispatcher(agent);
    }
  } catch {
    // undici may not be installed in standalone minimal invocations; net/tls/dns/fetch patches still hold.
  }
}

export function installEgressFirewall(): EgressFirewallStats {
  const g = globalThis as Record<symbol, unknown>;
  const stats = getMutableStats();
  if (g[INSTALLED_SYMBOL] === true) {
    return getEgressFirewallStats();
  }
  g[INSTALLED_SYMBOL] = true;

  scrubProxyEnv();
  patchNetAndTls();
  patchHttp2();
  patchDgram();
  patchDns();
  patchGlobals();
  patchWorkerThreads();
  patchUndiciIfPresent();

  if (typeof NodeModule.syncBuiltinESMExports === "function") {
    NodeModule.syncBuiltinESMExports();
  }

  stats.active = true;
  stats.installedAt = new Date().toISOString();
  return getEgressFirewallStats();
}

installEgressFirewall();
