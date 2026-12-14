// @effect-diagnostics nodeBuiltinImport:off -- Converts local HTML open-file paths to file:// URLs.
import * as NodeURL from "node:url";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { promptLinkAppPath } from "@t3tools/shared/promptLinks";
import { readPairingAppLink } from "@t3tools/shared/remote";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopUserData from "./DesktopUserData.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";

export class DesktopClerkBridgeInitializationError extends Schema.TaggedError<DesktopClerkBridgeInitializationError>()(
  "DesktopClerkBridgeInitializationError",
  { stateDir: Schema.String, isDevelopment: Schema.Boolean, cause: Schema.Defect() },
) {
  override get message(): string {
    return "Clerk is permanently removed in t8gnull.";
  }
}

export class DesktopClerkBridgeCleanupError extends Schema.TaggedError<DesktopClerkBridgeCleanupError>()(
  "DesktopClerkBridgeCleanupError",
  { stateDir: Schema.String, isDevelopment: Schema.Boolean, cause: Schema.Defect() },
) {
  override get message(): string {
    return "Clerk is permanently removed in t8gnull.";
  }
}

/**
 * t8gnull zero-cloud replacement for DesktopClerk (zero `@clerk/electron` dependency).
 * Retains purely local OS single-instance lock and `t8gnull://` deep-link / `open-file`
 * routing into `DesktopWebLinks`.
 */
export class DesktopClerk extends Context.Service<
  DesktopClerk,
  {
    readonly configure: Effect.Effect<
      void,
      never,
      | ElectronApp.ElectronApp
      | ElectronWindow.ElectronWindow
      | DesktopWebLinks.DesktopWebLinks
      | Scope.Scope
    >;
  }
>()("@t3tools/desktop/app/DesktopClerk") {}

export const desktopClerkFrontendApiHostname: string | undefined = undefined;

export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;

  const profilePaths = yield* DesktopUserData.prepareProfilePaths(environment);
  for (const [name, directory] of Object.entries(profilePaths)) {
    yield* electronApp.setPath(name, directory);
  }

  if (!(yield* electronApp.requestSingleInstanceLock)) {
    yield* electronApp.quit;
    return yield* Effect.interrupt;
  }

  const pendingSecondInstances: Array<readonly string[]> = [];
  let handleSecondInstance = (argv: readonly string[]) => {
    pendingSecondInstances.push(argv);
  };
  yield* electronApp.on("second-instance", (_event: unknown, argv: readonly string[]) => {
    handleSecondInstance(argv);
  });

  // macOS hands launch deep links (`t8gnull://pair?...`, `t8gnull://new?...`) to open-url
  // before configure runs, so buffer them until DesktopWebLinks is ready.
  const pendingOpenUrls: Array<string> = [];
  let handleOpenUrl = (url: string) => {
    pendingOpenUrls.push(url);
    return true;
  };
  yield* electronApp.on("open-url", (event: { preventDefault: () => void }, url: string) => {
    if (handleOpenUrl(url)) event.preventDefault();
  });

  return DesktopClerk.of({
    configure: Effect.gen(function* () {
      const electronAppForConfigure = yield* ElectronApp.ElectronApp;
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
      const context = yield* Effect.context<ElectronWindow.ElectronWindow>();
      const runPromise = Effect.runPromiseWith(context);

      const openAppLink = (value: string | undefined) => {
        if (!value || (promptLinkAppPath(value) === null && readPairingAppLink(value) === null)) {
          return false;
        }
        void runPromise(webLinks.receive(value));
        return true;
      };
      const openWebLink = (url: string) => {
        if (!DesktopWebLinks.isWebLink(url)) return false;
        void runPromise(webLinks.receive(url));
        return true;
      };

      const args = yield* HostProcess.Arguments;
      args.some((value) => openAppLink(value));

      handleOpenUrl = (url) => openWebLink(url) || openAppLink(url);
      for (const url of pendingOpenUrls.splice(0)) handleOpenUrl(url);

      yield* electronAppForConfigure.on(
        "open-file",
        (event: { preventDefault: () => void }, filePath: string) => {
          if (!DesktopWebLinks.isWebPageFile(filePath)) return;
          event.preventDefault();
          void runPromise(webLinks.receive(NodeURL.pathToFileURL(filePath).href));
        },
      );

      handleSecondInstance = (argv) => {
        if (argv?.some((value) => openAppLink(value))) return;
        void runPromise(
          Effect.gen(function* () {
            const mainWindow = yield* electronWindow.currentMainOrFirst;
            if (Option.isSome(mainWindow)) {
              yield* electronWindow.reveal(mainWindow.value);
            }
          }),
        );
      };
      for (const argv of pendingSecondInstances.splice(0)) handleSecondInstance(argv);
    }).pipe(Effect.withSpan("desktop.clerk.configure")),
  });
});

export const layer = Layer.effect(DesktopClerk, make);
