// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

const AUDIT_TOKEN_PID_OFFSET = 5 * Uint32Array.BYTES_PER_ELEMENT;

export const isProcessAuditToken = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

export const auditTokenPid = (token: string): number =>
  Buffer.from(token, "hex").readUInt32LE(AUDIT_TOKEN_PID_OFFSET);

export interface MacProcessAuditToken {
  readonly read: (pid: number) => string | undefined;
  readonly executable: (pid: number) => string | undefined;
  readonly parent: (pid: number) => number | undefined;
  readonly signal: (token: string, signal: "SIGTERM" | "SIGKILL") => void;
}

function queryPs(
  pid: number,
): { uid: number; ppid: number; lstart: string; comm: string } | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const out = NodeChildProcess.execFileSync(
      "/bin/ps",
      ["-p", String(pid), "-o", "uid=,ppid=,lstart=,comm="],
      {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, LC_ALL: "C", LC_TIME: "C", LANG: "C" },
      },
    ).trim();
    if (!out) return undefined;
    // Format (LC_ALL=C): "<uid> <ppid> <Dow> <Mon> <Day> <HH:MM:SS> <Year> <comm...>"
    const match = out.match(/^(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d{4})\s+(.+)$/);
    if (!match) return undefined;
    const uid = Number.parseInt(match[1]!, 10);
    const ppid = Number.parseInt(match[2]!, 10);
    if (!Number.isInteger(uid) || !Number.isInteger(ppid)) return undefined;
    if (typeof process.getuid === "function" && uid !== process.getuid()) {
      return undefined;
    }
    return { uid, ppid, lstart: match[3]!, comm: match[4]!.trim() };
  } catch {
    return undefined;
  }
}

function makeTokenForProcess(pid: number, uid: number, lstart: string, comm: string): string {
  const hash = NodeCrypto.createHash("sha256")
    .update(`${pid}\0${uid}\0${lstart}\0${comm}`)
    .digest();
  // Embed pid at AUDIT_TOKEN_PID_OFFSET so auditTokenPid(token) works identically.
  hash.writeUInt32LE(pid >>> 0, AUDIT_TOKEN_PID_OFFSET);
  return hash.toString("hex");
}

const macProcessIdentityImpl: MacProcessAuditToken = {
  read(pid) {
    const info = queryPs(pid);
    if (!info) return undefined;
    return makeTokenForProcess(pid, info.uid, info.lstart, info.comm);
  },
  executable(pid) {
    return queryPs(pid)?.comm;
  },
  parent(pid) {
    return queryPs(pid)?.ppid;
  },
  signal(token, name) {
    if (!isProcessAuditToken(token)) throw new Error("Invalid macOS audit token");
    const pid = auditTokenPid(token);
    const current = macProcessIdentityImpl.read(pid);
    if (current !== token) {
      // Process exited, PID was reused, or UID mismatch — safely ignore like ESRCH.
      return;
    }
    try {
      process.kill(pid, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ESRCH") {
        throw error;
      }
    }
  },
};

/** Zero-FFI macOS process identity verifier (replaces ffi-rs Mach bindings). */
export const loadMacProcessAuditToken = (): Promise<MacProcessAuditToken> =>
  Promise.resolve(macProcessIdentityImpl);
