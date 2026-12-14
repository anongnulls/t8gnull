import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopClerk from "./DesktopClerk.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";

describe("DesktopClerk local deep-link routing", () => {
  it.effect(
    "queues early t8gnull://pair and t8gnull://new open-url events and routes second-instance links",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const appDataDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t8gnull-clerk-test-",
        });
        const listeners = new Map<string, Array<(...args: ReadonlyArray<unknown>) => void>>();
        const received: Array<string> = [];
        let revealed = 0;
        const revealedDeferred = yield* Deferred.make<void>();

        const path = yield* Path.Path;
        const profile = path.join(appDataDirectory, "t8gnull-v2");
        const paths: Record<string, string> = {};
        const fakeElectronApp = {
          setPath: (name: string, directory: string) => Effect.gen(function* () {
            assert.isTrue(yield* fs.exists(directory));
            paths[name] = directory;
          }),
          requestSingleInstanceLock: Effect.sync(() => {
            assert.deepEqual(paths, {
              userData: profile,
              sessionData: profile,
              logs: path.join(profile, "logs"),
              crashDumps: path.join(profile, "Crashpad"),
            });
            return true;
          }),
          quit: Effect.void,
          on: (event: string, listener: (...args: ReadonlyArray<unknown>) => void) =>
            Effect.sync(() => {
              const list = listeners.get(event) ?? [];
              list.push(listener);
              listeners.set(event, list);
            }),
        } as unknown as ElectronApp.ElectronApp["Service"];

        const fakeWindow = { id: 1 } as unknown as Electron.BrowserWindow;
        const fakeElectronWindow = {
          currentMainOrFirst: Effect.succeedSome(fakeWindow),
          reveal: () =>
            Effect.sync(() => {
              revealed += 1;
            }).pipe(Effect.andThen(Deferred.succeed(revealedDeferred, undefined)), Effect.asVoid),
        } as unknown as ElectronWindow.ElectronWindow["Service"];

        const fakeWebLinks = DesktopWebLinks.DesktopWebLinks.of({
          receive: (url) =>
            Effect.sync(() => {
              received.push(url);
            }),
          setRendererReady: () => Effect.void,
        });

        const clerk = yield* DesktopClerk.make.pipe(
          Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
            appDataDirectory,
            isDevelopment: false,
            platform: "darwin",
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
          Effect.provideService(ElectronApp.ElectronApp, fakeElectronApp),
        );

        // Emit an early t8gnull://pair open-url before configure() runs.
        const pairUrl =
          "t8gnull://pair?pairingUrl=http%3A%2F%2F127.0.0.1%3A3773%2Fpair%23token%3DABC123";
        let prevented = false;
        for (const fn of listeners.get("open-url") ?? []) {
          fn(
            {
              preventDefault: () => {
                prevented = true;
              },
            },
            pairUrl,
          );
        }
        assert.isTrue(prevented);

        yield* clerk.configure.pipe(
          Effect.provideService(ElectronApp.ElectronApp, fakeElectronApp),
          Effect.provideService(ElectronWindow.ElectronWindow, fakeElectronWindow),
          Effect.provideService(DesktopWebLinks.DesktopWebLinks, fakeWebLinks),
          Effect.provideService(HostProcess.Arguments, ["t8gnull"]),
        );

        // Post-configure open-url with t8gnull://new and unsupported scheme.
        for (const fn of listeners.get("open-url") ?? []) {
          fn({ preventDefault: () => {} }, "t8gnull://new?prompt=hello");
          fn({ preventDefault: () => {} }, "t8gnull://app/index.html");
        }

        // Second instance with app link routes the link; second instance without reveals main window.
        for (const fn of listeners.get("second-instance") ?? []) {
          fn({}, ["t8gnull", "t8gnull-dev://threads/env-1/t-1"]);
          fn({}, ["t8gnull"]);
        }

        // Wait deterministically for the final second-instance reveal to complete.
        yield* Deferred.await(revealedDeferred);

        assert.deepStrictEqual(received, [
          pairUrl,
          "t8gnull://new?prompt=hello",
          "t8gnull-dev://threads/env-1/t-1",
        ]);
        assert.strictEqual(revealed, 1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
