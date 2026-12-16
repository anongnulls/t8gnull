// @effect-diagnostics-next-line nodeBuiltinImport:off -- synchronous sha256/path/mkdir helpers for isolated provider homes.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- synchronous 0700 directory creation for isolated provider homes.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- path construction independent of Effect runtime.
import * as NodePath from "node:path";

import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import { BRAND, buildBareChildEnv, isAmbientAuthAllowed } from "@t3tools/shared/brand";
import { trimEndChars } from "@t3tools/shared/String";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  vendorCliInstallDirectories,
  vendorCliToolsBinDir,
} from "@t3tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProviderHost from "./ProviderHost.ts";
import {
  ensureIsolatedMacOsKeychainSync,
  invalidateIsolatedMacOsKeychainCache,
  ISOLATED_MACOS_KEYCHAIN_FILENAME,
  resetIsolatedMacOsKeychainCache,
  resolveIsolatedMacOsKeychainPaths,
} from "./isolatedMacOsKeychain.ts";
import { expandHomePath, expandHomeVariable } from "./pathExpansion.ts";

export {
  ensureIsolatedMacOsKeychainSync,
  invalidateIsolatedMacOsKeychainCache,
  ISOLATED_MACOS_KEYCHAIN_FILENAME,
  resetIsolatedMacOsKeychainCache,
  resolveIsolatedMacOsKeychainPaths,
};

export interface IsolatedProviderPaths {
  readonly rootDir: string;
  readonly homeDir: string;
  readonly xdgConfigHome: string;
  readonly xdgDataHome: string;
  readonly xdgStateHome: string;
  readonly xdgCacheHome: string;
  readonly tmpDir: string;
}

function sanitizeProviderSlug(driver: string): string {
  const slug = driver
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-");
  const cleaned = trimEndChars(slug.replace(/^-+/u, ""), "-");
  return cleaned.length > 0 && cleaned !== "." && cleaned !== ".." ? cleaned : "provider";
}

// Check the lexical paths first. An alias for the profile itself is fine, but a
// redirected provider directory must never cause us to populate or chmod another home.
function checkClaudeStatePaths(baseDir: string, root: string): void {
  let current = NodePath.resolve(baseDir);
  const check = (target: string) => {
    if (NodeFS.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("Claude's managed profile must not contain symbolic links to other state.");
    }
  };
  for (const part of NodePath.relative(current, root).split(NodePath.sep)) {
    current = NodePath.join(current, part);
    check(current);
  }
  for (const part of [
    "home",
    "tmp",
    "xdg",
    "xdg/config",
    "xdg/data",
    "xdg/cache",
    "xdg/state",
    ".credentials.json",
    ".claude.json",
  ]) {
    check(NodePath.join(root, part));
  }
}

/** Claude Code keys macOS credentials by the config directory spelling. On first
 * launch the final directory may still be missing. Resolve its nearest existing
 * parent while leaving relative instance overrides relative to the child's cwd. */
export function canonicalClaudeConfigDirectory(
  directory: string,
  platform: NodeJS.Platform,
): string {
  if (platform !== "darwin" || !NodePath.isAbsolute(directory)) return directory;
  let parent = directory;
  while (!NodeFS.lstatSync(parent, { throwIfNoEntry: false })) {
    const next = NodePath.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  return NodePath.join(NodeFS.realpathSync.native(parent), NodePath.relative(parent, directory));
}

/**
 * Resolves the uniform isolated directory tree for a provider instance:
 * - Default instance: `<baseDir>/providers/<driver>/`
 * - Additional instances: `<baseDir>/providers/<driver>/instances/<sha256(instanceId)>/`
 */
export function resolveIsolatedProviderPaths(
  baseDir: string,
  driver: string,
  instanceId: string | undefined,
  isDefault: boolean,
): IsolatedProviderPaths {
  const slug = sanitizeProviderSlug(driver);
  const resolvedBase = NodePath.resolve(baseDir);
  const rootDir = isDefault
    ? NodePath.join(resolvedBase, "providers", slug)
    : NodePath.join(
        resolvedBase,
        "providers",
        slug,
        "instances",
        NodeCrypto.createHash("sha256")
          .update(instanceId ?? slug)
          .digest("hex"),
      );
  const xdgRoot = NodePath.join(rootDir, "xdg");
  if (slug === "claude") checkClaudeStatePaths(baseDir, rootDir);
  return {
    rootDir,
    homeDir: NodePath.join(rootDir, "home"),
    xdgConfigHome: NodePath.join(xdgRoot, "config"),
    xdgDataHome: NodePath.join(xdgRoot, "data"),
    xdgStateHome: NodePath.join(xdgRoot, "state"),
    xdgCacheHome: NodePath.join(xdgRoot, "cache"),
    tmpDir: NodePath.join(rootDir, "tmp"),
  };
}

/** Creates the isolated provider home, XDG, and tmp directories with mode `0700` on demand. */
export function ensureIsolatedProviderPathsSync(paths: IsolatedProviderPaths): void {
  const dirs = [
    paths.rootDir,
    paths.homeDir,
    paths.xdgConfigHome,
    paths.xdgDataHome,
    paths.xdgStateHome,
    paths.xdgCacheHome,
    paths.tmpDir,
  ];
  for (const dir of dirs) {
    try {
      NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      // Best-effort: tests using virtual paths or read-only fixtures still resolve paths cleanly.
    }
  }
}

export const ensureIsolatedProviderPaths = (paths: IsolatedProviderPaths): Effect.Effect<void> =>
  Effect.sync(() => ensureIsolatedProviderPathsSync(paths));

/**
 * Resolves the isolated directory tree for a fork-spawned stdio MCP server:
 * `<baseDir>/mcp/<slug>-<sha256(serverId).slice(0,12)>/{home,xdg/{config,data,state,cache},tmp}`
 */
export function resolveIsolatedMcpPaths(baseDir: string, serverId: string): IsolatedProviderPaths {
  const slug = sanitizeProviderSlug(serverId);
  const suffix = NodeCrypto.createHash("sha256").update(serverId).digest("hex").slice(0, 12);
  const resolvedBase = NodePath.resolve(baseDir);
  const rootDir = NodePath.join(resolvedBase, "mcp", `${slug}-${suffix}`);
  const xdgRoot = NodePath.join(rootDir, "xdg");
  return {
    rootDir,
    homeDir: NodePath.join(rootDir, "home"),
    xdgConfigHome: NodePath.join(xdgRoot, "config"),
    xdgDataHome: NodePath.join(xdgRoot, "data"),
    xdgStateHome: NodePath.join(xdgRoot, "state"),
    xdgCacheHome: NodePath.join(xdgRoot, "cache"),
    tmpDir: NodePath.join(rootDir, "tmp"),
  };
}

/**
 * Builds an isolated environment for a local stdio MCP server:
 * strips ambient host secrets/dev-toolchain vars, confines HOME/XDG/TMPDIR under
 * `<baseDir>/mcp/<server-id>/`, and overlays only the server's explicit config.env.
 */
export function buildIsolatedStdioMcpEnv(
  baseDir: string,
  serverId: string,
  explicitEnv: Record<string, string>,
  hostEnv: NodeJS.ProcessEnv = HostProcess.Environment.defaultValue(),
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): Record<string, string> {
  const paths = resolveIsolatedMcpPaths(baseDir, serverId);
  ensureIsolatedProviderPathsSync(paths);
  const bare = buildBareChildEnv(hostEnv, {
    platform,
    allowAmbientAuth: false,
    injectTelemetryOptOut: true,
    baseDir,
  });
  return {
    ...bare,
    HOME: paths.homeDir,
    USERPROFILE: paths.homeDir,
    XDG_CONFIG_HOME: paths.xdgConfigHome,
    XDG_DATA_HOME: paths.xdgDataHome,
    XDG_STATE_HOME: paths.xdgStateHome,
    XDG_CACHE_HOME: paths.xdgCacheHome,
    TMPDIR: paths.tmpDir,
    ...explicitEnv,
  };
}

export function resolveForkBaseDir(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  explicitBaseDir?: string,
): string {
  if (explicitBaseDir?.trim()) {
    return NodePath.resolve(expandHomePath(explicitBaseDir.trim(), homeDir));
  }
  const override = env.T8GNULL_HOME?.trim();
  if (override) {
    return NodePath.resolve(expandHomePath(override, homeDir));
  }
  return NodePath.join(homeDir, BRAND.dataDirName);
}

function readOsUsername(): string | undefined {
  try {
    const username = NodeOS.userInfo().username.trim();
    return username.length > 0 ? username : undefined;
  } catch {
    return undefined;
  }
}

function prependPathEntries(
  env: NodeJS.ProcessEnv,
  directories: ReadonlyArray<string>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const windows = platform === "win32";
  const key = windows
    ? Object.keys(env).findLast((name) => name.toUpperCase() === "PATH")
    : "PATH" in env
      ? "PATH"
      : undefined;
  const current = key === undefined ? undefined : env[key];
  if (key === undefined || current === undefined) return env;
  const delimiter = windows ? ";" : ":";
  const normalize = (entry: string) => {
    const path = windows ? entry.replaceAll("\\", "/").toLowerCase() : entry;
    return trimEndChars(path, "/");
  };
  // Promote existing entries with their original spelling and preserve unrelated PATH entries.
  const entries = current.split(delimiter);
  const preferred = new Map<string, string>();
  for (const directory of directories) {
    const name = normalize(directory);
    preferred.set(name, entries.find((entry) => normalize(entry) === name) ?? directory);
  }
  const rest = entries.filter((entry) => !preferred.has(normalize(entry)));
  const next = [...preferred.values(), ...rest].join(delimiter);
  return next === current ? env : { ...env, [key]: next };
}

function applyInstanceOverrides(
  target: NodeJS.ProcessEnv,
  environment: ProviderInstanceEnvironment | undefined,
  home: string,
  windows: boolean,
): NodeJS.ProcessEnv {
  if (!environment || environment.length === 0) return target;
  const next: NodeJS.ProcessEnv = { ...target };
  for (const variable of environment) {
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Upper case sorts first, so the configured value wins even where a spawn merges the
    // parent environment back in.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === name) delete next[inherited];
      }
    }
    // An unresolved secret reference carries no value (the registry resolves it for the
    // provider), and an inherited value of the same name must not stand in for it.
    if (typeof variable.value !== "string") delete next[name];
    else next[name] = expandHomeVariable(name, variable.value, home);
  }
  return next;
}

export interface BuildIsolatedHarnessEnvOptions {
  readonly baseDir: string;
  readonly driver: string;
  readonly instanceId: string;
  readonly isDefault: boolean;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly instanceEnvironment?: ProviderInstanceEnvironment | undefined;
  readonly driverEnv?:
    | Readonly<Record<string, string | undefined>>
    | ((paths: IsolatedProviderPaths) => Readonly<Record<string, string | undefined>>);
  readonly preserveMacOsUser?: boolean;
  readonly allowAmbientAuth?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly ensureDirectories?: boolean;
}

/**
 * Synchronously builds a strict bare isolated environment for a spawned AI harness.
 * Sets synthetic `HOME`/`USERPROFILE`/`XDG_*`/`TMPDIR`, prepends `<baseDir>/tools/bin`
 * to `PATH`, injects telemetry opt-outs, applies driver-specific vars, and layers explicit
 * instance overrides on top.
 */
export function buildIsolatedHarnessEnv(options: BuildIsolatedHarnessEnvOptions): {
  readonly env: NodeJS.ProcessEnv;
  readonly paths: IsolatedProviderPaths;
} {
  const platform = options.platform ?? HostProcess.Platform.defaultValue();
  const windows = platform === "win32";
  const hostHome = options.homeDir ?? NodeOS.homedir();
  const rawBaseEnv = options.baseEnv ?? process.env;
  const scrubbedBaseEnv = stripAppImageRuntimeEnv(rawBaseEnv);
  const paths = resolveIsolatedProviderPaths(
    options.baseDir,
    options.driver,
    options.instanceId,
    options.isDefault,
  );
  const preserveMacOsUser = platform === "darwin" && options.preserveMacOsUser === true;
  if (options.ensureDirectories !== false) {
    ensureIsolatedProviderPathsSync(paths);
    if (preserveMacOsUser) {
      ensureIsolatedMacOsKeychainSync(paths.homeDir, { platform });
    }
  }

  const allowAmbientAuth = options.allowAmbientAuth ?? isAmbientAuthAllowed(rawBaseEnv);
  const bare: NodeJS.ProcessEnv = buildBareChildEnv(scrubbedBaseEnv, {
    platform,
    preserveMacOsUser,
    allowAmbientAuth,
    baseDir: options.baseDir,
  });

  if (preserveMacOsUser && !bare.USER?.trim()) {
    const fallbackUser = bare.LOGNAME?.trim() || readOsUsername();
    if (fallbackUser) bare.USER = fallbackUser;
  }

  const toolsBinDir = vendorCliToolsBinDir({
    platform,
    home: hostHome,
    env: rawBaseEnv,
    baseDir: options.baseDir,
  });
  const withPath = prependPathEntries(bare, [toolsBinDir], platform);

  const isolated: NodeJS.ProcessEnv = {
    ...withPath,
    HOME: paths.homeDir,
    USERPROFILE: paths.homeDir,
    XDG_CONFIG_HOME: paths.xdgConfigHome,
    XDG_DATA_HOME: paths.xdgDataHome,
    XDG_STATE_HOME: paths.xdgStateHome,
    XDG_CACHE_HOME: paths.xdgCacheHome,
    TMPDIR: paths.tmpDir,
    TMP: paths.tmpDir,
    TEMP: paths.tmpDir,
  };

  const extraDriverEnv =
    typeof options.driverEnv === "function" ? options.driverEnv(paths) : options.driverEnv;
  if (extraDriverEnv) {
    for (const [key, value] of Object.entries(extraDriverEnv)) {
      if (value === undefined) delete isolated[key];
      else isolated[key] = value;
    }
  }

  const finalEnv = applyInstanceOverrides(isolated, options.instanceEnvironment, hostHome, windows);

  return { env: finalEnv, paths };
}

/**
 * Prepends the isolated `<baseDir>/tools/bin` vendor CLI directory to `PATH` so CLIs installed by
 * t8gnull resolve by name without mutating host `~/.local/bin`. A PATH-less env stays so.
 */
export const withVendorCliInstallPath = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
  installEnv: NodeJS.ProcessEnv = env,
  explicitBaseDir?: string,
) {
  const platform = yield* HostProcess.Platform;
  const host = yield* Effect.serviceOption(ProviderHost.ProviderHost);
  const hostEnv = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const baseDir =
    explicitBaseDir ??
    (Option.isSome(host) ? host.value.paths.baseDir : undefined) ??
    installEnv.T8GNULL_HOME?.trim() ??
    hostEnv.T8GNULL_HOME?.trim();
  const dirs = vendorCliInstallDirectories({
    platform,
    home,
    env: { ...hostEnv, ...installEnv },
    ...(baseDir ? { baseDir } : {}),
  });
  return prependPathEntries(env, dirs, platform);
});

export interface MergeProviderInstanceEnvironmentOptions {
  readonly baseDir?: string;
  readonly preserveMacOsUser?: boolean;
  readonly allowAmbientAuth?: boolean;
  readonly isolation?: {
    readonly driver: string;
    readonly instanceId: string;
    readonly isDefault: boolean;
    readonly driverEnv?:
      | Readonly<Record<string, string | undefined>>
      | ((paths: IsolatedProviderPaths) => Readonly<Record<string, string | undefined>>);
    readonly ensureDirectories?: boolean;
  };
}

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv?: NodeJS.ProcessEnv,
  options?: MergeProviderInstanceEnvironmentOptions,
) {
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const resolvedBaseEnv = baseEnv ?? hostEnv;
  const host = yield* Effect.serviceOption(ProviderHost.ProviderHost);
  const baseDir = resolveForkBaseDir(
    { ...hostEnv, ...resolvedBaseEnv },
    home,
    options?.baseDir ?? (Option.isSome(host) ? host.value.paths.baseDir : undefined),
  );

  if (options?.isolation) {
    const { env } = buildIsolatedHarnessEnv({
      baseDir,
      driver: options.isolation.driver,
      instanceId: options.isolation.instanceId,
      isDefault: options.isolation.isDefault,
      baseEnv: resolvedBaseEnv,
      instanceEnvironment: environment,
      ...(options.isolation.driverEnv === undefined
        ? {}
        : { driverEnv: options.isolation.driverEnv }),
      ...(options.isolation.ensureDirectories === undefined
        ? {}
        : { ensureDirectories: options.isolation.ensureDirectories }),
      ...(options.preserveMacOsUser === undefined
        ? {}
        : { preserveMacOsUser: options.preserveMacOsUser }),
      ...(options.allowAmbientAuth === undefined
        ? {}
        : { allowAmbientAuth: options.allowAmbientAuth }),
      platform,
      homeDir: home,
    });
    return env;
  }

  // Commands the agent runs inherit a strict bare allowlist env; strip AppImage mount libraries,
  // host dev-toolchain pointers, and ambient provider/cloud secrets unless opted in.
  const hostBare: NodeJS.ProcessEnv = buildBareChildEnv(stripAppImageRuntimeEnv(resolvedBaseEnv), {
    platform,
    ...(options?.preserveMacOsUser === undefined
      ? {}
      : { preserveMacOsUser: options.preserveMacOsUser }),
    ...(options?.allowAmbientAuth === undefined
      ? {}
      : { allowAmbientAuth: options.allowAmbientAuth }),
    baseDir,
  });
  return applyInstanceOverrides(hostBare, environment, home, platform === "win32");
});
