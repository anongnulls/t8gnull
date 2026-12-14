// @effect-diagnostics nodeBuiltinImport:off -- Packaged desktop helper spawns Node workers outside Effect runtime.
/* oxlint-disable t3code/no-global-process-runtime -- Helper resolves packaged resourcesPath and spawns Node child processes outside Effect runtime. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface PackagedNodeHelperOptions {
  readonly platform?: NodeJS.Platform;
  readonly resourcesPath?: string | undefined;
}

/**
 * Resolves the bundled unprivileged standalone Node runtime (`t8gnull-server`) on packaged
 * macOS/Linux builds where Electron's `runAsNode: false` fuse disables `ELECTRON_RUN_AS_NODE=1`
 * and `child_process.fork` against the main Electron executable.
 */
export function resolvePackagedNodeHelper(
  options: PackagedNodeHelperOptions = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const resourcesPath = options.resourcesPath ?? process.resourcesPath;
  if (typeof resourcesPath !== "string" || resourcesPath.length === 0) {
    return undefined;
  }
  const candidate =
    platform === "darwin"
      ? NodePath.resolve(resourcesPath, "../Helpers/t8gnull-server")
      : platform === "linux"
        ? NodePath.join(resourcesPath, "t8gnull-server")
        : undefined;
  return candidate !== undefined && NodeFS.existsSync(candidate) ? candidate : undefined;
}

/**
 * Translates an `app.asar/...` entry path to `app.asar.unpacked/...` when running under the
 * standalone Node helper (which cannot read inside Electron's virtual ASAR archive).
 */
export function toUnpackedAsarPath(candidatePath: string, useStandaloneHelper: boolean): string {
  if (!useStandaloneHelper || !candidatePath.includes("app.asar")) {
    return candidatePath;
  }
  const unpackedPath = candidatePath.replace(/app\.asar(?=[/\\]|$)/, "app.asar.unpacked");
  return NodeFS.existsSync(unpackedPath) ? unpackedPath : candidatePath;
}

export interface SpawnNodeIpcWorkerOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly execPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly resourcesPath?: string | undefined;
}

/**
 * Spawns a Node IPC worker script. Uses `child_process.spawn` against `t8gnull-server` with an
 * explicit `"ipc"` stdio channel on packaged macOS/Linux (safe under Electron's `runAsNode: false`
 * fuse), falling back to `child_process.fork` with `ELECTRON_RUN_AS_NODE=1` in dev and Windows.
 */
export function spawnNodeIpcWorker(
  workerPath: string,
  args: ReadonlyArray<string>,
  options: SpawnNodeIpcWorkerOptions = {},
): NodeChildProcess.ChildProcess {
  const packagedHelper = resolvePackagedNodeHelper({
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.resourcesPath !== undefined ? { resourcesPath: options.resourcesPath } : {}),
  });
  const baseEnv = { ...(options.env ?? process.env) };
  if (packagedHelper !== undefined) {
    delete baseEnv.ELECTRON_RUN_AS_NODE;
    const resolvedWorkerPath = toUnpackedAsarPath(workerPath, true);
    return NodeChildProcess.spawn(packagedHelper, [resolvedWorkerPath, ...args], {
      env: baseEnv,
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
  }
  return NodeChildProcess.fork(workerPath, [...args], {
    execPath: options.execPath ?? process.execPath,
    env: { ...baseEnv, ELECTRON_RUN_AS_NODE: "1" },
    execArgv: [],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
}
