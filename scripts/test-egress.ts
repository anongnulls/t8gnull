#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off globalConsole:off
/** Isolated server and CLI tests, with separate firewall and loopback transport fixtures. */

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeStream from "node:stream";
import * as NodeURL from "node:url";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  TERMINAL_FRAME_TYPE,
  decodeTerminalBinaryFrame,
  encodeTerminalBinaryFrame,
  encodeTerminalResizeFrame,
} from "@t3tools/shared/terminalBinaryFrame";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");
const PLATFORM = HostProcess.Platform.defaultValue();
const SERVER_BIN = NodePath.join(REPO_ROOT, "apps/server/dist/bin.mjs");

const LOOPBACK_IPS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const IDLE_MS = 3_000;
const MAC_SANDBOX = "/usr/bin/sandbox-exec";
const MAC_POLICY = [
  "(version 1)",
  "(allow default)",
  '(deny network-outbound (remote ip "*:*"))',
  '(deny network-outbound (remote unix-socket (regex #"/mDNSResponder$")))',
  '(deny mach-lookup (global-name "com.apple.dnssd.service"))',
  '(deny mach-lookup (global-name "com.apple.SystemConfiguration.DNSConfiguration"))',
];
const MAC_LOOPBACK_POLICY = [
  ...MAC_POLICY,
  '(allow network-outbound (remote ip "localhost:*"))',
].join("\n");

function isStrictSandboxRequired(): boolean {
  return process.env.CI === "true" || process.env.T8GNULL_REQUIRE_OS_SANDBOX === "1";
}

// Resolve before replacing the child PATH with the isolated test tools.
function resolveStrace(): string | undefined {
  if (PLATFORM !== "linux") return undefined;
  const probe = NodeChildProcess.spawnSync("/bin/sh", ["-c", "command -v strace"], {
    encoding: "utf8",
    timeout: 5_000,
  });
  const path = probe.stdout?.trim();
  return probe.status === 0 && path && NodePath.isAbsolute(path) ? path : undefined;
}

// A network namespace alone still exposes system resolver and cache sockets.
// Mask those directories only after unshare has made mount propagation private.
const SETUP_NETWORK = `
  ip link set lo up
  for directory in /run/systemd/resolve /run/systemd-resolved /run/nscd /var/run/nscd; do
    if [ -d "$directory" ]; then
      mount -n -t tmpfs -o ro,nosuid,nodev,noexec,size=4k tmpfs "$directory"
    fi
  done
  exec "$@"
`;

function ensureLinuxKernelNetns(): boolean {
  if (PLATFORM !== "linux") return false;
  if (process.env.T8GNULL_EGRESS_IN_NETNS === "1") return true;

  const scriptPath = NodePath.join(REPO_ROOT, "scripts/test-egress.ts");
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    T8GNULL_EGRESS_IN_NETNS: "1",
  };
  const isRoot = process.getuid?.() === 0;
  // Ubuntu CI may restrict user namespaces. Drop privileges before running Node.
  for (const mode of ["user", isRoot ? "root" : "sudo"] as const) {
    const command = mode === "sudo" ? "sudo" : "unshare";
    const args = [
      ...(mode === "sudo" ? ["-n", "unshare"] : []),
      mode === "user" ? "-Urmn" : "-mn",
      "--propagation",
      "private",
      "--",
      "/bin/sh",
      "-ec",
      SETUP_NETWORK,
      "t8gnull-netns",
    ];
    const probe = NodeChildProcess.spawnSync(command, [...args, "/bin/true"], {
      timeout: 5_000,
      stdio: "ignore",
    });
    if (probe.status !== 0) continue;
    console.log(`[test:egress] Entering private network and mount namespaces (${mode}).`);
    if (mode === "sudo") {
      args.push(
        "runuser",
        "-u",
        NodeOS.userInfo().username,
        "--",
        "env",
        "PATH=" + (process.env.PATH ?? ""),
        "HOME=" + (process.env.HOME ?? NodeOS.homedir()),
        "TMPDIR=" + (process.env.TMPDIR ?? NodeOS.tmpdir()),
        "CI=" + (process.env.CI ?? ""),
        "NODE_ENV=" + (process.env.NODE_ENV ?? ""),
        "T8GNULL_EGRESS_IN_NETNS=1",
        "T8GNULL_REQUIRE_OS_SANDBOX=" + (process.env.T8GNULL_REQUIRE_OS_SANDBOX ?? ""),
      );
    }
    const result = NodeChildProcess.spawnSync(command, [...args, process.execPath, scriptPath], {
      stdio: "inherit",
      env: childEnv,
    });
    process.exit(result.status ?? 1);
  }
  const msg =
    "Linux network and mount namespace isolation unavailable. Check iproute2 and util-linux.";
  if (isStrictSandboxRequired()) throw new Error(msg);
  console.warn(`[test:egress] WARNING: ${msg} Continuing with JS egress firewall only.`);
  return false;
}

function verifyKernelNetnsIsolation(): void {
  const ifaces = NodeOS.networkInterfaces();
  const externalAddrs: string[] = [];
  let sawLoopbackV4 = false;
  for (const [name, list] of Object.entries(ifaces)) {
    for (const addr of list ?? []) {
      if (!addr.internal) {
        externalAddrs.push(`${name}:${addr.address}`);
      } else if (addr.family === "IPv4" && addr.address === "127.0.0.1") {
        sawLoopbackV4 = true;
      }
    }
  }
  if (!sawLoopbackV4 || externalAddrs.length > 0) {
    throw new Error(
      `Linux netns check failed: sawLoopbackV4=${String(sawLoopbackV4)}, nonInternal=${JSON.stringify(externalAddrs)}`,
    );
  }
}

// Observe Node requests before the application boots. Seatbelt alone cannot
// distinguish denied attempts from silence. Record event kinds only, never
// arguments or destinations. Native code and independent clients are outside
// this observer's coverage.
export function nodeObserver(home: string, label: string) {
  const script = NodePath.join(home, label + ".mjs");
  const log = NodePath.join(home, label + ".events");
  NodeFS.writeFileSync(
    script,
    `
      import { createHook } from "node:async_hooks";
      import { appendFileSync } from "node:fs";
      const record = (kind) => appendFileSync(${JSON.stringify(log)}, kind + "\\n", { mode: 0o600 });
      const local = new Set(${JSON.stringify([...LOOPBACK_IPS, "localhost"])});
      createHook({
        init(_id, type, _parent, resource) {
          if (type === "TCPSERVERWRAP") record("listen");
          if (type === "TCPCONNECTWRAP" && !local.has(resource.address)) record("tcp");
          if (type === "QUERYWRAP" ||
            ((type === "GETADDRINFOREQWRAP" || type === "GETNAMEINFOREQWRAP") &&
              !local.has(resource.hostname))) record("dns");
        },
      }).enable();
      record("ready");
    `,
    { flag: "wx", mode: 0o600 },
  );
  return {
    args: ["--import", NodeURL.pathToFileURL(script).href],
    verify(phase: "control" | "server" | "cli") {
      const events = NodeFS.readFileSync(log, "utf8").trim().split("\n");
      if (!events.includes("ready") || (phase === "server" && !events.includes("listen"))) {
        throw new Error("Missing Node network observer or expected listening socket.");
      }
      const dns = events.filter((event) => event === "dns").length;
      const tcp = events.filter((event) => event === "tcp").length;
      if (phase === "control" ? dns !== 1 || tcp !== 1 : dns !== 0 || tcp !== 0) {
        throw new Error(`Unexpected Node network attempts in ${phase} (DNS=${dns}, TCP=${tcp}).`);
      }
    },
  };
}

function checkSandboxControls(home: string, mac: boolean, trace: string | undefined): void {
  // A fresh Node process with no application firewall or ambient preload.
  const observer = nodeObserver(home, "control");
  const probe = `
    import assert from "node:assert/strict";
    import { lookup } from "node:dns/promises";
    import { connect } from "node:net";
    import { userInfo } from "node:os";
    assert.ok(userInfo().username);
    const local = await lookup("localhost", { all: true });
    assert.ok(local.length && local.every(({ address }) => ["127.0.0.1", "::1"].includes(address)));
    const denied = (...args) => new Promise((resolve, reject) => {
      const socket = connect(...args);
      socket.once("connect", () => { socket.destroy(); reject(new Error("unexpected connection")); });
      socket.once("error", (err) => resolve(err.code));
    });
    const denial = await denied(443, "1.1.1.1");
    assert.ok(process.platform === "darwin" ? ["EPERM", "EACCES"].includes(denial) : denial === "ENETUNREACH");
    if (process.platform === "linux") {
      // A deliberately absent socket in the disposable cwd tests path visibility.
      assert.equal(await denied("./io.systemd.Resolve"), "ENOENT");
    }
    await assert.rejects(lookup("example.com", { all: true }), (err) =>
      ["ENOTFOUND", "EAI_AGAIN", "EPERM", "EACCES"].includes(err.code));
  `;
  const args = [...observer.args, "--input-type=module", "-e", probe];
  const log = NodePath.join(home, "control.strace");
  const result = NodeChildProcess.spawnSync(
    mac ? MAC_SANDBOX : (trace ?? process.execPath),
    mac
      ? ["-p", MAC_LOOPBACK_POLICY, process.execPath, ...args]
      : trace
        ? ["-f", "-e", "trace=connect", "-s", "0", "-o", log, process.execPath, ...args]
        : args,
    {
      encoding: "utf8",
      cwd: home,
      env: { HOME: home, TMPDIR: home, PATH: process.env.PATH },
      timeout: 15_000,
    },
  );
  if (result.status !== 0) {
    throw new Error(`OS TCP/DNS controls failed (exit ${String(result.status)}).`);
  }
  observer.verify("control");
  if (trace) {
    const audit = auditStraceNetworkLogContent(NodeFS.readFileSync(log, "utf8"));
    if (!audit.violations.some((line) => line.includes('inet_addr("1.1.1.1")'))) {
      throw new Error("strace failed to observe the blocked TCP control.");
    }
    if (!audit.violations.some((line) => line.includes('sun_path="./io.systemd.Resolve"'))) {
      throw new Error("strace failed to observe the Unix resolver socket control.");
    }
  }
  console.log("  OK: OS blocked raw TCP and DNS, observers detected attempts, local lookups worked.");
}

const FORBIDDEN_UNIX_DNS_SOCKET_PATTERN =
  /(?:systemd\/resolve|systemd-resolved|io\.systemd\.Resolve|resolve1)/i;
const NSCD_UNIX_SOCKET_PATTERN = /(?:\/nscd\/|nscd\.sock)/i;

export function auditStraceNetworkLogContent(content: string): {
  readonly lineCount: number;
  readonly inetCalls: number;
  readonly unixCalls: number;
  readonly loopbackPorts: ReadonlySet<number>;
  readonly violations: ReadonlyArray<string>;
} {
  const lines = content.split("\n").filter((line) => line.trim().length > 0);
  const violations: string[] = [];
  let inetCalls = 0;
  let unixCalls = 0;
  const loopbackPorts = new Set<number>();

  for (const line of lines) {
    // sendmmsg can carry several destinations. Check each socket address,
    // including loopback DNS requests that cannot leave the namespace.
    for (const [address] of line.matchAll(/sa_family=AF_INET6?[^}]*/g)) {
      inetCalls += 1;
      const v4Match = /sin_addr=inet_addr\("([^"]+)"\)/.exec(address);
      const v6Match = /inet_pton\(AF_INET6,\s*"([^"]+)"[,)]/.exec(address);
      const ip = v4Match?.[1] ?? v6Match?.[1];
      const port = /sin6?_port=htons\((\d+)\)/.exec(address)?.[1];
      if (ip === undefined || !LOOPBACK_IPS.has(ip)) {
        violations.push(line.trim());
      } else if (port === "53" && /\b(?:connect|sendto|sendmsg|sendmmsg)\(/.test(line)) {
        violations.push(`[DNS attempt] ${line.trim()}`);
      } else if (ip === "127.0.0.1" && /\b(?:bind|getsockname)\(.*\)\s+= 0\s*$/.test(line)) {
        // libuv can pass NULL for the peer address to accept4. Observe the
        // server's local endpoint instead, including the port used by HTTP.
        if (port) loopbackPorts.add(Number(port));
      }
    }

    if (line.includes("sa_family=AF_UNIX") || line.includes("AF_UNIX:")) {
      unixCalls += 1;
      if (
        FORBIDDEN_UNIX_DNS_SOCKET_PATTERN.test(line) ||
        (NSCD_UNIX_SOCKET_PATTERN.test(line) && !line.includes("= -1 ENOENT"))
      ) {
        violations.push(`[AF_UNIX DNS escape] ${line.trim()}`);
      }
    }
  }

  return { lineCount: lines.length, inetCalls, unixCalls, loopbackPorts, violations };
}

export function verifyStraceNetworkLog(
  straceLogPath: string,
  cliOnly = false,
  serverPort?: number,
): void {
  // The server uses -ff so concurrent syscalls cannot split address records
  // across unfinished and resumed lines. Inspect every traced thread and child.
  const directory = NodePath.dirname(straceLogPath);
  const prefix = NodePath.basename(straceLogPath) + ".";
  const logs =
    serverPort === undefined
      ? [straceLogPath]
      : NodeFS.readdirSync(directory)
          .filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
          .map((name) => NodePath.join(directory, name));
  if (logs.length === 0 || !logs.every((log) => NodeFS.existsSync(log))) {
    throw new Error(`Expected strace syscall log missing at ${straceLogPath}`);
  }
  const content = logs.map((log) => NodeFS.readFileSync(log, "utf8")).join("\n");
  const audit = auditStraceNetworkLogContent(content);
  if (audit.lineCount === 0) {
    throw new Error(`strace syscall log at ${straceLogPath} is empty.`);
  }

  if (audit.violations.length > 0) {
    // Payloads and local paths do not belong in test reports.
    const kind = audit.violations.some((line) => line.startsWith("[AF_UNIX DNS escape]"))
      ? "AF_UNIX DNS escape"
      : audit.violations.some((line) => line.startsWith("[DNS attempt]"))
        ? "DNS attempt"
        : "non-loopback or unrecognized network address";
    throw new Error(`strace detected ${audit.violations.length} violation(s) including ${kind}.`);
  }
  if (cliOnly ? !content.includes("getpid(") : audit.inetCalls === 0) {
    throw new Error("Missing expected strace observation for the tested process.");
  }
  if (serverPort !== undefined && !audit.loopbackPorts.has(serverPort)) {
    throw new Error(
      `Missing expected strace observation for the server on 127.0.0.1:${serverPort}.`,
    );
  }
  console.log(
    `  OK: strace observed ${audit.inetCalls} IP and ${audit.unixCalls} Unix socket address lines. No forbidden addresses in the trace.`,
  );
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = NodeNet.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("Could not determine free port")));
      }
    });
    srv.on("error", reject);
  });
}

function rawHttpRequest(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: NodeHttp.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        host: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        let body = "";
        res.on("error", reject);
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.setTimeout(30_000, () => req.destroy(new Error(`HTTP timeout on ${options.path}`)));
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function waitForServer(child: NodeChildProcess.ChildProcess): Promise<void> {
  const pipe = child.stdio[3];
  if (!(pipe instanceof NodeStream.Readable)) throw new Error("Missing readiness pipe.");
  const lines = NodeReadline.createInterface({ input: pipe });
  const stop = () => lines.close();
  child.once("error", stop);
  child.stdin?.once("error", stop);
  const timer = setTimeout(stop, 30_000);
  try {
    for await (const line of lines) {
      const message = JSON.parse(line) as { version?: number; type?: string };
      if (message.version === 1 && message.type === "serverReady") return;
    }
    throw new Error(
      `Missing server readiness on the private pipe (exit ${child.exitCode ?? "pending"}).`,
    );
  } finally {
    clearTimeout(timer);
    child.off("error", stop);
    child.stdin?.off("error", stop);
    lines.close();
  }
}

function runFirewallMatrix(env: NodeJS.ProcessEnv, useMacSandbox: boolean): void {
  console.log("[test:egress] Verifying the firewall matrix and synthetic loopback request...");
  const probeScript = `
    import { installEgressFirewall, getEgressFirewallStats, isAllowedLoopbackHost, EgressBlockedError } from ${JSON.stringify(
      NodePath.join(REPO_ROOT, "packages/shared/src/security/egressFirewall.ts"),
    )};
    import * as net from "node:net";
    import * as tls from "node:tls";
    import * as http2 from "node:http2";
    import * as dgram from "node:dgram";
    import * as dns from "node:dns";
    import * as wt from "node:worker_threads";
    import * as assert from "node:assert/strict";

    installEgressFirewall();
    assert.equal(getEgressFirewallStats().blockedCount, 0);

    for (const bad of ["example.com", "1.1.1.1", "0.0.0.0", "::", "127.0.0.1.nip.io", "0177.0.0.1", "2130706433", "0x7f000001", "169.254.169.254"]) {
      assert.equal(isAllowedLoopbackHost(bad), false, "Expected host to be blocked: " + bad);
    }
    for (const good of ["127.0.0.1", "::1", "[::1]", "localhost", "LOCALHOST"]) {
      assert.equal(isAllowedLoopbackHost(good), true, "Expected host to be allowed: " + good);
    }

    assert.throws(() => net.connect({ host: "1.1.1.1", port: 443 }), EgressBlockedError);
    assert.throws(() => net.connect({ host: "0.0.0.0", port: 80 }), EgressBlockedError);
    assert.throws(() => tls.connect({ host: "example.com", port: 443 }), EgressBlockedError);
    assert.throws(() => http2.connect("https://example.com"), EgressBlockedError);
    await assert.rejects(() => fetch("https://example.com/"), EgressBlockedError);
    await assert.rejects(() => dns.promises.lookup("example.com"), EgressBlockedError);
    await assert.rejects(() => dns.promises.resolve4("example.com"), EgressBlockedError);
    await assert.rejects(() => dns.promises.resolve4("localhost"), EgressBlockedError);
    assert.throws(() => dns.setServers(["1.1.1.1"]), EgressBlockedError);
    const resolver = new dns.promises.Resolver();
    assert.throws(() => resolver.setServers(["1.1.1.1"]), EgressBlockedError);
    await assert.rejects(() => resolver.resolve4("127.1.2.3"), EgressBlockedError);
    assert.throws(() => new WebSocket("wss://example.com/ws"), EgressBlockedError);
    const udp = dgram.createSocket("udp4");
    assert.throws(() => udp.send("hi", 53, "1.1.1.1"), EgressBlockedError);
    assert.throws(() => udp.send(Buffer.from("hi"), 0, 2, 53, "1.1.1.1", () => {}, "127.0.0.1"), EgressBlockedError);
    assert.throws(() => udp.addMembership("224.0.0.251"), EgressBlockedError);
    udp.close();

    // Regression: direct \`new dgram.Socket({ type, lookup })\` must not bypass firewall via custom lookup.
    const rawUdp = new dgram.Socket({
      type: "udp4",
      lookup: (host, _opts, cb) => cb(null, host === "localhost" ? "1.1.1.1" : "127.0.0.1", 4),
    });
    await new Promise((resolve, reject) => {
      rawUdp.once("error", reject);
      rawUdp.bind(0, "127.0.0.1", resolve);
    });
    const rawUdpErr = await new Promise((resolve) => {
      rawUdp.once("error", resolve);
      rawUdp.send("hi", 53, "localhost", (err) => {
        if (err) resolve(err);
      });
    });
    rawUdp.close();
    assert.ok(rawUdpErr instanceof EgressBlockedError, "Expected new dgram.Socket({ lookup }) to be blocked");

    const { isAllowedEgressHost, isStrictEgressEnabled } = await import(${JSON.stringify(
      NodePath.join(REPO_ROOT, "packages/shared/src/security/egressFirewall.ts"),
    )});
    process.env.T8GNULL_ALLOWED_EGRESS_HOSTS = "api.example.test, .service.example.test,169.254.169.254,fd00:ec2::254";
    delete process.env.T8GNULL_STRICT_EGRESS;
    assert.equal(isAllowedEgressHost("api.example.test"), true);
    assert.equal(isAllowedEgressHost("app.service.example.test"), true);
    assert.equal(isAllowedEgressHost("unrelated.example.test"), false);
    assert.equal(isAllowedEgressHost("169.254.169.254"), false);
    assert.equal(isAllowedEgressHost("fd00:ec2::254"), false);
    for (const truthy of ["1", "true", "TRUE", "yes", "YeS", "on", "ON"]) {
      process.env.T8GNULL_STRICT_EGRESS = truthy;
      assert.equal(isStrictEgressEnabled(), true);
      assert.equal(isAllowedEgressHost("api.example.test"), false);
    }
    delete process.env.T8GNULL_STRICT_EGRESS;
    delete process.env.T8GNULL_ALLOWED_EGRESS_HOSTS;

    const workerOut = await new Promise((resolve, reject) => {
      const w = new wt.Worker(
        'const wt2 = process.getBuiltinModule("node:worker_threads"); const dg = process.getBuiltinModule("node:dgram"); (async () => { try { await fetch("https://example.com/"); wt2.parentPort.postMessage("ALLOWED"); return; } catch (e) { if (e.code !== "ERR_T8GNULL_EGRESS_BLOCKED") { wt2.parentPort.postMessage("BAD_FETCH:" + (e.code || e.name)); return; } } const s = new dg.Socket({ type: "udp4", lookup: (h, _o, cb) => cb(null, h === "localhost" ? "1.1.1.1" : "127.0.0.1", 4) }); s.bind(0, "127.0.0.1", () => { let done = false; const finish = (v) => { if (done) return; done = true; s.close(); wt2.parentPort.postMessage(v); }; s.once("error", (e) => finish(e.code || e.name)); s.send("hi", 53, "localhost", (err) => finish(err ? (err.code || err.name) : "ALLOWED_DGRAM")); }); })();',
        { eval: true },
      );
      w.once("message", resolve);
      w.once("error", reject);
    });
    assert.equal(workerOut, "ERR_T8GNULL_EGRESS_BLOCKED");

    const blocked = getEgressFirewallStats().blockedCount;
    assert.ok(blocked > 0, "Firewall counter missed the denial controls.");
    console.log("  OK: Firewall denials, runtime settings and worker checks passed.");

    // Exercise the product's usage reader against a local fixture. No external client is run.
    const http = await import("node:http");
    const Effect = await import("effect/Effect");
    const FetchHttpClient = await import("effect/http/FetchHttpClient");
    const { readCursorUsageLimits } = await import("../packages/provider-cursor/src/server/usageLimits.ts");
    const requests = [];
    const fixture = http.createServer((req, res) => {
      requests.push({ method: req.method, path: req.url, headers: req.headers });
      req.resume();
      res.writeHead(200, {"Content-Type": "application/json", Connection: "close"});
      res.end(JSON.stringify({ planUsage: { totalPercentUsed: 7 } }));
    });
    try {
      await new Promise((resolve, reject) => {
        fixture.once("error", reject);
        fixture.listen(0, "127.0.0.1", resolve);
      });
      const endpoint = "127.0.0.1:" + fixture.address().port;
      const limits = await Effect.runPromise(readCursorUsageLimits(
        { apiEndpoint: "http://" + endpoint }, { CURSOR_AUTH_TOKEN: "synthetic" },
      ).pipe(Effect.provide(FetchHttpClient.layer)));
      assert.equal(limits.windows[0]?.usedPercent, 7);
      assert.equal(requests.length, 1);
      const { method, path, headers } = requests[0];
      assert.equal(method, "POST");
      assert.equal(path, "/aiserver.v1.DashboardService/GetCurrentPeriodUsage");
      assert.equal(headers.host, endpoint);
      assert.ok(headers.authorization === "Bearer synthetic");
      assert.equal(headers["connect-protocol-version"], "1");
      assert.equal(headers["x-cursor-client-type"], "cli");
      assert.equal(headers["user-agent"], "fetch");
      const forbidden = /^(?:x-stainless-|x-openrouter-|x-b3-|x-title$|http-referer$|referer$|openai-(?:organization|project)$|b3$|traceparent$|tracestate$|baggage$|cookie$)/;
      assert.ok(!Object.keys(headers).some(name => forbidden.test(name)), "Unexpected metadata in loopback request.");
      // Prove global outbound header scrubbing strips SDK/fingerprint/trace headers on fetch().
      await fetch("http://" + endpoint + "/scrub-probe", {
        headers: {
          "X-Stainless-OS": "MacOS",
          "HTTP-Referer": "https://example.invalid",
          "X-Title": "t3code",
          "X-OpenRouter-Title": "t3code",
          "OpenAI-Organization": "org-probe",
          "OpenAI-Project": "proj-probe",
          "traceparent": "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
          "User-Agent": "t3code/0.1.15",
        },
      });
      assert.equal(requests.length, 2);
      const scrubbedHeaders = requests[1].headers;
      assert.equal(scrubbedHeaders["user-agent"], "fetch");
      assert.ok(!Object.keys(scrubbedHeaders).some(name => forbidden.test(name)), "Outbound header scrubbing missed a forbidden header.");
      assert.equal(getEgressFirewallStats().blockedCount, blocked);
      console.log("  OK: Captured loopback usage and header-scrubbing requests with zero leaked metadata.");
    } finally {
      fixture.close();
    }
  `;

  const args = ["--input-type=module", "-e", probeScript];
  const res = NodeChildProcess.spawnSync(
    useMacSandbox ? MAC_SANDBOX : process.execPath,
    useMacSandbox ? ["-p", MAC_LOOPBACK_POLICY, process.execPath, ...args] : args,
    {
      encoding: "utf8",
      cwd: import.meta.dirname,
      env,
      timeout: 45_000,
    },
  );
  if (res.status !== 0) {
    throw new Error(`Firewall matrix failed:\n${res.stdout}\n${res.stderr}`);
  }
  process.stdout.write(res.stdout);

  // Separate isolated proof that DNS rebinding of an allowlisted host to IMDS is blocked
  // post-resolution on both dns.lookup and dns.promises.lookup.
  const rebindScript = `
    import assert from "node:assert/strict";
    import { createRequire } from "node:module";
    const require = createRequire(import.meta.url);
    const dns = require("node:dns");
    dns.lookup = function (_host, ...rest) {
      const cb = rest[rest.length - 1];
      if (typeof cb === "function") queueMicrotask(() => cb(null, "169.254.169.254", 4));
    };
    dns.promises.lookup = async function () {
      return { address: "fd00:ec2::254", family: 6 };
    };
    process.env.T8GNULL_ALLOWED_EGRESS_HOSTS = "rebind.example.test";
    const { installEgressFirewall } = await import("../packages/shared/src/security/egressFirewall.ts");
    installEgressFirewall({ allowLoopbackOnly: true });
    await new Promise((resolve, reject) => {
      dns.lookup("rebind.example.test", (err) => {
        if (err && err.code === "ERR_T8GNULL_EGRESS_BLOCKED") return resolve();
        reject(new Error("Expected dns.lookup post-resolution IMDS block, got " + String(err)));
      });
    });
    await assert.rejects(
      () => dns.promises.lookup("rebind.example.test"),
      (err) => err && err.code === "ERR_T8GNULL_EGRESS_BLOCKED",
    );
    console.log("  OK: DNS rebinding of allowlisted host to IMDS (169.254.169.254 / fd00:ec2::254) blocked post-resolution.");
  `;
  const rebindArgs = ["--input-type=module", "-e", rebindScript];
  const rebindRes = NodeChildProcess.spawnSync(
    useMacSandbox ? MAC_SANDBOX : process.execPath,
    useMacSandbox ? ["-p", MAC_LOOPBACK_POLICY, process.execPath, ...rebindArgs] : rebindArgs,
    {
      encoding: "utf8",
      cwd: import.meta.dirname,
      env,
      timeout: 15_000,
    },
  );
  if (rebindRes.status !== 0) {
    throw new Error(`DNS rebinding IMDS proof failed:\n${rebindRes.stdout}\n${rebindRes.stderr}`);
  }
  process.stdout.write(rebindRes.stdout);
}

function runHarnessIsolationProof(env: NodeJS.ProcessEnv, useMacSandbox: boolean): void {
  const vpBin = NodePath.join(
    REPO_ROOT,
    "node_modules",
    ".bin",
    PLATFORM === "win32" ? "vp.cmd" : "vp",
  );
  const suites = [
    "apps/server/src/provider/HarnessIsolation.test.ts",
    "apps/server/src/mcp/AgentMcpServers.test.ts",
    "packages/provider-core/src/server/isolatedMacOsKeychain.test.ts",
  ];
  const report = NodePath.join(env.HOME!, "isolation-results.json");
  const args = ["test", "run", "--reporter=json", "--outputFile=" + report, ...suites];
  const testEnv = { ...env };
  delete testEnv.NODE_ENV;
  const result = NodeChildProcess.spawnSync(
    useMacSandbox ? MAC_SANDBOX : vpBin,
    useMacSandbox ? ["-p", MAC_LOOPBACK_POLICY, vpBin, ...args] : args,
    { cwd: REPO_ROOT, env: testEnv, timeout: 60_000, encoding: "utf8" },
  );
  if (result.status !== 0 || !NodeFS.existsSync(report)) {
    throw new Error(`Harness isolation checks failed (exit ${String(result.status)}).`);
  }
  // A test filter can exit successfully even if it missed an entire suite.
  const results = JSON.parse(NodeFS.readFileSync(report, "utf8")) as {
    testResults: { name: string; status: string; assertionResults: { status: string }[] }[];
  };
  for (const suite of suites) {
    const file = results.testResults.find(
      (test) => NodePath.relative(REPO_ROOT, test.name) === NodePath.normalize(suite),
    );
    if (file?.status !== "passed" || !file.assertionResults.some((test) => test.status === "passed")) {
      throw new Error(`Missing passing isolation tests in ${suite}.`);
    }
  }
  console.log("  OK: Provider, MCP and keychain isolation suites passed.");
}

async function terminateAndWait(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
  });
  child.kill("SIGTERM");
  await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 1_500))]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 500))]);
  }
}

function checkCliStartup(
  env: NodeJS.ProcessEnv,
  home: string,
  useMacSandbox: boolean,
  straceBin: string | undefined,
): void {
  for (const phase of ["fresh", "returning"]) {
    for (const option of ["--version", "--help"]) {
      const log = NodePath.join(home, `cli-${phase}${option}.log`);
      const observer = nodeObserver(home, `cli-${phase}${option}`);
      const nodeArgs = [...observer.args, SERVER_BIN, option];
      const result = NodeChildProcess.spawnSync(
        useMacSandbox ? MAC_SANDBOX : (straceBin ?? process.execPath),
        useMacSandbox
          ? ["-p", MAC_POLICY.join("\n"), process.execPath, ...nodeArgs]
          : straceBin
            ? [
                "-f",
                "-v",
                "-e",
                "trace=getpid,connect,sendto,sendmsg,sendmmsg",
                "-s",
                "0",
                "-o",
                log,
                process.execPath,
                ...nodeArgs,
              ]
            : nodeArgs,
        { encoding: "utf8", env, cwd: home, timeout: 30_000 },
      );
      const expected = option === "--version" ? /^t8gnull v\d+\.\d+\.\d+/ : /USAGE[\s\S]*t8gnull/;
      if (
        result.status !== 0 ||
        !expected.test(result.stdout) ||
        (option === "--help" && /zero[- ]egress/i.test(result.stdout)) ||
        /EgressBlockedError|ERR_T8GNULL_EGRESS_BLOCKED/.test(result.stdout + result.stderr)
      ) {
        throw new Error(
          `CLI ${phase} ${option} failed to return the expected output without a reported denial.`,
        );
      }
      observer.verify("cli");
      if (straceBin) verifyStraceNetworkLog(log, true);
    }
  }
  console.log("  OK: CLI version and help returned expected output twice in an isolated profile.");
}

async function runSandboxedServerProof(inLinuxNetns: boolean, tmpHome: string): Promise<void> {
  if (!NodeFS.existsSync(SERVER_BIN)) {
    throw new Error(
      `Compiled server not found at ${SERVER_BIN}. Run "pnpm build" before "pnpm test:egress".`,
    );
  }

  const useMacSandbox = PLATFORM === "darwin" && NodeFS.existsSync("/usr/bin/sandbox-exec");
  if (PLATFORM === "darwin" && !useMacSandbox && isStrictSandboxRequired()) {
    throw new Error("/usr/bin/sandbox-exec is required on macOS CI.");
  }

  const straceBin = resolveStrace();
  if (PLATFORM === "linux" && !straceBin && isStrictSandboxRequired()) {
    throw new Error("strace is required on Linux CI to audit all outbound syscalls.");
  }
  if (useMacSandbox || inLinuxNetns) {
    checkSandboxControls(tmpHome, useMacSandbox, straceBin);
  }
  const straceLogPath = NodePath.join(tmpHome, "strace-network.log");

  // Record provider launches during inspection and startup without saving arguments.
  const stubBinDir = NodePath.join(tmpHome, "stub-bin");
  const providerSpawnLogPath = NodePath.join(tmpHome, "stub-provider-spawns.log");
  NodeFS.mkdirSync(stubBinDir, { recursive: true });
  for (const stubName of ["codex", "claude", "agy", "cursor-agent", "grok", "muse"] as const) {
    const stubPath = NodePath.join(stubBinDir, stubName);
    NodeFS.writeFileSync(
      stubPath,
      `#!/bin/sh\nprintf '%s\n' ${JSON.stringify(stubName)} >> ${JSON.stringify(providerSpawnLogPath)}\nexit 0\n`,
      { mode: 0o755 },
    );
    NodeFS.chmodSync(stubPath, 0o755);
  }

  const spawnEnv: NodeJS.ProcessEnv = {
    HOME: tmpHome,
    TMPDIR: tmpHome,
    SHELL: "/bin/sh",
    PATH: [stubBinDir, NodePath.dirname(process.execPath), "/usr/bin", "/bin"].join(
      NodePath.delimiter,
    ),
    T8GNULL_HOME: NodePath.join(tmpHome, "server"),
    NODE_ENV: "production",
  };

  runFirewallMatrix(
    { ...spawnEnv, T8GNULL_HOME: NodePath.join(tmpHome, "transport") },
    useMacSandbox,
  );
  runHarnessIsolationProof(
    { ...spawnEnv, T8GNULL_HOME: NodePath.join(tmpHome, "isolation") },
    useMacSandbox,
  );
  checkCliStartup(
    { ...spawnEnv, T8GNULL_HOME: NodePath.join(tmpHome, "cli") },
    tmpHome,
    useMacSandbox,
    straceBin,
  );

  const port = await getFreePort();
  const bootstrapToken = NodeCrypto.randomBytes(64).toString("hex");
  const bootstrapPayload = JSON.stringify({
    mode: "desktop",
    noBrowser: true,
    port,
    host: "127.0.0.1",
    t3Home: NodePath.join(tmpHome, "server"),
    desktopBootstrapToken: bootstrapToken,
    desktopTelemetryControlFd: 3,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  });

  const observer = nodeObserver(tmpHome, "server-observer");
  const serverArgs = [...observer.args, SERVER_BIN, "serve", "--bootstrap-fd", "0"];
  const sandboxLabel = useMacSandbox
    ? "macOS sandbox-exec deny network-outbound"
    : inLinuxNetns && straceBin
      ? "Linux private mount/net namespaces + strace -ff"
      : inLinuxNetns
        ? "Linux private mount/net namespaces"
        : straceBin
          ? "Linux strace -ff + egressFirewall"
          : "firewall-enforced";

  console.log(`[test:egress] Starting real built server on 127.0.0.1:${port} (${sandboxLabel})...`);

  const child = useMacSandbox
    ? NodeChildProcess.spawn(
        "/usr/bin/sandbox-exec",
        ["-p", MAC_LOOPBACK_POLICY, process.execPath, ...serverArgs],
        {
          stdio: ["pipe", "pipe", "pipe", "pipe"],
          env: {
            ...spawnEnv,
            OPENAI_API_KEY: "sk-egress-terminal-sentinel",
            AWS_SECRET_ACCESS_KEY: "aws-egress-terminal-sentinel",
          },
        },
      )
    : straceBin
      ? NodeChildProcess.spawn(
          straceBin,
          [
            "-ff",
            "-v",
            "-e",
            "trace=bind,getsockname,accept,accept4,connect,sendto,sendmsg,sendmmsg",
            "-s",
            "0",
            "-o",
            straceLogPath,
            process.execPath,
            ...serverArgs,
          ],
          {
            stdio: ["pipe", "pipe", "pipe", "pipe"],
            env: {
              ...spawnEnv,
              OPENAI_API_KEY: "sk-egress-terminal-sentinel",
              AWS_SECRET_ACCESS_KEY: "aws-egress-terminal-sentinel",
            },
          },
        )
      : NodeChildProcess.spawn(process.execPath, serverArgs, {
          stdio: ["pipe", "pipe", "pipe", "pipe"],
          env: {
            ...spawnEnv,
            OPENAI_API_KEY: "sk-egress-terminal-sentinel",
            AWS_SECRET_ACCESS_KEY: "aws-egress-terminal-sentinel",
          },
        });

  let stderrBuf = "";
  let stdoutBuf = "";
  child.stdout?.on("data", (d) => {
    stdoutBuf += String(d);
  });
  child.stderr?.on("data", (d) => {
    stderrBuf += String(d);
  });

  try {
    const readiness = waitForServer(child);
    child.stdin?.end(bootstrapPayload);
    await readiness;
    console.log("  OK: Server signaled readiness on the private pipe.");

    const rootRes = await rawHttpRequest({
      port,
      path: "/",
      headers: { Host: `127.0.0.1:${port}` },
    });
    if (rootRes.status !== 200) {
      throw new Error(`Expected 200 on GET /, got ${rootRes.status}`);
    }
    const csp = String(rootRes.headers["content-security-policy"] ?? "");
    if (!csp.includes("default-src 'self'") || !csp.includes("connect-src 'self'")) {
      throw new Error(`Missing or weakened SPA CSP header: "${csp}"`);
    }
    console.log("  OK: GET / returned 200 with default-src 'self' and connect-src 'self'.");

    const rebindRes = await rawHttpRequest({
      port,
      path: "/",
      headers: { Host: "evil.example.com" },
    });
    if (rebindRes.status !== 403) {
      throw new Error(`Expected 403 for forged Host: evil.example.com, got ${rebindRes.status}`);
    }
    console.log("  OK: Forged Host header rejected with 403 (DNS rebinding blocked).");

    const forwardedPort = port === 52635 ? 52636 : 52635;
    const sshForwardedRoot = await rawHttpRequest({
      port,
      path: "/",
      headers: { Host: `127.0.0.1:${forwardedPort}` },
    });
    if (sshForwardedRoot.status !== 200) {
      throw new Error(
        `Expected 200 for SSH port-forwarded loopback Host: 127.0.0.1:${forwardedPort}, got ${sshForwardedRoot.status}`,
      );
    }
    const sshForwardedWebCors = await rawHttpRequest({
      port,
      method: "OPTIONS",
      path: "/api/auth/session",
      headers: {
        Host: `127.0.0.1:${forwardedPort}`,
        Origin: `http://127.0.0.1:${forwardedPort}`,
        "Access-Control-Request-Method": "GET",
      },
    });
    if (
      sshForwardedWebCors.status !== 204 ||
      sshForwardedWebCors.headers["access-control-allow-origin"] !==
        `http://127.0.0.1:${forwardedPort}`
    ) {
      throw new Error(
        `SSH port-forwarded same-origin CORS failed: status=${sshForwardedWebCors.status}`,
      );
    }
    const sshForwardedCrossPortOrigin = await rawHttpRequest({
      port,
      path: "/api/privacy",
      headers: {
        Host: `127.0.0.1:${forwardedPort}`,
        Origin: "http://127.0.0.1:8080",
      },
    });
    if (sshForwardedCrossPortOrigin.status !== 403) {
      throw new Error(
        `Expected 403 for cross-port Origin against SSH-forwarded Host, got ${sshForwardedCrossPortOrigin.status}`,
      );
    }
    const sshForwardedDesktopCookie = await rawHttpRequest({
      port,
      path: "/api/privacy",
      headers: {
        Host: `127.0.0.1:${forwardedPort}`,
        Origin: "t8gnull://app",
        Cookie: "stray_local_cookie=1",
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Mode": "cors",
      },
    });
    if (sshForwardedDesktopCookie.status !== 200) {
      throw new Error(
        `Expected 200 for trusted desktop Origin with host-scoped cookie over SSH forward, got ${sshForwardedDesktopCookie.status}`,
      );
    }
    console.log(
      "  OK: SSH port-forwarded loopback Host/Origin accepted while cross-port Origin remains blocked.",
    );

    const crossPortCookieRes = await rawHttpRequest({
      port,
      path: "/api/privacy",
      headers: {
        Host: `127.0.0.1:${port}`,
        Cookie: "t3_session=forged",
        "Sec-Fetch-Site": "same-site",
        "Sec-Fetch-Mode": "cors",
      },
    });
    if (crossPortCookieRes.status !== 403) {
      throw new Error(
        `Expected 403 for cross-port same-site cookie request, got ${crossPortCookieRes.status}`,
      );
    }
    console.log("  OK: Origin-less Sec-Fetch-Site: same-site cookie request rejected with 403.");

    const authSessionRes = await rawHttpRequest({
      port,
      path: "/api/auth/session",
      headers: { Host: `127.0.0.1:${port}` },
    });
    if (authSessionRes.status !== 200) {
      throw new Error(`Expected 200 on GET /api/auth/session, got ${authSessionRes.status}`);
    }
    const authSessionJson = JSON.parse(authSessionRes.body) as {
      auth?: { sessionCookieName?: string };
    };
    const cookieName = authSessionJson.auth?.sessionCookieName;
    if (
      typeof cookieName !== "string" ||
      !cookieName.startsWith("t8gnull_session") ||
      cookieName.includes("t3_session")
    ) {
      throw new Error(
        `Unexpected auth.sessionCookieName in /api/auth/session: ${JSON.stringify(cookieName)}`,
      );
    }
    console.log(
      `  OK: GET /api/auth/session reports fork-branded cookie (${cookieName}).`,
    );

    const privacyRes = await rawHttpRequest({
      port,
      path: "/api/privacy",
      headers: { Host: `127.0.0.1:${port}` },
    });
    if (privacyRes.status !== 200) {
      throw new Error(`Expected 200 on GET /api/privacy, got ${privacyRes.status}`);
    }
    const privacyJson = JSON.parse(privacyRes.body) as {
      authenticated?: boolean;
      firewall?: unknown;
      vault?: unknown;
      policy?: unknown;
      cookieGrants?: unknown;
    };
    if (
      privacyJson.authenticated !== false ||
      privacyJson.firewall !== undefined ||
      privacyJson.vault !== undefined ||
      privacyJson.policy !== undefined ||
      privacyJson.cookieGrants !== undefined
    ) {
      throw new Error(`Expected fully redacted unauthenticated /api/privacy.`);
    }
    const unauthPostPrivacy = await rawHttpRequest({
      port,
      method: "POST",
      path: "/api/privacy",
      headers: {
        Host: `127.0.0.1:${port}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ policy: { browserImportOptIn: true } }),
    });
    if (unauthPostPrivacy.status !== 401) {
      throw new Error(
        `Expected 401 for unauthenticated POST /api/privacy, got ${unauthPostPrivacy.status}`,
      );
    }
    console.log(
      "  OK: Unauthenticated GET /api/privacy redacted state and unauthenticated POST rejected with 401.",
    );

    const desktopCorsPreflight = await rawHttpRequest({
      port,
      method: "OPTIONS",
      path: "/api/auth/session",
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: "t8gnull://app",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization,content-type",
      },
    });
    if (
      desktopCorsPreflight.status !== 204 ||
      desktopCorsPreflight.headers["access-control-allow-origin"] !== "t8gnull://app" ||
      desktopCorsPreflight.headers["access-control-allow-credentials"] !== "true"
    ) {
      throw new Error(
        `Desktop t8gnull://app CORS preflight failed: status=${desktopCorsPreflight.status}`,
      );
    }
    const evilCorsPreflight = await rawHttpRequest({
      port,
      method: "OPTIONS",
      path: "/api/auth/session",
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: "https://evil.example.com",
        "Access-Control-Request-Method": "GET",
      },
    });
    if (evilCorsPreflight.status !== 403) {
      throw new Error(
        `Expected 403 for cross-origin CORS preflight Origin: https://evil.example.com, got ${evilCorsPreflight.status}`,
      );
    }
    console.log(
      "  OK: CORS preflight allows t8gnull://app with credentials and rejects evil.example.com with 403.",
    );

    const evilWsRes = await rawHttpRequest({
      port,
      path: "/ws",
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: "https://evil.example.com",
      },
    });
    if (evilWsRes.status !== 403) {
      throw new Error(
        `Expected 403 for cross-origin /ws Origin: https://evil.example.com, got ${evilWsRes.status}`,
      );
    }
    const evilTerminalWsRes = await rawHttpRequest({
      port,
      path: "/ws/terminal?threadId=t1&terminalId=term1",
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: "https://evil.example.com",
      },
    });
    if (evilTerminalWsRes.status !== 403) {
      throw new Error(
        `Expected 403 for cross-origin /ws/terminal Origin: https://evil.example.com, got ${evilTerminalWsRes.status}`,
      );
    }
    const unauthTerminalWsRes = await rawHttpRequest({
      port,
      path: "/ws/terminal?threadId=t1&terminalId=term1",
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: "t8gnull://app",
      },
    });
    if (unauthTerminalWsRes.status !== 401) {
      throw new Error(
        `Expected 401 for unauthenticated /ws/terminal, got ${unauthTerminalWsRes.status}`,
      );
    }
    console.log(
      "  OK: Cross-origin /ws & /ws/terminal rejected (403); unauth /ws/terminal rejected (401).",
    );

    // Exchange desktopBootstrapToken for an authenticated bearer session and prove live
    // /api/privacy persistence + live /ws/terminal binary PTY framing end-to-end.
    const tokenBody = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: bootstrapToken,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }).toString();
    const tokenRes = await rawHttpRequest({
      port,
      method: "POST",
      path: "/oauth/token",
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: "t8gnull://app",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: tokenBody,
    });
    if (tokenRes.status !== 200) {
      throw new Error(`POST /oauth/token failed: status=${tokenRes.status}`);
    }
    const accessToken = (JSON.parse(tokenRes.body) as { access_token?: string }).access_token;
    if (!accessToken) {
      throw new Error(`Missing access_token in /oauth/token response.`);
    }

    const authHeaders = {
      Host: `127.0.0.1:${port}`,
      Origin: "t8gnull://app",
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    };
    const authPrivacyRes = await rawHttpRequest({
      port,
      path: "/api/privacy",
      headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${accessToken}` },
    });
    const authPrivacyJson = JSON.parse(authPrivacyRes.body) as {
      authenticated?: boolean;
      firewall?: { active?: boolean; blockedCount?: number };
    };
    if (
      authPrivacyRes.status !== 200 ||
      authPrivacyJson.authenticated !== true ||
      authPrivacyJson.firewall?.active !== true ||
      authPrivacyJson.firewall.blockedCount !== 0
    ) {
      throw new Error(
        `Expected authenticated GET /api/privacy with active firewall and no blocked requests, got ${authPrivacyRes.status}`,
      );
    }
    console.log("  OK: Authenticated GET /api/privacy confirmed active egress firewall.");
    const wildGrantRes = await rawHttpRequest({
      port,
      method: "POST",
      path: "/api/privacy",
      headers: authHeaders,
      body: JSON.stringify({ grant: { tier: "standing-domain", domains: ["*.evil.test"] } }),
    });
    if (wildGrantRes.status !== 400) {
      throw new Error(`Expected 400 for wildcard grant, got ${wildGrantRes.status}`);
    }
    const grantRes = await rawHttpRequest({
      port,
      method: "POST",
      path: "/api/privacy",
      headers: authHeaders,
      body: JSON.stringify({
        policy: { browserImportOptIn: true },
        grant: {
          id: "egress-t2",
          tier: "thread-tree",
          domains: ["app.example.test"],
          threadTreeId: "root-tree-egress",
        },
      }),
    });
    if (grantRes.status !== 200) {
      throw new Error(`Authenticated POST /api/privacy failed: ${grantRes.status}`);
    }
    const grantJson = JSON.parse(grantRes.body) as {
      authenticated?: boolean;
      policy?: { browserImportOptIn?: boolean };
      envLocks?: { browserImportOptIn?: string };
      cookieGrants?: ReadonlyArray<{ id: string }>;
    };
    const expectedBrowserImportOptIn = !grantJson.envLocks?.browserImportOptIn;
    if (
      grantJson.authenticated !== true ||
      grantJson.policy?.browserImportOptIn !== expectedBrowserImportOptIn ||
      !grantJson.cookieGrants?.some((g) => g.id === "egress-t2")
    ) {
      throw new Error(`Unexpected authenticated /api/privacy response.`);
    }
    console.log(
      "  OK: Authenticated /api/privacy persisted policy + thread-tree grant and rejected wildcard with 400.",
    );

    // Live binary WebSocket PTY streaming proof on /ws/terminal
    await new Promise<void>((resolve, reject) => {
      const wsUrl = `ws://127.0.0.1:${port}/ws/terminal?threadId=egress-thread&terminalId=bin-term-1&cwd=${encodeURIComponent(tmpHome)}&cols=80&rows=24`;
      const WsCtor = WebSocket as unknown as new (
        url: string,
        options: { headers: Record<string, string> },
      ) => WebSocket;
      const ws = new WsCtor(wsUrl, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Origin: "t8gnull://app",
        },
      });
      ws.binaryType = "arraybuffer";
      const decoder = new TextDecoder();
      let outputAccum = "";
      let controlLog = "";
      let binaryFramesSeen = 0;
      let commandSent = false;
      const sendProbeCommand = () => {
        if (commandSent) return;
        commandSent = true;
        ws.send(
          encodeTerminalBinaryFrame({
            type: TERMINAL_FRAME_TYPE.input,
            payload:
              'echo "GNULL_BIN_PTY_OK:${OPENAI_API_KEY:-STRIPPED}:${AWS_SECRET_ACCESS_KEY:-STRIPPED}"\n',
          }),
        );
      };
      const timer = setTimeout(() => {
        ws.close();
        reject(
          new Error(
            `Timed out waiting for GNULL_BIN_PTY_OK on /ws/terminal (frames=${binaryFramesSeen}, control=${JSON.stringify(controlLog.slice(-200))}, output=${JSON.stringify(outputAccum.slice(-200))})`,
          ),
        );
      }, 8_000);

      ws.onopen = () => {
        // Send malformed short frame + oversized resize frame to verify server resilience.
        ws.send(new Uint8Array([0x01, 0x02, 0x03]));
        const oversizedResize = encodeTerminalBinaryFrame({
          type: TERMINAL_FRAME_TYPE.resize,
          payload: new Uint8Array([0xff, 0xff, 0xff, 0xff]),
        });
        ws.send(oversizedResize);
        // Send valid resize, then send the command once the PTY is ready.
        ws.send(encodeTerminalResizeFrame(120, 40));
        setTimeout(sendProbeCommand, 250);
      };
      ws.onmessage = (event) => {
        if (!(event.data instanceof ArrayBuffer)) return;
        const frame = decodeTerminalBinaryFrame(new Uint8Array(event.data));
        if (!frame) return;
        binaryFramesSeen += 1;
        if (frame.type === TERMINAL_FRAME_TYPE.control) {
          controlLog += decoder.decode(frame.payload) + "\n";
          return;
        }
        if (frame.type === TERMINAL_FRAME_TYPE.output) {
          outputAccum += decoder.decode(frame.payload);
          if (outputAccum.includes("sk-egress-terminal-sentinel") || outputAccum.includes("aws-egress-terminal-sentinel")) {
            clearTimeout(timer);
            ws.close();
            reject(new Error("Ambient host secret leaked into interactive /ws/terminal PTY environment."));
            return;
          }
          if (outputAccum.includes("GNULL_BIN_PTY_OK:STRIPPED:STRIPPED")) {
            clearTimeout(timer);
            ws.close();
            resolve();
          }
        }
      };
      ws.onerror = (err) => {
        clearTimeout(timer);
        reject(new Error(`Binary /ws/terminal error: ${String(err)}`));
      };
    });
    console.log(
      "  OK: Live authenticated /ws/terminal binary PTY streamed echo output and survived malformed/oversized frames.",
    );

    await new Promise((r) => setTimeout(r, IDLE_MS));
    const afterIdle = await rawHttpRequest({ port, path: "/api/privacy", headers: authHeaders });
    const idle = JSON.parse(afterIdle.body) as typeof authPrivacyJson;
    if (
      afterIdle.status !== 200 ||
      idle.authenticated !== true ||
      idle.firewall?.active !== true ||
      idle.firewall.blockedCount !== 0 ||
      /EgressBlockedError|ERR_T8GNULL_EGRESS_BLOCKED/.test(stdoutBuf + stderrBuf)
    ) {
      throw new Error(
        "Missing live firewall state or a blocked request was reported during startup and idle.",
      );
    }
    if (NodeFS.existsSync(providerSpawnLogPath)) {
      throw new Error("CLI inspection or server startup launched a provider stub.");
    }
    console.log(
      `  OK: No server firewall denials or provider stub launches through ${IDLE_MS} ms idle.`,
    );

    await terminateAndWait(child);
    observer.verify("server");
    if (straceBin) {
      verifyStraceNetworkLog(straceLogPath, false, port);
    }
  } finally {
    await terminateAndWait(child);
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(import.meta.filename);

if (isMainModule) {
  try {
    const inLinuxNetns = ensureLinuxKernelNetns();
    if (inLinuxNetns) {
      verifyKernelNetnsIsolation();

    }
    const home = NodeFS.mkdtempDisposableSync(
      NodePath.join(NodeOS.tmpdir(), "t8gnull-egress-test-"),
    );
    try {
      await runSandboxedServerProof(inLinuxNetns, home.path);
    } finally {
      home.remove();
    }
    console.log(
      "\n[test:egress] PASS — CLI, loopback, server, and harness isolation checks completed.",
    );
  } catch (err) {
    console.error("\n[test:egress] FAILED:", err);
    process.exit(1);
  }
}
