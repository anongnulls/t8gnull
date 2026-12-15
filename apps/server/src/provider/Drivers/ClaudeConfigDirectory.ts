import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ClaudeSettings,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import {
  canonicalClaudeConfigDirectory,
  resolveIsolatedProviderPaths,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { BRAND } from "@t3tools/shared/brand";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";

const CLAUDE_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const CLAUDE_DEFAULT_ID = defaultInstanceIdForDriver(CLAUDE_DRIVER_KIND);

export const defaultClaudeHome = Effect.fn("defaultClaudeHome")(function* (
  path: Pick<Path.Path, "resolve" | "join">,
  instanceId?: ProviderInstanceId | string,
) {
  const environment = yield* HostProcess.Environment;
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const base = Option.isSome(config)
    ? config.value.baseDir
    : yield* Effect.gen(function* () {
        const home = yield* HostProcess.HomeDirectory;
        const override = environment.T8GNULL_HOME?.trim();
        return override
          ? path.resolve(expandHomePath(override, home))
          : path.join(home, BRAND.dataDirName);
      });
  const resolvedId = instanceId ?? CLAUDE_DEFAULT_ID;
  const isDefault = resolvedId === CLAUDE_DEFAULT_ID;
  return resolveIsolatedProviderPaths(base, "claude", resolvedId, isDefault).rootDir;
});

export const resolveClaudeHomePath = Effect.fn("resolveClaudeHomePath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  instanceId?: ProviderInstanceId | string,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const homePath = config.homePath.trim();
  if (homePath.length > 0) {
    return path.resolve(expandHomePath(homePath, yield* HostProcess.HomeDirectory));
  }
  // An explicit instance variable is passed literally to the CLI, relative to its working directory.
  const instanceHome = environment?.CLAUDE_CONFIG_DIR?.trim();
  if (instanceHome) return cwd ? path.resolve(cwd, instanceHome) : path.resolve(instanceHome);
  return yield* defaultClaudeHome(path, instanceId);
});

export const withClaudeConfigDirectory = Effect.fn("withClaudeConfigDirectory")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  base: NodeJS.ProcessEnv,
  instanceId?: ProviderInstanceId | string,
): Effect.fn.Return<NodeJS.ProcessEnv, never, Path.Path> {
  const instance = !config.homePath.trim() && base.CLAUDE_CONFIG_DIR?.trim();
  const directory =
    instance || (yield* resolveClaudeHomePath(config, undefined, undefined, instanceId));
  return {
    ...base,
    CLAUDE_CONFIG_DIR: canonicalClaudeConfigDirectory(directory, yield* HostProcess.Platform),
  };
});

/** Claude always runs under its isolated `CLAUDE_CONFIG_DIR`; native host login is disabled. */
export const claudeCliLogin = Effect.fn("claudeCliLogin")(function* (
  environment: NodeJS.ProcessEnv,
) {
  return { native: false as const, environment };
});
