import type { DesktopUpdateState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as Electron from "electron";
import { msg } from "gt-i18n";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import {
  bindHelperTheme,
  escapeHtml,
  helperButton,
  helperPage,
} from "../window/DesktopHelperPage.ts";
import type { BackendStartupFailure } from "../backend/DesktopBackendManager.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopObservability from "./DesktopObservability.ts";
import * as DesktopState from "./DesktopState.ts";

const LAST_STARTED_VERSION_FILE = "desktop-last-started-version";
// Keep recovery usable without scripts, external destinations or a running server.
const ACTION_URL = "about:blank#";

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger(
  "desktop-startup-recovery",
);

export type StartupRecoveryOffer =
  | { readonly _tag: "Update"; readonly version: string }
  | { readonly _tag: "Reinstall"; readonly version: string }
  | { readonly _tag: "Rebuild" }
  | { readonly _tag: "ManagedPolicy" };

const STARTUP_RECOVERY_ACTIONS = ["copy", "quit"] as const;
type StartupRecoveryAction = (typeof STARTUP_RECOVERY_ACTIONS)[number];

/** Use only local version information. Startup failures must never trigger update checks. */
export function resolveStartupRecoveryOffer(
  update: DesktopUpdateState,
  lastStartedVersion: string | null,
  managedPolicy = false,
): StartupRecoveryOffer {
  if (managedPolicy) return { _tag: "ManagedPolicy" };
  const updateVersion =
    update.downloadedVersion ?? (update.status === "available" ? update.availableVersion : null);
  if (updateVersion !== null && updateVersion !== update.notAppliedVersion) {
    return { _tag: "Update", version: updateVersion };
  }
  if (lastStartedVersion !== null && lastStartedVersion !== update.currentVersion) {
    return { _tag: "Reinstall", version: lastStartedVersion };
  }
  return { _tag: "Rebuild" };
}

function describeOffer(offer: StartupRecoveryOffer): string {
  switch (offer._tag) {
    case "Update":
      return m(
        msg`To try version ${{ version: offer.version }}, run “just install” from its source directory.`,
      );
    case "Reinstall":
      return m(
        msg`Version ${{ version: offer.version }} started successfully on this computer. To restore it, run “just install” from that version’s source directory.`,
      );
    case "Rebuild":
      return m(msg("To rebuild the app, run “just install” from the source directory."));
    case "ManagedPolicy":
      return m(
        msg(
          "Your organization’s policy prevented startup. Ask your administrator to review the policy.",
        ),
      );
  }
}

const recoveryTitle = () => m(msg("The app could not start"));

function buildStartupRecoveryHtml(input: {
  readonly appVersion: string;
  readonly failure: BackendStartupFailure;
  readonly offer: StartupRecoveryOffer;
  readonly logDir: string;
}): string {
  const title = recoveryTitle();
  return helperPage(
    title,
    `
body { min-height: 100vh; display: flex; flex-direction: column; gap: 12px; padding: 24px; overflow-wrap: anywhere; }
h1 { display: flex; align-items: center; gap: 8px; }
.status { display: grid; place-items: center; flex: 0 0 24px; height: 24px; border-radius: 50%; line-height: 1; background: var(--primary); color: var(--primary-ink); user-select: none; }
.actions { display: flex; gap: 8px; flex-wrap: wrap; }
pre { flex: 1 1 120px; min-height: 64px; max-height: 45vh; overflow: auto; margin: 0; padding: 12px; border-radius: 10px; white-space: pre-wrap; font: 12px/1.5 ui-monospace, Menlo, Consolas, monospace; color: var(--control-ink); background: var(--control); }
pre:focus-visible { background: var(--primary); color: var(--primary-ink); outline: none; }
pre:focus-visible::selection { background: var(--primary-ink); color: var(--primary); }
.detail { color: var(--detail); font-size: 13px; }
`,
    `<h1><span class="status" aria-hidden="true">!</span>${escapeHtml(title)}</h1>
<p>${escapeHtml(input.failure.reason)}</p>
<p>${escapeHtml(describeOffer(input.offer))}</p>
<div class="actions">
${helperButton(m(msg("Copy details")), { href: ACTION_URL + "copy", primary: true })}
${helperButton(m(msg({ context: "button, quits the app" })`Quit`), { href: ACTION_URL + "quit" })}
</div>
<pre tabindex="0">${escapeHtml(input.failure.output.trim() || m(msg("The server wrote no output.")))}</pre>
<p class="detail">${escapeHtml(m(msg`Version ${{ version: input.appVersion }}. The app will retry in the background. Logs are in ${{ logDir: input.logDir }}.`))}</p>`,
  );
}

/** Shows a self-contained error window while the primary backend fails to start, so local diagnostics remain available. */
export const listen: Effect.Effect<
  void,
  never,
  | DesktopState.DesktopState
  | DesktopUpdates.DesktopUpdates
  | DesktopEnvironment.DesktopEnvironment
  | ElectronApp.ElectronApp
  | ElectronShell.ElectronShell
  | ElectronTheme.ElectronTheme
  | ElectronWindow.ElectronWindow
  | FileSystem.FileSystem
  | Scope.Scope
> = Effect.gen(function* () {
  const { primaryBackendStartup, quitting } = yield* DesktopState.DesktopState;
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronShell = yield* ElectronShell.ElectronShell;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const fileSystem = yield* FileSystem.FileSystem;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  const lastStartedVersionPath = environment.path.join(
    environment.stateDir,
    LAST_STARTED_VERSION_FILE,
  );
  const lastStartedVersion = yield* fileSystem.readFileString(lastStartedVersionPath).pipe(
    Effect.map((text) => text.trim() || null),
    Effect.orElseSucceed(() => null),
  );

  const windowRef = yield* Ref.make(Option.none<Electron.BrowserWindow>());
  // The failure that opened the window; later restarts do not reload its details.
  const failureRef = yield* Ref.make(Option.none<BackendStartupFailure>());
  let backendHasStarted = false;
  const render = Effect.gen(function* () {
    const window = yield* Ref.get(windowRef);
    const failure = yield* Ref.get(failureRef);
    if (Option.isNone(window) || Option.isNone(failure) || window.value.isDestroyed()) return;
    const html = buildStartupRecoveryHtml({
      appVersion: environment.appVersion,
      failure: failure.value,
      offer: resolveStartupRecoveryOffer(
        yield* updates.getState,
        lastStartedVersion,
        failure.value.managedPolicy,
      ),
      logDir: environment.logDir,
    });
    void window.value.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  });

  const runAction = Effect.fn("desktop.startupRecovery.runAction")(function* (
    action: StartupRecoveryAction,
  ) {
    yield* logInfo("startup recovery action", { action });
    switch (action) {
      case "copy": {
        const failure = yield* Ref.get(failureRef);
        if (Option.isNone(failure)) return;
        yield* electronShell.copyText(
          `Version ${environment.appVersion} (${environment.platform} ${environment.processArch}) could not start.\n${failure.value.reason}\n\n${failure.value.output}`,
        );
        return;
      }
      case "quit":
        yield* electronApp.quit;
        return;
    }
  });

  const show = Effect.fn("desktop.startupRecovery.show")(
    function* () {
      if (yield* Ref.get(quitting)) return;
      // A visible boot shell still needs recovery if the backend has never started.
      const main = yield* electronWindow.main;
      if (
        backendHasStarted &&
        Option.isSome(main) &&
        !main.value.isDestroyed() &&
        main.value.isVisible()
      )
        return;
      const existing = yield* Ref.get(windowRef);
      if (Option.isSome(existing) && !existing.value.isDestroyed()) {
        yield* electronWindow.reveal(existing.value);
        return;
      }
      const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
      const window = yield* electronWindow.create(
        {
          width: 640,
          height: 480,
          minWidth: 420,
          minHeight: 320,
          show: false,
          title: recoveryTitle(),
          hasShadow: false,
          autoHideMenuBar: true,
          backgroundColor: shouldUseDarkColors ? "#000000" : "#ffffff",
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            javascript: false,
          },
        },
        { auxiliary: true },
      );
      bindHelperTheme(window, Option.getOrNull(main));
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", (event, url) => {
        event.preventDefault();
        const action = STARTUP_RECOVERY_ACTIONS.find((name) => url === ACTION_URL + name);
        if (action !== undefined) runFork(runAction(action));
      });
      window.once("ready-to-show", () => {
        if (!window.isDestroyed()) window.show();
      });
      window.once("closed", () => {
        runFork(
          Ref.update(windowRef, (current) =>
            Option.contains(current, window) ? Option.none() : current,
          ),
        );
      });
      yield* Ref.set(windowRef, Option.some(window));
      yield* render;
      yield* logInfo("startup recovery window shown");
    },
    Effect.catch((error) =>
      logWarning("could not show startup recovery", { errorTag: error._tag }),
    ),
  );

  const close = Effect.gen(function* () {
    const window = yield* Ref.getAndSet(windowRef, Option.none());
    if (Option.isSome(window) && !window.value.isDestroyed()) window.value.close();
  });

  const closeWhenMainReady = Effect.gen(function* () {
    if ((yield* SubscriptionRef.get(primaryBackendStartup))._tag !== "Ready") return;
    const main = yield* electronWindow.main;
    if (Option.isSome(main) && !main.value.isDestroyed() && main.value.isVisible()) yield* close;
  });

  yield* electronApp.on(
    "browser-window-created",
    (_event: Electron.Event, window: Electron.BrowserWindow) => {
      window.on("show", () => runFork(closeWhenMainReady));
    },
  );

  const rememberStartedVersion = Effect.gen(function* () {
    if (lastStartedVersion === environment.appVersion) return;
    yield* fileSystem.writeFileString(lastStartedVersionPath, environment.appVersion);
  }).pipe(
    Effect.catch((error) =>
      logWarning("could not record the started version", { errorTag: error._tag }),
    ),
  );

  yield* SubscriptionRef.changes(primaryBackendStartup).pipe(
    Stream.runForEach(
      Effect.fn("desktop.startupRecovery.onStartupChange")(function* (startup) {
        if (startup._tag === "Ready") {
          backendHasStarted = true;
          yield* Ref.set(failureRef, Option.none());
          yield* closeWhenMainReady;
          yield* rememberStartedVersion;
          return;
        }
        if (startup._tag !== "Failing") return;
        if (Option.isSome(yield* Ref.get(failureRef))) return;
        const { _tag, ...failure } = startup;
        yield* Ref.set(failureRef, Option.some(failure));
        // The backend manager already logs each failure's reason.
        yield* logWarning("primary backend failing to start");
        yield* show();
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("startup recovery stopped", cause).pipe(
        Effect.annotateLogs({ component: "desktop-startup-recovery" }),
      ),
    ),
    Effect.forkScoped,
  );

  // macOS keeps running with no windows; the Dock icon must bring the error back.
  yield* electronApp.on("activate", () => {
    runFork(
      Ref.get(failureRef).pipe(
        Effect.flatMap((failure) => (Option.isSome(failure) ? show() : Effect.void)),
      ),
    );
  });
});
