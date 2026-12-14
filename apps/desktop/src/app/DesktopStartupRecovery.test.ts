import type { DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopState from "./DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";

import { createInitialDesktopUpdateState } from "../updates/updateMachine.ts";
import { listen, resolveStartupRecoveryOffer } from "./DesktopStartupRecovery.ts";

const updateState = (patch: Partial<DesktopUpdateState>): DesktopUpdateState => ({
  ...createInitialDesktopUpdateState(
    "0.1.3",
    { hostArch: "arm64", appArch: "arm64", runningUnderArm64Translation: false },
    "latest",
  ),
  enabled: true,
  ...patch,
});

describe("resolveStartupRecoveryOffer", () => {
  it("offers a newer version before going back", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({ status: "available", availableVersion: "0.1.4" }),
        "0.1.2",
      ),
    ).toEqual({ _tag: "Update", version: "0.1.4" });
  });

  it("offers the last version that started when no update exists", () => {
    expect(resolveStartupRecoveryOffer(updateState({ status: "up-to-date" }), "0.1.2")).toEqual({
      _tag: "Reinstall",
      version: "0.1.2",
    });
  });
});

it.effect.each([
  { visible: true, started: false, closeMain: false },
  { visible: true, started: true, closeMain: false },
  { visible: false, started: true, closeMain: false },
  { visible: false, started: false, closeMain: true },
])(
  "closes recovery safely with visible=$visible started=$started closeMain=$closeMain",
  ({ visible, started, closeMain }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handled = yield* Deferred.make<void>();
        const remembered = yield* Deferred.make<void>();
        const shouldRecover = !visible || !started;
        const closed = Promise.withResolvers<void>();
        const loaded: string[] = [];
        const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
        const mainListeners = new Map<string, () => void>();
        let closeCount = 0;
        let mainVisible = visible;
        const main = {
          isDestroyed: () => false,
          isVisible: () => mainVisible,
          webContents: { on: () => {} },
          on: (event: string, listener: () => void) => mainListeners.set(event, listener),
          once: (event: string, listener: () => void) => mainListeners.set(event, listener),
        } as unknown as Electron.BrowserWindow;
        const mainRef = yield* Ref.make(Option.some(main));
        const recovery = {
          isDestroyed: () => false,
          close: () => {
            closeCount++;
            closed.resolve();
          },
          loadURL: (url: string) => {
            loaded.push(url);
            Deferred.doneUnsafe(handled, Effect.void);
            return Promise.resolve();
          },
          once: () => {},
          webContents: { setWindowOpenHandler: () => {}, on: () => {} },
        } as unknown as Electron.BrowserWindow;
        const state = yield* DesktopState.DesktopState;
        if (started) yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
        yield* listen.pipe(
          Effect.provide(
            Layer.mergeAll(
              FileSystem.layerNoop({
                readFileString: () => Effect.succeed("0.1.2"),
                writeFileString: () => Deferred.succeed(remembered, undefined).pipe(Effect.asVoid),
              }),
              Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
                appVersion: "0.1.3",
                stateDir: "/task/state",
                logDir: "/task/logs",
                path: { join: (...parts: string[]) => parts.join("/") },
              } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
              Layer.succeed(ElectronApp.ElectronApp, {
                on: (event: string, listener: (...args: readonly unknown[]) => void) =>
                  Effect.sync(() => {
                    appListeners.set(event, listener);
                  }),
              } as unknown as ElectronApp.ElectronApp["Service"]),
              Layer.succeed(
                ElectronShell.ElectronShell,
                {} as ElectronShell.ElectronShell["Service"],
              ),
              Layer.succeed(ElectronTheme.ElectronTheme, {
                shouldUseDarkColors: Effect.succeed(false),
              } as ElectronTheme.ElectronTheme["Service"]),
              Layer.succeed(ElectronWindow.ElectronWindow, {
                main: Ref.get(mainRef).pipe(
                  Effect.tap(() =>
                    !shouldRecover ? Deferred.succeed(handled, undefined) : Effect.void,
                  ),
                ),
                create: () => Effect.succeed(recovery),
              } as unknown as ElectronWindow.ElectronWindow["Service"]),
              Layer.succeed(DesktopUpdates.DesktopUpdates, {
                getState: Effect.succeed(updateState({ status: "disabled" })),
                check: () => Effect.die("unexpected update check"),
              } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
            ),
          ),
        );
        appListeners.get("browser-window-created")?.({}, main);
        if (started) yield* Deferred.await(remembered);
        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "Server failed before readiness",
          managedPolicy: false,
          output: "Failure details",
        });
        yield* Deferred.await(handled);
        expect(loaded.length).toBe(shouldRecover ? 1 : 0);
        if (shouldRecover) {
          const page = decodeURIComponent(loaded[0]!);
          expect(page).toContain("Failure details");
          expect(page).toContain("0.1.2");
          expect(page).toContain("just install");
          expect(page).not.toMatch(/download|releases|https?:|t8gnull/i);
          if (closeMain) yield* Ref.set(mainRef, Option.none());
          yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
          yield* Deferred.await(remembered);
          if (closeMain || !visible) {
            expect(closeCount).toBe(0);
            if (closeMain) {
              yield* Ref.set(mainRef, Option.some(main));
              mainVisible = false;
              appListeners.get("browser-window-created")?.({}, main);
            }
            mainListeners.get("ready-to-show")?.();
            expect(closeCount).toBe(0);
            mainVisible = true;
            const show = mainListeners.get("show");
            expect(show).toBeDefined();
            show!();
          }
          yield* Effect.promise(() => closed.promise);
          expect(closeCount).toBe(1);
        }
      }),
    ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect("shows the most recently prepared version and handles only local recovery actions", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const copied = yield* Deferred.make<string>();
      const quit = yield* Deferred.make<void>();
      const shown = yield* Deferred.make<string>();
      const options: Electron.BrowserWindowConstructorOptions[] = [];
      const actions: string[] = [];
      let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
      const recovery = {
        isDestroyed: () => false,
        loadURL: (url: string) => {
          Deferred.doneUnsafe(shown, Effect.succeed(decodeURIComponent(url)));
          return Promise.resolve();
        },
        once: () => {},
        webContents: {
          setWindowOpenHandler: () => {},
          on: (_event: string, listener: typeof navigate) => {
            navigate = listener;
          },
        },
      } as unknown as Electron.BrowserWindow;
      const offered = updateState({
        status: "downloaded",
        availableVersion: "0.1.4",
        downloadedVersion: "0.1.5",
      });
      const state = yield* DesktopState.DesktopState;
      yield* listen.pipe(
        Effect.provide(
          Layer.mergeAll(
            FileSystem.layerNoop({ readFileString: () => Effect.succeed("0.1.3") }),
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              appVersion: "0.1.3",
              stateDir: "/task/state",
              logDir: "/task/logs",
              path: { join: (...parts: string[]) => parts.join("/") },
            } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
            Layer.succeed(ElectronApp.ElectronApp, {
              on: () => Effect.void,
              quit: Deferred.succeed(quit, undefined),
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(ElectronShell.ElectronShell, {
              copyText: (text: string) => Deferred.succeed(copied, text),
              openExternal: () => Effect.sync(() => actions.push("open")),
            } as unknown as ElectronShell.ElectronShell["Service"]),
            Layer.succeed(ElectronTheme.ElectronTheme, {
              shouldUseDarkColors: Effect.succeed(false),
            } as ElectronTheme.ElectronTheme["Service"]),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Effect.succeedNone,
              create: (config: Electron.BrowserWindowConstructorOptions) =>
                Effect.sync(() => {
                  options.push(config);
                  return recovery;
                }),
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              getState: Effect.succeed(offered),
              check: () => Effect.sync(() => actions.push("check")),
              download: Effect.sync(() => actions.push("download")),
              installPrepared: () => Effect.sync(() => actions.push("install")),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          ),
        ),
      );
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "Server failed before readiness",
        managedPolicy: false,
        output: "Failure <details>",
      });
      const html = yield* Deferred.await(shown);
      expect(html).toContain("0.1.5");
      expect(html).not.toContain("0.1.4");
      expect(html).toContain("Failure &lt;details&gt;");
      expect(html).toContain('<span class="status" aria-hidden="true">!</span>');
      expect(html).toContain('<pre tabindex="0">');
      expect(html).toMatch(
        /pre:focus-visible::selection\s*\{[^}]*background: var\(--primary-ink\)/,
      );
      expect(html).toContain("just install");
      expect(options[0]).toMatchObject({
        hasShadow: false,
        backgroundColor: "#ffffff",
        webPreferences: {
          sandbox: true,
          nodeIntegration: false,
          contextIsolation: true,
          javascript: false,
        },
      });
      const links = Array.from(html.matchAll(/href="([^"]+)"/g), (match) => match[1]!);
      expect(links).toEqual(["about:blank#copy", "about:blank#quit"]);
      let prevented = 0;
      const event = {
        preventDefault: () => {
          prevented++;
        },
      };
      navigate!(event, "about:blank#update");
      navigate!(event, links[0]!);
      expect(yield* Deferred.await(copied)).toContain("Failure <details>");
      navigate!(event, links[1]!);
      yield* Deferred.await(quit);
      expect(prevented).toBe(3);
      expect(actions).toEqual([]);
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);
