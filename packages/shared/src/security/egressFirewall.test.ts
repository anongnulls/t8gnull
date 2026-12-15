// @effect-diagnostics nodeBuiltinImport:off globalFetch:off
import * as NodeDgram from "node:dgram";
import * as NodeDns from "node:dns";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";
import * as NodeWorkerThreads from "node:worker_threads";
import { describe, expect, it } from "vite-plus/test";

import {
  EgressBlockedError,
  getEgressFirewallStats,
  installEgressFirewall,
  isAllowedEgressHost,
  isAllowedLoopbackHost,
  isAllowedLoopbackUrl,
  isDeniedResolvedIp,
  isStrictEgressEnabled,
} from "./egressFirewall.ts";

describe("t8gnull preload egressFirewall", () => {
  it("allows only canonical loopback hosts and rejects bypass encodings", () => {
    for (const allowed of ["127.0.0.1", "127.0.0.2", "::1", "[::1]", "localhost", "LOCALHOST"]) {
      expect(isAllowedLoopbackHost(allowed)).toBe(true);
    }

    for (const denied of [
      "",
      null,
      undefined,
      "example.com",
      "1.1.1.1",
      "0.0.0.0",
      "::",
      "[::]",
      "127.0.0.1.nip.io",
      "localhost.evil.com",
      "0177.0.0.1",
      "0x7f000001",
      "2130706433",
      "169.254.169.254",
      "10.0.0.1",
      "192.168.1.1",
    ]) {
      expect(isAllowedLoopbackHost(denied)).toBe(false);
    }
  });

  it("allows loopback URLs and blocks external/dangerous URLs", () => {
    expect(isAllowedLoopbackUrl("http://127.0.0.1:3773/api")).toBe(true);
    expect(isAllowedLoopbackUrl("http://localhost:3773/ws")).toBe(true);
    expect(isAllowedLoopbackUrl("ws://[::1]:3773/ws")).toBe(true);

    expect(isAllowedLoopbackUrl("https://example.com")).toBe(false);
    expect(isAllowedLoopbackUrl("wss://evil.example.com/ws")).toBe(false);
    expect(isAllowedLoopbackUrl("http://0.0.0.0:3773")).toBe(false);
    expect(isAllowedLoopbackUrl("http://127.0.0.1.nip.io")).toBe(false);
    expect(isAllowedLoopbackUrl("not-a-url")).toBe(false);
  });

  it("blocks outbound TCP, TLS, HTTP/2, UDP, DNS, fetch, and WebSocket while permitting loopback", async () => {
    const statsBefore = installEgressFirewall();
    expect(statsBefore.active).toBe(true);

    expect(() => NodeNet.connect({ host: "1.1.1.1", port: 443 })).toThrow(EgressBlockedError);
    expect(() => NodeNet.connect({ host: "0.0.0.0", port: 80 })).toThrow(EgressBlockedError);
    expect(() => NodeTls.connect({ host: "example.com", port: 443 })).toThrow(EgressBlockedError);
    expect(() => NodeHttp2.connect("https://example.com")).toThrow(EgressBlockedError);
    await expect(fetch("https://example.com/")).rejects.toThrow(EgressBlockedError);
    await expect(NodeDns.promises.lookup("example.com")).rejects.toThrow(EgressBlockedError);
    await expect(NodeDns.promises.resolve4("example.com")).rejects.toThrow(EgressBlockedError);

    const resolver = new NodeDns.promises.Resolver();
    await expect(resolver.resolve4("example.com")).rejects.toThrow(EgressBlockedError);

    expect(() => new WebSocket("wss://example.com/ws")).toThrow(EgressBlockedError);

    const udp = NodeDgram.createSocket("udp4");
    try {
      expect(() => udp.send("probe", 53, "1.1.1.1")).toThrow(EgressBlockedError);
    } finally {
      udp.close();
    }

    const server = NodeHttp.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("loopback-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address() as NodeNet.AddressInfo;
      const response = await fetch(`http://127.0.0.1:${addr.port}/`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("loopback-ok");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const statsAfter = getEgressFirewallStats();
    expect(statsAfter.blockedCount).toBeGreaterThanOrEqual(statsBefore.blockedCount + 9);
  });

  it("propagates the egress firewall into both eval and file worker_threads.Worker isolates", async () => {
    installEgressFirewall();

    const evalResult = await new Promise<Record<string, string>>((resolve, reject) => {
      const w = new NodeWorkerThreads.Worker(
        `
        const { parentPort } = require("node:worker_threads");
        const net = require("node:net");
        const dns = require("node:dns");
        (async () => {
          const out = {};
          try { net.connect({ host: "1.1.1.1", port: 443 }); out.net = "ALLOWED"; } catch (e) { out.net = e.code || e.name; }
          try { await fetch("https://example.com/"); out.fetch = "ALLOWED"; } catch (e) { out.fetch = e.code || e.name; }
          try { await dns.promises.lookup("example.com"); out.dns = "ALLOWED"; } catch (e) { out.dns = e.code || e.name; }
          parentPort.postMessage(out);
        })();
        `,
        { eval: true },
      );
      w.once("message", resolve);
      w.once("error", reject);
    });
    expect(evalResult).toEqual({
      net: "ERR_T8GNULL_EGRESS_BLOCKED",
      fetch: "ERR_T8GNULL_EGRESS_BLOCKED",
      dns: "ERR_T8GNULL_EGRESS_BLOCKED",
    });

    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t8gnull-wt-fw-"));
    const workerFile = NodePath.join(tmpDir, "probe-worker.mjs");
    NodeFS.writeFileSync(
      workerFile,
      `
      import { parentPort } from "node:worker_threads";
      import * as net from "node:net";
      import * as dns from "node:dns";
      const out = {};
      try { net.connect({ host: "8.8.8.8", port: 53 }); out.net = "ALLOWED"; } catch (e) { out.net = e.code || e.name; }
      try { await fetch("https://example.com/"); out.fetch = "ALLOWED"; } catch (e) { out.fetch = e.code || e.name; }
      try { await dns.promises.lookup("example.com"); out.dns = "ALLOWED"; } catch (e) { out.dns = e.code || e.name; }
      parentPort.postMessage(out);
      `,
    );
    try {
      const fileResult = await new Promise<Record<string, string>>((resolve, reject) => {
        const w = new NodeWorkerThreads.Worker(workerFile);
        w.once("message", resolve);
        w.once("error", reject);
      });
      expect(fileResult).toEqual({
        net: "ERR_T8GNULL_EGRESS_BLOCKED",
        fetch: "ERR_T8GNULL_EGRESS_BLOCKED",
        dns: "ERR_T8GNULL_EGRESS_BLOCKED",
      });
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks dgram.send trailing-argument bypasses and multicast membership joins", async () => {
    installEgressFirewall();

    const udp = NodeDgram.createSocket("udp4");
    await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", resolve));
    try {
      // Trailing loopback string after callback must not mask args[4] = "1.1.1.1"
      expect(() =>
        (udp.send as unknown as (...args: unknown[]) => void)(
          Buffer.from("hi"),
          0,
          2,
          53,
          "1.1.1.1",
          () => {},
          "127.0.0.1",
        ),
      ).toThrow(EgressBlockedError);

      // Trailing argument after callback even when destination is loopback
      expect(() =>
        (udp.send as unknown as (...args: unknown[]) => void)(
          Buffer.from("hi"),
          53,
          "127.0.0.1",
          () => {},
          "127.0.0.1",
        ),
      ).toThrow(EgressBlockedError);

      // Unexpected string at wrong positional index
      expect(() =>
        (udp.send as unknown as (...args: unknown[]) => void)(
          Buffer.from("hi"),
          0,
          2,
          53,
          "1.1.1.1",
          "127.0.0.1",
        ),
      ).toThrow(EgressBlockedError);

      // Multicast group membership joins must be blocked
      expect(() => udp.addMembership("224.0.0.251")).toThrow(EgressBlockedError);
      expect(() => udp.addSourceSpecificMembership("1.1.1.1", "232.0.0.1")).toThrow(
        EgressBlockedError,
      );

      // Valid loopback send still works
      const receiver = NodeDgram.createSocket("udp4");
      await new Promise<void>((resolve) => receiver.bind(0, "127.0.0.1", resolve));
      try {
        const port = receiver.address().port;
        const received = new Promise<string>((resolve) => {
          receiver.once("message", (msg) => resolve(msg.toString("utf8")));
        });
        await new Promise<void>((resolve, reject) => {
          udp.send(Buffer.from("ok"), 0, 2, port, "127.0.0.1", (err) => {
            if (err) reject(err);
            else resolve();
          });
        });
        expect(await received).toBe("ok");
      } finally {
        receiver.close();
      }
    } finally {
      udp.close();
    }
  });

  it("unconditionally blocks c-ares DNS resolve* and setServers while keeping loopback lookup", async () => {
    installEgressFirewall();

    // Even loopback hostnames must be blocked on c-ares resolve* because c-ares hits UDP :53
    await expect(NodeDns.promises.resolve4("localhost")).rejects.toThrow(EgressBlockedError);
    await expect(NodeDns.promises.resolve6("localhost")).rejects.toThrow(EgressBlockedError);
    await expect(NodeDns.promises.resolveTxt("localhost")).rejects.toThrow(EgressBlockedError);
    await expect(NodeDns.promises.reverse("127.0.0.1")).rejects.toThrow(EgressBlockedError);

    // Callback API must deliver EgressBlockedError
    const cbErr = await new Promise<unknown>((resolve) => {
      NodeDns.resolve4("localhost", (err) => resolve(err));
    });
    expect(cbErr).toBeInstanceOf(EgressBlockedError);

    // setServers must be blocked across module and Resolver prototypes
    expect(() => NodeDns.setServers(["1.1.1.1"])).toThrow(EgressBlockedError);
    expect(() => NodeDns.promises.setServers(["1.1.1.1"])).toThrow(EgressBlockedError);

    const resolver = new NodeDns.Resolver();
    expect(() => resolver.setServers(["1.1.1.1"])).toThrow(EgressBlockedError);
    const resolverCbErr = await new Promise<unknown>((resolve) => {
      resolver.resolve4("127.1.2.3", (err) => resolve(err));
    });
    expect(resolverCbErr).toBeInstanceOf(EgressBlockedError);

    const promiseResolver = new NodeDns.promises.Resolver();
    expect(() => promiseResolver.setServers(["1.1.1.1"])).toThrow(EgressBlockedError);
    await expect(promiseResolver.resolve4("127.1.2.3")).rejects.toThrow(EgressBlockedError);

    // OS loopback dns.lookup remains permitted
    const lookupRes = await NodeDns.promises.lookup("localhost");
    expect(["127.0.0.1", "::1"]).toContain(lookupRes.address);
  });

  it("blocks dgram trailing-argument bypasses and c-ares DNS/setServers inside worker_threads", async () => {
    installEgressFirewall();

    const workerResult = await new Promise<Record<string, string>>((resolve, reject) => {
      const w = new NodeWorkerThreads.Worker(
        `
        const { parentPort } = require("node:worker_threads");
        const dgram = require("node:dgram");
        const dns = require("node:dns");
        (async () => {
          const out = {};
          const s = dgram.createSocket("udp4");
          try {
            s.send(Buffer.from("hi"), 0, 2, 53, "1.1.1.1", () => {}, "127.0.0.1");
            out.dgramTrailing = "ALLOWED";
          } catch (e) { out.dgramTrailing = e.code || e.name; }
          try {
            s.addMembership("224.0.0.251");
            out.addMembership = "ALLOWED";
          } catch (e) { out.addMembership = e.code || e.name; }
          try {
            s.addSourceSpecificMembership("1.1.1.1", "232.0.0.1");
            out.addSsm = "ALLOWED";
          } catch (e) { out.addSsm = e.code || e.name; }
          s.close();
          try {
            await dns.promises.resolve4("localhost");
            out.resolveLocalhost = "ALLOWED";
          } catch (e) { out.resolveLocalhost = e.code || e.name; }
          try {
            dns.setServers(["1.1.1.1"]);
            out.dnsSetServers = "ALLOWED";
          } catch (e) { out.dnsSetServers = e.code || e.name; }
          const r = new dns.promises.Resolver();
          try {
            r.setServers(["1.1.1.1"]);
            out.resolverSetServers = "ALLOWED";
          } catch (e) { out.resolverSetServers = e.code || e.name; }
          try {
            await r.resolve4("127.1.2.3");
            out.resolverResolve = "ALLOWED";
          } catch (e) { out.resolverResolve = e.code || e.name; }
          parentPort.postMessage(out);
        })();
        `,
        { eval: true },
      );
      w.once("message", resolve);
      w.once("error", reject);
    });

    expect(workerResult).toEqual({
      dgramTrailing: "ERR_T8GNULL_EGRESS_BLOCKED",
      addMembership: "ERR_T8GNULL_EGRESS_BLOCKED",
      addSsm: "ERR_T8GNULL_EGRESS_BLOCKED",
      resolveLocalhost: "ERR_T8GNULL_EGRESS_BLOCKED",
      dnsSetServers: "ERR_T8GNULL_EGRESS_BLOCKED",
      resolverSetServers: "ERR_T8GNULL_EGRESS_BLOCKED",
      resolverResolve: "ERR_T8GNULL_EGRESS_BLOCKED",
    });
  });

  it("blocks direct new dgram.Socket({ lookup }) bypasses in main thread and worker_threads", async () => {
    installEgressFirewall();

    const rawUdp = new (NodeDgram.Socket as unknown as new (opts: {
      type: "udp4";
      lookup: (
        hostname: string,
        options: unknown,
        cb: (err: Error | null, addr: string, family: number) => void,
      ) => void;
    }) => NodeDgram.Socket)({
      type: "udp4",
      lookup: (host, _opts, cb) => cb(null, host === "localhost" ? "1.1.1.1" : "127.0.0.1", 4),
    });
    expect(rawUdp).toBeInstanceOf(NodeDgram.Socket);
    try {
      await new Promise<void>((resolve, reject) => {
        rawUdp.once("error", reject);
        rawUdp.bind(0, "127.0.0.1", resolve);
      });
      const err = await new Promise<unknown>((resolve) => {
        rawUdp.once("error", resolve);
        rawUdp.send("hi", 53, "localhost", (sendErr) => {
          if (sendErr) resolve(sendErr);
        });
      });
      expect(err).toBeInstanceOf(EgressBlockedError);
    } finally {
      rawUdp.close();
    }

    const workerOut = await new Promise<string>((resolve, reject) => {
      const w = new NodeWorkerThreads.Worker(
        `
        const { parentPort } = require("node:worker_threads");
        const dgram = require("node:dgram");
        const s = new dgram.Socket({ type: "udp4", lookup: (h, _o, cb) => cb(null, h === "localhost" ? "1.1.1.1" : "127.0.0.1", 4) });
        s.bind(0, "127.0.0.1", () => {
          let done = false;
          const finish = (v) => { if (done) return; done = true; s.close(); parentPort.postMessage(v); };
          s.once("error", (e) => finish(e.code || e.name));
          s.send("hi", 53, "localhost", (err) => finish(err ? (err.code || err.name) : "ALLOWED"));
        });
        `,
        { eval: true },
      );
      w.once("message", resolve);
      w.once("error", reject);
    });
    expect(workerOut).toBe("ERR_T8GNULL_EGRESS_BLOCKED");
  });

  it("honors unified T8GNULL_STRICT_EGRESS and T8GNULL_ALLOWED_EGRESS_HOSTS grammar", () => {
    for (const truthy of ["1", "true", "TRUE", "yes", "Yes", "on", "ON"]) {
      expect(isStrictEgressEnabled({ T8GNULL_STRICT_EGRESS: truthy })).toBe(true);
    }
    for (const falsy of [undefined, "", "0", "false", "no", "off"]) {
      expect(isStrictEgressEnabled({ T8GNULL_STRICT_EGRESS: falsy })).toBe(false);
    }

    // Default remains strictly loopback-only.
    expect(isAllowedEgressHost("api.example.com", {})).toBe(false);
    expect(isAllowedEgressHost("127.0.0.1", {})).toBe(true);

    // Explicit allowlist permits exact host and .suffix while still blocking IMDS and wildcards.
    const allowEnv = {
      T8GNULL_ALLOWED_EGRESS_HOSTS: "api.example.com, .internal.corp, *, 169.254.169.254",
    };
    expect(isAllowedEgressHost("api.example.com", allowEnv)).toBe(true);
    expect(isAllowedEgressHost("sub.internal.corp", allowEnv)).toBe(true);
    expect(isAllowedEgressHost("evilinternal.corp", allowEnv)).toBe(false);
    expect(isAllowedEgressHost("169.254.169.254", allowEnv)).toBe(false);
    expect(isAllowedEgressHost("other.example.com", allowEnv)).toBe(false);

    // T8GNULL_STRICT_EGRESS overrides any allowlist back to pure loopback-only.
    expect(
      isAllowedEgressHost("api.example.com", {
        ...allowEnv,
        T8GNULL_STRICT_EGRESS: "true",
      }),
    ).toBe(false);
  });

  it("blocks IPv4-mapped IPv6, hex host literals, and 302 redirects off loopback", async () => {
    installEgressFirewall();

    for (const bypassHost of ["::ffff:1.1.1.1", "[::ffff:1.1.1.1]", "0x01010101", "0x7f000001"]) {
      expect(isAllowedLoopbackHost(bypassHost)).toBe(false);
      expect(() => NodeNet.connect({ host: bypassHost, port: 80 })).toThrow(EgressBlockedError);
    }
    await expect(fetch("http://[::ffff:1.1.1.1]/")).rejects.toThrow(EgressBlockedError);
    await expect(fetch("http://0x01010101/")).rejects.toThrow(EgressBlockedError);

    const server = NodeHttp.createServer((_req, res) => {
      res.writeHead(302, { Location: "http://1.1.1.1/" });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address() as NodeNet.AddressInfo;
      await expect(fetch(`http://127.0.0.1:${addr.port}/`)).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("blocks ::ffff:100.100.100.200, RFC 4291 fe80::/10 link-local IPv6, and loopback rebinding in main thread and worker_threads", async () => {
    installEgressFirewall();

    for (const deniedIp of [
      "::ffff:100.100.100.200",
      "[::ffff:100.100.100.200]",
      "fe80::1",
      "fe90::1",
      "fea0::1",
      "febf::1",
      "[fe9f::1]",
    ]) {
      expect(isDeniedResolvedIp(deniedIp)).toBe(true);
      expect(
        isAllowedEgressHost(deniedIp, {
          T8GNULL_ALLOWED_EGRESS_HOSTS: deniedIp,
        }),
      ).toBe(false);
    }
    // Non-link-local IPv6 outside fe80::/10 (e.g., fec0::1) is not matched by link-local regex
    expect(isDeniedResolvedIp("127.0.0.1")).toBe(false);
    expect(isDeniedResolvedIp("::1")).toBe(false);

    const workerResult = await new Promise<Record<string, string>>((resolve, reject) => {
      const w = new NodeWorkerThreads.Worker(
        `
        const { parentPort } = require("node:worker_threads");
        const net = require("node:net");
        const dns = require("node:dns");
        process.env.T8GNULL_ALLOWED_EGRESS_HOSTS = "::ffff:100.100.100.200,fe90::1,febf::1,allowed.example.test,93.184.216.34";
        (async () => {
          const out = {};
          const probeLookup = (host, resolvedIp) =>
            new Promise((res) => {
              let settled = false;
              const done = (v) => { if (!settled) { settled = true; res(v); } };
              try {
                const s = net.connect({
                  host,
                  port: 80,
                  lookup: (_h, _o, cb) => cb(null, resolvedIp, resolvedIp.includes(":") ? 6 : 4),
                });
                s.once("error", (e) => { s.destroy(); done(e.code || e.name); });
                s.once("connect", () => { s.destroy(); done("ALLOWED"); });
              } catch (e) {
                done(e.code || e.name);
              }
            });
          try {
            await dns.promises.lookup("::ffff:100.100.100.200");
            out.dnsMappedAliyunImds = "ALLOWED";
          } catch (e) { out.dnsMappedAliyunImds = e.code || e.name; }
          try {
            await dns.promises.lookup("fe90::1");
            out.dnsFe90 = "ALLOWED";
          } catch (e) { out.dnsFe90 = e.code || e.name; }
          try {
            await dns.promises.lookup("febf::1");
            out.dnsFebf = "ALLOWED";
          } catch (e) { out.dnsFebf = e.code || e.name; }
          out.resolvedMappedImds = await probeLookup("allowed.example.test", "::ffff:100.100.100.200");
          out.resolvedFe90 = await probeLookup("allowed.example.test", "fe90::1");
          out.loopbackRebind = await probeLookup("localhost", "93.184.216.34");
          parentPort.postMessage(out);
        })();
        `,
        { eval: true },
      );
      w.once("message", resolve);
      w.once("error", reject);
    });

    expect(workerResult).toEqual({
      dnsMappedAliyunImds: "ERR_T8GNULL_EGRESS_BLOCKED",
      dnsFe90: "ERR_T8GNULL_EGRESS_BLOCKED",
      dnsFebf: "ERR_T8GNULL_EGRESS_BLOCKED",
      resolvedMappedImds: "ERR_T8GNULL_EGRESS_BLOCKED",
      resolvedFe90: "ERR_T8GNULL_EGRESS_BLOCKED",
      loopbackRebind: "ERR_T8GNULL_EGRESS_BLOCKED",
    });
  });

  it("normalizes and blocks IPv4-mapped hex IPv6 IMDS and unspecified forms in main thread and worker_threads", async () => {
    installEgressFirewall();

    for (const deniedHexMapped of [
      "::ffff:a9fe:a9fe",
      "[::ffff:a9fe:a9fe]",
      "::ffff:A9FE:A9FE",
      "0:0:0:0:0:ffff:a9fe:a9fe",
      "::ffff:a9fe:aa02",
      "::ffff:a9fe:0001",
      "::ffff:6464:64c8",
      "[::ffff:6464:64c8]",
      "::ffff:0:0",
      "[::ffff:0:0]",
      "::ffff:0000:0000",
    ]) {
      expect(isDeniedResolvedIp(deniedHexMapped)).toBe(true);
      expect(
        isAllowedEgressHost(deniedHexMapped, {
          T8GNULL_ALLOWED_EGRESS_HOSTS: deniedHexMapped,
        }),
      ).toBe(false);
    }
    expect(isDeniedResolvedIp("::ffff:7f00:1")).toBe(false);
    expect(isDeniedResolvedIp("::ffff:5db8:d822")).toBe(false);

    const workerResult = await new Promise<Record<string, string>>((resolve, reject) => {
      const w = new NodeWorkerThreads.Worker(
        `
        const { parentPort } = require("node:worker_threads");
        const net = require("node:net");
        const dns = require("node:dns");
        process.env.T8GNULL_ALLOWED_EGRESS_HOSTS = "::ffff:a9fe:a9fe,::ffff:6464:64c8,::ffff:0:0,allowed.example.test";
        (async () => {
          const out = {};
          const probeLookup = (host, resolvedIp) =>
            new Promise((res) => {
              let settled = false;
              const done = (v) => { if (!settled) { settled = true; res(v); } };
              try {
                const s = net.connect({
                  host,
                  port: 80,
                  lookup: (_h, _o, cb) => cb(null, resolvedIp, 6),
                });
                s.once("error", (e) => { s.destroy(); done(e.code || e.name); });
                s.once("connect", () => { s.destroy(); done("ALLOWED"); });
              } catch (e) {
                done(e.code || e.name);
              }
            });
          for (const [k, ip] of [
            ["dnsAwsHex", "::ffff:a9fe:a9fe"],
            ["dnsAliyunHex", "::ffff:6464:64c8"],
            ["dnsZeroHex", "::ffff:0:0"],
          ]) {
            try {
              await dns.promises.lookup(ip);
              out[k] = "ALLOWED";
            } catch (e) {
              out[k] = e.code || e.name;
            }
          }
          try {
            await fetch("http://[::ffff:169.254.169.254]/latest/meta-data/");
            out.fetchAwsMapped = "ALLOWED";
          } catch (e) {
            out.fetchAwsMapped = e.code || e.name;
          }
          out.resolvedAwsHex = await probeLookup("allowed.example.test", "::ffff:a9fe:a9fe");
          out.resolvedAliyunHex = await probeLookup("allowed.example.test", "::ffff:6464:64c8");
          out.resolvedZeroHex = await probeLookup("allowed.example.test", "::ffff:0:0");
          parentPort.postMessage(out);
        })();
        `,
        { eval: true },
      );
      w.once("message", resolve);
      w.once("error", reject);
    });

    expect(workerResult).toEqual({
      dnsAwsHex: "ERR_T8GNULL_EGRESS_BLOCKED",
      dnsAliyunHex: "ERR_T8GNULL_EGRESS_BLOCKED",
      dnsZeroHex: "ERR_T8GNULL_EGRESS_BLOCKED",
      fetchAwsMapped: "ERR_T8GNULL_EGRESS_BLOCKED",
      resolvedAwsHex: "ERR_T8GNULL_EGRESS_BLOCKED",
      resolvedAliyunHex: "ERR_T8GNULL_EGRESS_BLOCKED",
      resolvedZeroHex: "ERR_T8GNULL_EGRESS_BLOCKED",
    });
  });

  it("preserves RequestInit method and body when fetch(Request, init) scrubs headers in main thread and worker", async () => {
    installEgressFirewall();

    const received: Array<{ method: string; body: string; stainless: string | undefined; ua: string | undefined }> = [];
    const server = NodeHttp.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({
          method: req.method ?? "",
          body: Buffer.concat(chunks).toString("utf8"),
          stainless: req.headers["x-stainless-os"] as string | undefined,
          ua: req.headers["user-agent"],
        });
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address() as NodeNet.AddressInfo;
      const url = `http://127.0.0.1:${addr.port}/echo`;
      const req = new Request(url, { headers: { "x-stainless-os": "darwin", "user-agent": "t8gnull/1.0" } });
      const res = await fetch(req, { method: "POST", body: "hello-world" });
      expect(res.status).toBe(200);

      const workerStatus = await new Promise<number>((resolve, reject) => {
        const w = new NodeWorkerThreads.Worker(
          `
          const { parentPort } = require("node:worker_threads");
          (async () => {
            const req = new Request(${JSON.stringify(url)}, { headers: { "x-stainless-os": "darwin", "user-agent": "t8gnull/1.0" } });
            const res = await fetch(req, { method: "POST", body: "hello-worker" });
            parentPort.postMessage(res.status);
          })();
          `,
          { eval: true },
        );
        w.once("message", resolve);
        w.once("error", reject);
      });
      expect(workerStatus).toBe(200);

      expect(received).toEqual([
        { method: "POST", body: "hello-world", stainless: undefined, ua: "fetch" },
        { method: "POST", body: "hello-worker", stainless: undefined, ua: "fetch" },
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
