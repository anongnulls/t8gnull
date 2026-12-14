import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

export type ElectronUpdaterFeedUrl = string | Record<string, unknown>;

export class ElectronUpdaterCheckForUpdatesError extends Schema.TaggedError<ElectronUpdaterCheckForUpdatesError>()(
  "ElectronUpdaterCheckForUpdatesError",
  { cause: Schema.Defect(), channel: Schema.optional(Schema.String) },
) {
  override get message() {
    return "Auto-updates are permanently disabled in t8gnull.";
  }
}

export class ElectronUpdaterDownloadUpdateError extends Schema.TaggedError<ElectronUpdaterDownloadUpdateError>()(
  "ElectronUpdaterDownloadUpdateError",
  { cause: Schema.Defect(), channel: Schema.optional(Schema.String) },
) {
  override get message() {
    return "Auto-updates are permanently disabled in t8gnull.";
  }
}

export class ElectronUpdaterQuitAndInstallError extends Schema.TaggedError<ElectronUpdaterQuitAndInstallError>()(
  "ElectronUpdaterQuitAndInstallError",
  {
    cause: Schema.Defect(),
    channel: Schema.optional(Schema.String),
    isSilent: Schema.optional(Schema.Boolean),
    isForceRunAfter: Schema.optional(Schema.Boolean),
  },
) {
  override get message() {
    return "Auto-updates are permanently disabled in t8gnull.";
  }
}

export const ElectronUpdaterError = Schema.Union([
  ElectronUpdaterCheckForUpdatesError,
  ElectronUpdaterDownloadUpdateError,
  ElectronUpdaterQuitAndInstallError,
]);
export type ElectronUpdaterError = typeof ElectronUpdaterError.Type;

/** t8gnull zero-updater stub for ElectronUpdater (zero electron-updater dependency). */
export class ElectronUpdater extends Context.Service<
  ElectronUpdater,
  {
    readonly setFeedURL: (options: ElectronUpdaterFeedUrl) => Effect.Effect<void>;
    readonly setAutoDownload: (value: boolean) => Effect.Effect<void>;
    readonly setAutoInstallOnAppQuit: (value: boolean) => Effect.Effect<void>;
    readonly setChannel: (channel: string) => Effect.Effect<void>;
    readonly setAllowPrerelease: (value: boolean) => Effect.Effect<void>;
    readonly allowDowngrade: Effect.Effect<boolean>;
    readonly setAllowDowngrade: (value: boolean) => Effect.Effect<void>;
    readonly setFullChangelog: (value: boolean) => Effect.Effect<void>;
    readonly setDisableDifferentialDownload: (value: boolean) => Effect.Effect<void>;
    readonly checkForUpdates: Effect.Effect<void, ElectronUpdaterCheckForUpdatesError>;
    readonly downloadUpdate: Effect.Effect<void, ElectronUpdaterDownloadUpdateError>;
    readonly quitAndInstall: (options: {
      readonly isSilent: boolean;
      readonly isForceRunAfter: boolean;
    }) => Effect.Effect<void, ElectronUpdaterQuitAndInstallError>;
    readonly on: <Args extends ReadonlyArray<unknown>>(
      eventName: string,
      listener: (...args: Args) => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/electron/ElectronUpdater") {}

export const make = ElectronUpdater.of({
  setFeedURL: Effect.fn("ElectronUpdater.setFeedURL")(() => Effect.void),
  setAutoDownload: Effect.fn("ElectronUpdater.setAutoDownload")(() => Effect.void),
  setAutoInstallOnAppQuit: Effect.fn("ElectronUpdater.setAutoInstallOnAppQuit")(() => Effect.void),
  setChannel: Effect.fn("ElectronUpdater.setChannel")(() => Effect.void),
  setAllowPrerelease: Effect.fn("ElectronUpdater.setAllowPrerelease")(() => Effect.void),
  allowDowngrade: Effect.succeed(false),
  setAllowDowngrade: Effect.fn("ElectronUpdater.setAllowDowngrade")(() => Effect.void),
  setFullChangelog: Effect.fn("ElectronUpdater.setFullChangelog")(() => Effect.void),
  setDisableDifferentialDownload: Effect.fn("ElectronUpdater.setDisableDifferentialDownload")(
    () => Effect.void,
  ),
  checkForUpdates: Effect.void,
  downloadUpdate: Effect.fail(
    new ElectronUpdaterDownloadUpdateError({ cause: "Auto-updates are disabled in t8gnull." }),
  ),
  quitAndInstall: Effect.fn("ElectronUpdater.quitAndInstall")(() =>
    Effect.fail(
      new ElectronUpdaterQuitAndInstallError({ cause: "Auto-updates are disabled in t8gnull." }),
    ),
  ),
  on: Effect.fn("ElectronUpdater.on")(() => Effect.void),
});

export const layer = Layer.succeed(ElectronUpdater, make);
