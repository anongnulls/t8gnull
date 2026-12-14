// @effect-diagnostics-next-line nodeBuiltinImport:off -- Local loopback HTTP test server.
import * as NodeHttp from "node:http";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopHomeOwner from "./DesktopHomeOwner.ts";

const withTempHome = <A, E>(
  run: (
    userdata: string,
  ) => Effect.Effect<
    A,
    E,
    DesktopEnvironment.DesktopEnvironment | FileSystem.FileSystem | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-home-owner-" });
    yield* fs.makeDirectory(`${home}/userdata`, { recursive: true });
    return yield* run(`${home}/userdata`).pipe(
      Effect.provide(
        DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory: home,
          platform: "linux",
          processArch: "x64",
          appVersion: "0.0.0",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T8GNULL_HOME: home })),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

describe("DesktopHomeOwner.awaitHomeOwnershipRelease", () => {
  it.effect("waits for a shutting-down owner to release the lock, then gives up", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        assert.isTrue(yield* DesktopHomeOwner.awaitHomeOwnershipRelease());

        const lock = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        lock.exec("BEGIN EXCLUSIVE;");
        const released = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeOwnershipRelease());
        yield* TestClock.adjust("5 seconds");
        lock.close();
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* Fiber.join(released));

        const held = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        held.exec("BEGIN EXCLUSIVE;");
        const owned = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeOwnershipRelease());
        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* Fiber.join(owned));
        held.close();
      }),
    ),
  );
});

describe("DesktopHomeOwner.findAttachableHomeOwner (attach-or-spawn)", () => {
  it.effect("discovers and probes an already-running healthy local daemon on loopback", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // Start a minimal loopback server mimicking /.well-known/t3/environment
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ srv: NodeHttp.Server; port: number }>((resolve) => {
                const srv = NodeHttp.createServer((req, res) => {
                  if (req.url === "/.well-known/t3/environment") {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify({ environmentId: "env-local-daemon" }));
                    return;
                  }
                  res.writeHead(404);
                  res.end();
                });
                srv.listen(0, "127.0.0.1", () => {
                  const addr = srv.address();
                  resolve({ srv, port: typeof addr === "object" && addr ? addr.port : 0 });
                });
              }),
          ),
          ({ srv }) => Effect.promise(() => new Promise<void>((r) => srv.close(() => r()))),
        );

        // Unlocked -> None
        assert.isTrue(Option.isNone(yield* DesktopHomeOwner.findAttachableHomeOwner()));

        // Hold lock + write server-runtime.json with live PID and healthy port
        const lock = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        lock.exec("BEGIN EXCLUSIVE;");
        try {
          yield* fs.writeFileString(
            `${userdata}/server-runtime.json`,
            JSON.stringify({
              pid: process.pid,
              port: server.port,
              serverVersion: "0.1.15-t8gnull.1",
            }),
          );

          const writeAttachSecret = (payload: string, mode = 0o600) =>
            fs
              .writeFileString(`${userdata}/desktop-attach-secret`, payload, { mode })
              .pipe(Effect.andThen(fs.chmod(`${userdata}/desktop-attach-secret`, mode)));

          // Missing desktop-attach-secret -> None (never attach without a verified secret)
          assert.isTrue(Option.isNone(yield* DesktopHomeOwner.findAttachableHomeOwner()));

          // Permissive (0644) desktop-attach-secret -> None on POSIX (must be owner-only 0600)
          yield* writeAttachSecret(
            JSON.stringify({
              pid: process.pid,
              desktopBootstrapSecret: "a".repeat(128),
            }),
            0o644,
          );
          assert.isTrue(Option.isNone(yield* DesktopHomeOwner.findAttachableHomeOwner()));

          // Older or incomplete runtime records are not usable for a handoff.
          yield* writeAttachSecret(
            JSON.stringify({pid: process.pid, desktopBootstrapSecret: "a".repeat(64)}),
            0o600,
          );
          assert.isTrue(Option.isNone(yield* DesktopHomeOwner.findAttachableHomeOwner()));

          // Valid owner-only 0600 PID-matched desktop-attach-secret -> Some(attachable)
          yield* writeAttachSecret(
            JSON.stringify({
              pid: process.pid,
              desktopBootstrapSecret: "a".repeat(128),
            }),
            0o600,
          );
          const found = yield* DesktopHomeOwner.findAttachableHomeOwner();
          assert.isTrue(Option.isSome(found));
          if (Option.isSome(found)) {
            assert.strictEqual(found.value.owner.pid, process.pid);
            assert.strictEqual(found.value.owner.port, server.port);
            assert.strictEqual(found.value.httpBaseUrl.href, `http://127.0.0.1:${server.port}/`);
            assert.strictEqual(found.value.desktopBootstrapSecret, "a".repeat(128));
          }

          // Stale/mismatched PID in desktop-attach-secret -> None
          yield* writeAttachSecret(
            JSON.stringify({
              pid: process.pid + 999999,
              desktopBootstrapSecret: "b".repeat(128),
            }),
          );
          assert.isTrue(Option.isNone(yield* DesktopHomeOwner.findAttachableHomeOwner()));

          // Empty or whitespace-only desktopBootstrapSecret -> None
          yield* writeAttachSecret(
            JSON.stringify({
              pid: process.pid,
              desktopBootstrapSecret: "",
            }),
          );
          assert.isTrue(Option.isNone(yield* DesktopHomeOwner.findAttachableHomeOwner()));

          yield* writeAttachSecret(
            JSON.stringify({
              pid: process.pid,
              desktopBootstrapSecret: "   \t\n ",
            }),
          );
          assert.isTrue(Option.isNone(yield* DesktopHomeOwner.findAttachableHomeOwner()));

          // Symlink desktop-attach-secret -> None (must be a regular file)
          yield* fs.writeFileString(
            `${userdata}/real-attach-secret`,
            JSON.stringify({
              pid: process.pid,
              desktopBootstrapSecret: "c".repeat(128),
            }),
            { mode: 0o600 },
          );
          yield* fs.chmod(`${userdata}/real-attach-secret`, 0o600);
          yield* fs.remove(`${userdata}/desktop-attach-secret`);
          yield* fs.symlink(`${userdata}/real-attach-secret`, `${userdata}/desktop-attach-secret`);
          assert.isTrue(Option.isNone(yield* DesktopHomeOwner.findAttachableHomeOwner()));
          yield* fs.remove(`${userdata}/desktop-attach-secret`);

          // Restore valid secret, then test unresponsive port -> None
          yield* writeAttachSecret(
            JSON.stringify({
              pid: process.pid,
              desktopBootstrapSecret: "a".repeat(128),
            }),
          );
          yield* fs.writeFileString(
            `${userdata}/server-runtime.json`,
            JSON.stringify({ pid: process.pid, port: 1 }),
          );
          assert.isTrue(Option.isNone(yield* DesktopHomeOwner.findAttachableHomeOwner()));
        } finally {
          lock.close();
        }
      }).pipe(Effect.scoped),
    ),
  );
});
