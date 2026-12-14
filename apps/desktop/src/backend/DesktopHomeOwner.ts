// @effect-diagnostics nodeBuiltinImport:off - Probes the server's native SQLite ownership lock and loopback health endpoint.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeSqlite from "node:sqlite";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { m } from "../i18n/messages.ts";
import { BACKEND_QUIT_STOP_TIMEOUT } from "./DesktopBackendManager.ts";

// The fields of the server's `server-runtime.json` that identify the owner of a t8gnull home.
const HomeOwnerRuntimeState = Schema.Struct({
  pid: Schema.Int,
  port: Schema.Int,
  serviceManaged: Schema.optional(Schema.Boolean),
  serverVersion: Schema.optional(Schema.String),
});
export type HomeOwner = typeof HomeOwnerRuntimeState.Type;

export interface AttachableHomeOwner {
  readonly owner: HomeOwner;
  readonly httpBaseUrl: URL;
  readonly desktopBootstrapSecret: string;
}

const AttachSecretSchema = Schema.Struct({
  pid: Schema.Int,
  desktopBootstrapSecret: Schema.String,
});
const decodeAttachSecret = Schema.decodeUnknownOption(Schema.fromJsonString(AttachSecretSchema));

const decodeHomeOwner = Schema.decodeUnknownOption(Schema.fromJsonString(HomeOwnerRuntimeState));

/** Signal 0 only probes existence; EPERM still means alive. */
const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

/**
 * Whether a server holds the t8gnull home's ownership lock (an exclusive transaction on
 * `server-owner.sqlite`). A read-only read is refused with SQLITE_BUSY only while it is held.
 */
export const isHomeOwnershipLocked = Effect.fn("DesktopHomeOwner.isHomeOwnershipLocked")(
  function* () {
    const path = yield* Path.Path;
    const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
    const lockPath = path.join(stateDir, "server-owner.sqlite");
    return yield* Effect.sync(() => {
      try {
        const db = new NodeSqlite.DatabaseSync(lockPath, { readOnly: true });
        try {
          db.exec("PRAGMA busy_timeout = 0");
          db.prepare("SELECT count(*) FROM sqlite_master").get();
          return false;
        } finally {
          db.close();
        }
      } catch (cause) {
        // Anything but SQLITE_BUSY (a missing file included) leaves the decision to the backend.
        return cause instanceof Error && "errcode" in cause && cause.errcode === 5;
      }
    });
  },
);

// A quitting app's backend holds the lock until it exits, which can outlast the relaunch of an update.
const HOME_OWNERSHIP_RELEASE_GRACE = Duration.sum(BACKEND_QUIT_STOP_TIMEOUT, Duration.seconds(3));
const HOME_OWNERSHIP_RELEASE_POLL_INTERVAL = Duration.millis(250);
const DAEMON_ATTACH_PROBE_TIMEOUT_MS = 750;

/** Whether the ownership lock is free, or frees within the grace a shutting-down server needs. */
export const awaitHomeOwnershipRelease = Effect.fn("DesktopHomeOwner.awaitHomeOwnershipRelease")(
  function* () {
    while (yield* isHomeOwnershipLocked()) {
      yield* Effect.sleep(HOME_OWNERSHIP_RELEASE_POLL_INTERVAL);
    }
    return true;
  },
  Effect.timeoutOrElse({
    duration: HOME_OWNERSHIP_RELEASE_GRACE,
    orElse: () => Effect.succeed(false),
  }),
);

/** The live server recorded as owning the desktop's t8gnull home. Only call once the ownership lock is known held: a live PID alone may be reused. */
export const readLiveHomeOwner = Effect.fn("DesktopHomeOwner.readLiveHomeOwner")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
  const raw = yield* fs
    .readFileString(path.join(stateDir, "server-runtime.json"))
    .pipe(Effect.option);
  return Option.flatMap(raw, decodeHomeOwner).pipe(
    Option.filter((owner) => isProcessAlive(owner.pid)),
  );
});

/** Probes a live local daemon on loopback (`/.well-known/t3/environment`) to verify it is ready for attach. */
export const probeAttachableDaemon = (owner: HomeOwner): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    if (!Number.isInteger(owner.port) || owner.port <= 0 || owner.port > 65_535) {
      resume(Effect.succeed(false));
      return;
    }
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(ok));
    };
    const req = NodeHttp.get(
      {
        host: "127.0.0.1",
        port: owner.port,
        path: "/.well-known/t3/environment",
        timeout: DAEMON_ATTACH_PROBE_TIMEOUT_MS,
      },
      (res) => {
        if ((res.statusCode ?? 0) !== 200) {
          res.resume();
          finish(false);
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
              string,
              unknown
            >;
            finish(typeof parsed.environmentId === "string" && parsed.environmentId.length > 0);
          } catch {
            finish(false);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      finish(false);
    });
    req.on("error", () => finish(false));
    return Effect.sync(() => req.destroy());
  });

/**
 * Attach-or-spawn discovery: if a healthy local t8gnull daemon already holds this home's
 * ownership lock, has a valid PID-matched `desktop-attach-secret`, and responds on loopback,
 * returns its URL, PID, and bootstrap secret so t8gnull.app can attach immediately instead of
 * quitting with an error dialog.
 */
export const findAttachableHomeOwner = Effect.fn("DesktopHomeOwner.findAttachableHomeOwner")(
  function* () {
    const locked = yield* isHomeOwnershipLocked();
    if (!locked) return Option.none<AttachableHomeOwner>();
    const ownerOption = yield* readLiveHomeOwner();
    if (Option.isNone(ownerOption)) return Option.none<AttachableHomeOwner>();
    const owner = ownerOption.value;
    const path = yield* Path.Path;
    const { stateDir, platform } = yield* DesktopEnvironment.DesktopEnvironment;
    const attachSecretPath = path.join(stateDir, "desktop-attach-secret");
    // @effect-diagnostics-next-line effectTryWithoutCatch:off -- Falls back to undefined via orElseSucceed.
    const secretInfo = yield* Effect.try(() => {
      const noFollow = NodeFS.constants.O_NOFOLLOW ?? 0;
      const fd = NodeFS.openSync(attachSecretPath, NodeFS.constants.O_RDONLY | noFollow);
      try {
        const info = NodeFS.fstatSync(fd);
        const uidMatches =
          platform === "win32" ||
          typeof process.getuid !== "function" ||
          info.uid === process.getuid();
        if (
          !info.isFile() ||
          info.size > 16_384 ||
          !uidMatches ||
          (platform !== "win32" && (info.mode & 0o777) !== 0o600)
        ) {
          throw new Error("invalid-attach-secret-file");
        }
        return NodeFS.readFileSync(fd, "utf8");
      } finally {
        NodeFS.closeSync(fd);
      }
    }).pipe(Effect.option);
    const desktopBootstrapSecret = Option.flatMap(secretInfo, decodeAttachSecret).pipe(
      Option.filter(
        (entry) => entry.pid === owner.pid && /^[0-9a-f]{128}$/.test(entry.desktopBootstrapSecret),
      ),
      Option.map((entry) => entry.desktopBootstrapSecret),
    );
    if (Option.isNone(desktopBootstrapSecret)) return Option.none<AttachableHomeOwner>();
    const healthy = yield* probeAttachableDaemon(owner);
    if (!healthy) return Option.none<AttachableHomeOwner>();
    return Option.some<AttachableHomeOwner>({
      owner,
      httpBaseUrl: new URL(`http://127.0.0.1:${owner.port}`),
      desktopBootstrapSecret: desktopBootstrapSecret.value,
    });
  },
);

export const homeOwnedMessage = (owner: Option.Option<HomeOwner>): string =>
  Option.match(owner, {
    onNone: () =>
      m(
        msg(
          "Another local server, such as the background service, is using this data directory and did not respond to attach. Stop that server or run `t8gnull service uninstall --base-dir <dir>` and reopen the app. You can also set a separate T8GNULL_HOME.",
        ),
      ),
    onSome: (owner) => {
      const variables = {
        pid: String(owner.pid),
        port: String(owner.port),
        version: owner.serverVersion ?? "",
      };
      if (owner.serviceManaged) {
        return owner.serverVersion
          ? m(
              msg`The background service is using this data directory (PID ${{ pid: variables.pid }}, port ${{ port: variables.port }}, version ${{ version: variables.version }}) and could not be attached to. Stop it with \`t8gnull service uninstall\`, passing \`--base-dir\` with this home, and reopen the app. You can also set a separate T8GNULL_HOME.`,
            )
          : m(
              msg`The background service is using this data directory (PID ${{ pid: variables.pid }}, port ${{ port: variables.port }}) and could not be attached to. Stop it with \`t8gnull service uninstall\`, passing \`--base-dir\` with this home, and reopen the app. You can also set a separate T8GNULL_HOME.`,
            );
      }
      return owner.serverVersion
        ? m(
            msg`Another local server (for example \`t8gnull serve\`) is using this data directory (PID ${{ pid: variables.pid }}, port ${{ port: variables.port }}, version ${{ version: variables.version }}) and could not be attached to. Stop the server and reopen the app, or set a separate T8GNULL_HOME.`,
          )
        : m(
            msg`Another local server (for example \`t8gnull serve\`) is using this data directory (PID ${{ pid: variables.pid }}, port ${{ port: variables.port }}) and could not be attached to. Stop the server and reopen the app, or set a separate T8GNULL_HOME.`,
          );
    },
  });
