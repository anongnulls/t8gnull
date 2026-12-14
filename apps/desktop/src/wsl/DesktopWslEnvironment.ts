import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { WslDistro } from "./wslPathParsing.ts";

export interface EnsureWslNodePtyOptions {
  readonly [key: string]: unknown;
}

export interface WslRuntimeArchive {
  readonly runtimeId: string;
  readonly windowsPath: string;
  readonly sha256: string;
  readonly [key: string]: unknown;
}

export type PrepareWslRuntimeResult =
  | { readonly ok: true; readonly linuxAppRoot: string }
  | { readonly ok: false; readonly reason: string };

export type EnsureWslNodePtyResult =
  | {
      readonly ok: true;
      readonly nodePath: string;
      readonly resolvedPath: string;
      readonly t3Home: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly fatal: boolean;
      readonly retryLimit?: number;
    };

export type ProbeWslRuntimeResult =
  | { readonly ok: true; readonly resolvedPath: string; readonly t3Home: string | null }
  | { readonly ok: false; readonly reason: string };

export class DesktopWslDistroListError extends Schema.TaggedError<DesktopWslDistroListError>()(
  "DesktopWslDistroListError",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

export class DesktopWslEnvironment extends Context.Service<
  DesktopWslEnvironment,
  {
    readonly isAvailable: Effect.Effect<boolean>;
    readonly listDistros: Effect.Effect<readonly WslDistro[]>;
    readonly probeDistros: Effect.Effect<readonly WslDistro[], DesktopWslDistroListError>;
    readonly preWarm: (distro: string | null) => Effect.Effect<void>;
    readonly windowsToWslPath: (
      distro: string | null,
      windowsPath: string,
    ) => Effect.Effect<Option.Option<string>>;
    readonly getUserHome: (distro: string | null) => Effect.Effect<Option.Option<string>>;
    readonly getDistroIp: (distro: string | null) => Effect.Effect<Option.Option<string>>;
    readonly prepareRuntime: (
      distro: string | null,
      archive: WslRuntimeArchive,
      t3Home: string | null,
    ) => Effect.Effect<PrepareWslRuntimeResult>;
    readonly pruneRuntimes: (
      distro: string | null,
      runtimeId: string,
      t3Home: string | null,
    ) => Effect.Effect<void>;
    readonly probeRuntime: (distro: string | null) => Effect.Effect<ProbeWslRuntimeResult>;
    readonly ensureNodePty: (
      distro: string | null,
      linuxAppRoot: string,
      options?: EnsureWslNodePtyOptions,
    ) => Effect.Effect<EnsureWslNodePtyResult>;
  }
>()("@t3tools/desktop/wsl/DesktopWslEnvironment") {}

export const layer = Layer.succeed(
  DesktopWslEnvironment,
  DesktopWslEnvironment.of({
    isAvailable: Effect.succeed(false),
    listDistros: Effect.succeed([]),
    probeDistros: Effect.succeed([]),
    preWarm: Effect.fn("DesktopWslEnvironment.preWarm")(() => Effect.void),
    windowsToWslPath: Effect.fn("DesktopWslEnvironment.windowsToWslPath")(() => Effect.succeedNone),
    getUserHome: Effect.fn("DesktopWslEnvironment.getUserHome")(() => Effect.succeedNone),
    getDistroIp: Effect.fn("DesktopWslEnvironment.getDistroIp")(() => Effect.succeedNone),
    prepareRuntime: Effect.fn("DesktopWslEnvironment.prepareRuntime")(() =>
      Effect.succeed({ ok: false, reason: "WSL is disabled in t8gnull." } as const),
    ),
    pruneRuntimes: Effect.fn("DesktopWslEnvironment.pruneRuntimes")(() => Effect.void),
    probeRuntime: Effect.fn("DesktopWslEnvironment.probeRuntime")(() =>
      Effect.succeed({ ok: false, reason: "WSL is disabled in t8gnull." } as const),
    ),
    ensureNodePty: Effect.fn("DesktopWslEnvironment.ensureNodePty")(() =>
      Effect.succeed({
        ok: false,
        reason: "WSL is disabled in t8gnull.",
        fatal: true,
      } as const),
    ),
  }),
);

export interface DesktopWslEnvironmentTestStub {
  readonly isAvailable?: boolean;
  readonly distros?: readonly WslDistro[];
  readonly listDistros?: readonly WslDistro[];
  readonly probeDistros?: () => readonly WslDistro[];
  readonly preWarm?: (distro: string | null) => void;
  readonly windowsToWslPath?: (distro: string | null, windowsPath: string) => Option.Option<string>;
  readonly getUserHome?: (distro: string | null) => Option.Option<string>;
  readonly getDistroIp?: (distro: string | null) => Option.Option<string>;
  readonly prepareRuntime?: (
    distro: string | null,
    archive: WslRuntimeArchive,
    t3Home: string | null,
  ) => PrepareWslRuntimeResult;
  readonly pruneRuntimes?: (
    distro: string | null,
    runtimeId: string,
    t3Home: string | null,
  ) => void;
  readonly probeRuntime?: (distro: string | null) => ProbeWslRuntimeResult;
  readonly ensureNodePty?: (
    distro: string | null,
    linuxAppRoot: string,
    options?: EnsureWslNodePtyOptions,
  ) => EnsureWslNodePtyResult;
}
export const layerTest = (_stub: DesktopWslEnvironmentTestStub = {}) => layer;
