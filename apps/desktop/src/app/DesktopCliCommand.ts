// @effect-diagnostics-next-line nodeBuiltinImport:off -- FileSystem.access has no execute check.
import * as NodeFSP from "node:fs/promises";

import type { DesktopCliCommandState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { pathSetup, readUserLoginShell } from "@t3tools/shared/shell";

import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

export class DesktopCliCommandError extends Schema.TaggedError<DesktopCliCommandError>()(
  "DesktopCliCommandError",
  { message: Schema.String },
) {}

const SourceCliPackageJson = Schema.fromJsonString(
  Schema.Struct({
    bin: Schema.optionalKey(
      Schema.Struct({
        t8gnull: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);
const decodeSourceCliPackageJson = Schema.decodeUnknownOption(SourceCliPackageJson);

const userCandidates = (home: string) => [`${home}/.local/bin`, `${home}/bin`];

// Older builds also linked into these macOS folders. Such a link is found, updated in place, and
// removed, but no new link goes there.
const knownLocations = (home: string, platform: NodeJS.Platform) =>
  platform === "darwin"
    ? [...userCandidates(home), "/opt/homebrew/bin", "/usr/local/bin"]
    : userCandidates(home);

const pathEntries = (value: string | undefined, separator: string) =>
  (value ?? "").split(separator).filter((entry) => entry.length > 0);

const sameWindowsPath = (left: string, right: string) =>
  left.replace(/[\\/]+$/, "").toLowerCase() === right.replace(/[\\/]+$/, "").toLowerCase();

// Preserve REG_EXPAND_SZ and %VAR% expansion; notify Explorer with WM_SETTINGCHANGE.
// Failed reads must exit nonzero to prevent replacing PATH wholesale.
const WINDOWS_USER_PATH_SCRIPT = `
$ErrorActionPreference = 'Stop'
if ($env:T8GNULL_SET -eq '1') {
  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
  $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
  if ($key.GetValueNames() -contains 'Path' -and $key.GetValueKind('Path') -eq 'String') {
    $kind = [Microsoft.Win32.RegistryValueKind]::String
  }
  $key.SetValue('Path', $env:T8GNULL_PATH, $kind)
  Add-Type -Namespace T8gnull -Name Env -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern System.IntPtr SendMessageTimeout(System.IntPtr hWnd, uint Msg, System.UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out System.UIntPtr lpdwResult);'
  $result = [System.UIntPtr]::Zero
  [void][T8gnull.Env]::SendMessageTimeout([System.IntPtr]0xffff, 0x1A, [System.UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)
} else {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
  $value = if ($key) { $key.GetValue('Path', '', 'DoNotExpandEnvironmentNames') } else { '' }
  [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$value)))
}
`;

export class DesktopCliCommand extends Context.Service<
  DesktopCliCommand,
  {
    readonly state: Effect.Effect<DesktopCliCommandState>;
    readonly install: Effect.Effect<DesktopCliCommandState, DesktopCliCommandError>;
    readonly uninstall: Effect.Effect<DesktopCliCommandState, DesktopCliCommandError>;
    /** Adds the installed command's folder to PATH in the user's shell startup file. */
    readonly addToPath: Effect.Effect<DesktopCliCommandState, DesktopCliCommandError>;
  }
>()("@t3tools/desktop/app/DesktopCliCommand") {}

export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Read the live env: shell discovery patches PATH after startup, and Windows variable
  // names are case-insensitive only on process.env, not on Config's copy of it.
  const env = yield* HostProcess.Environment;
  const path = environment.path;
  const windows = environment.platform === "win32";
  const launcher = DesktopCliShim.launcherPath(environment);
  const binDirectory = path.dirname(launcher);
  const ownedPathMarker = path.join(environment.stateDir, "cli-command-path-entry");
  // Written before PATH changes, so a retry can claim an entry whose record failed.
  const pendingPathMarker = path.join(environment.stateDir, "cli-command-path-entry-pending");
  const linkMarker = path.join(environment.stateDir, "cli-command-link");
  const addedToPath = yield* Ref.make<string | undefined>(undefined);

  const fail = (message: string) => new DesktopCliCommandError({ message });
  const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false));
  const writableDirectory = (directory: string) =>
    fs.access(directory, { writable: true }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const isOurLink = Effect.fn("DesktopCliCommand.isOurLink")(
    function* (link: string) {
      yield* fs.readLink(link);
      // The launcher is a few KB; never read a large binary another `t8gnull` links to.
      const info = yield* fs.stat(link);
      if (info.type !== "File" || Number(info.size) > 16_384) return false;
      const content = yield* fs.readFileString(link);
      return content.includes(DesktopCliShim.MARKER);
    },
    Effect.orElseSucceed(() => false),
  );

  // A source-built `just install` symlink into apps/server/dist/bin.mjs belongs to t8gnull and
  // can be replaced cleanly in place by Install, while uninstall stays restricted to isOurLink.
  const isSourceCliLink = Effect.fn("DesktopCliCommand.isSourceCliLink")(
    function* (link: string) {
      yield* fs.readLink(link);
      const resolved = yield* fs.realPath(link);
      const expectedSuffix = `${path.sep}apps${path.sep}server${path.sep}dist${path.sep}bin.mjs`;
      if (!resolved.endsWith(expectedSuffix)) return false;
      const packageJsonPath = path.join(path.dirname(resolved), "..", "package.json");
      const info = yield* fs.stat(packageJsonPath);
      if (info.type !== "File" || Number(info.size) > 16_384) return false;
      const content = yield* fs.readFileString(packageJsonPath);
      return Option.exists(
        decodeSourceCliPackageJson(content),
        (parsed) => parsed.bin?.t8gnull === "./dist/bin.mjs",
      );
    },
    Effect.orElseSucceed(() => false),
  );

  const isReplaceableCliLink = (link: string) =>
    isOurLink(link).pipe(
      Effect.flatMap((ours) => (ours ? Effect.succeed(true) : isSourceCliLink(link))),
    );

  // PATH can reach the regular launcher directly; removal still requires isOurLink.
  const runsOurLauncher = Effect.fn("DesktopCliCommand.runsOurLauncher")(
    // Another profile's link is marked too, so compare where it leads, not the marker alone.
    function* (candidate: string) {
      const [resolved, ours] = yield* Effect.all([fs.realPath(candidate), fs.realPath(launcher)]);
      if (resolved !== ours) return false;
      const info = yield* fs.stat(candidate);
      if (info.type !== "File" || Number(info.size) > 16_384) return false;
      return (yield* fs.readFileString(candidate)).includes(DesktopCliShim.MARKER);
    },
    Effect.orElseSucceed(() => false),
  );

  const powershell = (overrides: Record<string, string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = env.SystemRoot ?? env.WINDIR;
        const handle = yield* spawner.spawn(
          ChildProcess.make(
            root ? `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : "powershell.exe",
            ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_USER_PATH_SCRIPT],
            { stdin: "ignore", stderr: "ignore", env: overrides, extendEnv: true },
          ),
        );
        const [stdout, exitCode] = yield* Effect.all(
          [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
          { concurrency: "unbounded" },
        );
        if (exitCode !== 0) return yield* Effect.fail(`powershell exited with ${exitCode}`);
        return stdout;
      }),
    );
  // Explicit, so an inherited T8GNULL_SET=1 can never turn a read into a PATH write.
  const readUserPath = powershell({ T8GNULL_SET: "0" }).pipe(
    Effect.map((encoded) => Buffer.from(encoded.trim(), "base64").toString("utf8")),
    Effect.mapError(() => fail("Could not read your PATH, so it was left unchanged.")),
  );
  const writeUserPath = (value: string) =>
    powershell({ T8GNULL_SET: "1", T8GNULL_PATH: value }).pipe(
      Effect.asVoid,
      Effect.mapError(() => fail("Could not update your PATH.")),
    );

  const isExecutableFile = Effect.fn("DesktopCliCommand.isExecutableFile")(
    function* (target: string) {
      if ((yield* fs.stat(target)).type !== "File") return false;
      yield* Effect.tryPromise({
        try: () => NodeFSP.access(target, NodeFSP.constants.X_OK),
        catch: () => fail(`${target} is not executable.`),
      });
      return true;
    },
    Effect.orElseSucceed(() => false),
  );

  const firstOnPath = Effect.gen(function* () {
    for (const directory of pathEntries(env.PATH, ":")) {
      const candidate = path.join(directory, "t8gnull");
      if (yield* isExecutableFile(candidate)) return Option.some(candidate);
    }
    return Option.none<string>();
  });

  const foreignFirstOnPath = Effect.gen(function* () {
    if (windows) return Option.none<string>();
    const first = yield* firstOnPath;
    if (Option.isNone(first) || (yield* runsOurLauncher(first.value))) return Option.none<string>();
    return first;
  });

  /** A link to this home's launcher; another home's link is marked too. */
  const leadsHere = (link: string) =>
    fs.readLink(link).pipe(
      Effect.map((target) => target === launcher),
      Effect.orElseSucceed(() => false),
    );

  // Passive settings and error views must not search a user's bin folders or shell files.
  // Only an explicit installation authorizes checking the link recorded in this profile.
  const recordedInstall = Effect.gen(function* () {
    if (windows) {
      if (!(yield* exists(ownedPathMarker))) return Option.none<string>();
      const entries = pathEntries(yield* readUserPath, ";");
      return entries.some((entry) => sameWindowsPath(entry, binDirectory))
        ? Option.some(launcher)
        : Option.none<string>();
    }
    const recorded = yield* fs.readFileString(linkMarker).pipe(Effect.option);
    if (Option.isNone(recorded)) return Option.none<string>();
    const allowed = knownLocations(environment.homeDirectory, environment.platform).some(
      (directory) => path.join(directory, "t8gnull") === recorded.value,
    );
    return allowed && (yield* leadsHere(recorded.value)) && (yield* isOurLink(recorded.value))
      ? recorded
      : Option.none<string>();
  });

  const findLinkForInstall = Effect.gen(function* () {
    for (const directory of knownLocations(environment.homeDirectory, environment.platform)) {
      const link = path.join(directory, "t8gnull");
      if (yield* isReplaceableCliLink(link)) return Option.some(link);
    }
    return Option.none<string>();
  });

  const startupLine = (installedPath: string) => {
    const setup = pathSetup({
      directory: path.dirname(installedPath),
      home: environment.homeDirectory,
      // A Finder or desktop launch may not set SHELL.
      shell: env.SHELL || readUserLoginShell(),
      platform: environment.platform,
      configHome: env.XDG_CONFIG_HOME,
      zdotdir: env.ZDOTDIR,
    });
    if (setup === undefined) return undefined;
    const file = setup.file.startsWith("~/")
      ? path.join(environment.homeDirectory, setup.file.slice(2))
      : setup.file;
    return { ...setup, path: file };
  };
  const hasLine = (setup: { readonly path: string; readonly line: string }) =>
    fs.readFileString(setup.path).pipe(
      Effect.map((content) => content.split("\n").some((line) => line.trim() === setup.line)),
      Effect.orElseSucceed(() => false),
    );

  const folderOnPath = (link: string) =>
    Effect.sync(() =>
      pathEntries(env.PATH, ":").some((entry) => entry.replace(/\/+$/, "") === path.dirname(link)),
    );

  const state: DesktopCliCommand["Service"]["state"] = Effect.gen(function* () {
    if (!environment.isPackaged) {
      return { supported: false, installedPath: null, onPath: false, launcherPath: null } as const;
    }
    const launcherPath = (yield* exists(launcher)) ? launcher : null;
    const installed = yield* recordedInstall;
    // Before installation we can confirm precedence only when the private launcher runs first.
    const firstDirectory = pathEntries(env.PATH, ":")[0];
    const direct =
      firstDirectory !== undefined && path.join(firstDirectory, "t8gnull") === launcher;
    const first = windows
      ? Option.none<string>()
      : Option.isSome(installed)
        ? yield* firstOnPath
        : direct && (yield* isExecutableFile(launcher))
          ? Option.some(launcher)
          : Option.none<string>();
    const onPath = windows
      ? Option.isSome(installed)
      : Option.isSome(first) && (yield* runsOurLauncher(first.value));
    const shadowedBy = onPath ? Option.none<string>() : first;
    const shadow = Option.isSome(shadowedBy) ? { shadowedBy: shadowedBy.value } : {};
    // Appending a missing folder cannot displace an existing command earlier on PATH.
    const setup =
      onPath ||
      Option.isSome(shadowedBy) ||
      Option.isNone(installed) ||
      (yield* folderOnPath(installed.value))
        ? undefined
        : startupLine(installed.value);
    return {
      supported: true,
      installedPath: Option.getOrNull(installed),
      onPath,
      launcherPath,
      ...shadow,
      ...(setup === undefined
        ? {}
        : { pathSetup: { file: setup.file, added: (yield* Ref.get(addedToPath)) === setup.path } }),
    };
  }).pipe(
    Effect.orElseSucceed(() => ({
      supported: false,
      installedPath: null,
      onPath: false,
      launcherPath: null,
    })),
  );

  const ensureLauncher = DesktopCliShim.install.pipe(
    Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(fail(`Could not set up the t8gnull launcher at ${launcher}.`)),
        onSome: () => Effect.void,
      }),
    ),
  );

  const recordLink = (link: string) =>
    fs.writeFileString(linkMarker, link).pipe(
      Effect.mapError(() => fail(`Could not record the command link at ${link}.`)),
      Effect.andThen(state),
    );

  const install: DesktopCliCommand["Service"]["install"] = Effect.gen(function* () {
    if (!environment.isPackaged) {
      return yield* fail("The t8gnull command needs an installed app.");
    }
    yield* ensureLauncher;
    if (windows) {
      // PATH would split the folder at the `;`, leaving two wrong entries behind.
      if (binDirectory.includes(";")) {
        return yield* fail(
          `t8gnull cannot put ${binDirectory} on PATH because it has a ";". Run ${launcher} directly.`,
        );
      }
      const entries = pathEntries(yield* readUserPath, ";");
      const present = entries.some((entry) => sameWindowsPath(entry, binDirectory));
      if (!present) {
        yield* fs
          .writeFileString(pendingPathMarker, `${binDirectory}\n`)
          .pipe(
            Effect.mapError(() =>
              fail("Could not record t8gnull on your PATH, so it was left unchanged."),
            ),
          );
        // PowerShell can fail after setting PATH (e.g. on the change notification), so the pending
        // record is dropped only when the entry did not land.
        yield* writeUserPath([...entries, binDirectory].join(";")).pipe(
          Effect.tapError(() =>
            readUserPath.pipe(
              Effect.map((value) =>
                pathEntries(value, ";").some((entry) => sameWindowsPath(entry, binDirectory)),
              ),
              Effect.orElseSucceed(() => false),
              Effect.flatMap((landed) =>
                landed ? Effect.void : fs.remove(pendingPathMarker).pipe(Effect.ignore),
              ),
            ),
          ),
        );
      }
      // An entry already present is ours only if an earlier install began adding it.
      if (!present || (!(yield* exists(ownedPathMarker)) && (yield* exists(pendingPathMarker)))) {
        yield* fs
          .writeFileString(ownedPathMarker, `${binDirectory}\n`)
          .pipe(Effect.mapError(() => fail("Added t8gnull to your PATH but could not record it.")));
        yield* fs.remove(pendingPathMarker).pipe(Effect.ignore);
      }
      return yield* state;
    }
    const candidates = userCandidates(environment.homeDirectory);
    const replaced = Option.getOrUndefined(yield* findLinkForInstall);
    if (replaced !== undefined) {
      const target = yield* fs.readLink(replaced).pipe(Effect.option);
      if (Option.getOrUndefined(target) === launcher) return yield* recordLink(replaced);
    }
    const shadowedBy = yield* foreignFirstOnPath;
    // Our own link into another t8gnull home runs first too; it is the one this install updates.
    if (Option.isSome(shadowedBy) && shadowedBy.value !== replaced) {
      return yield* fail(
        `Another t8gnull at ${shadowedBy.value} runs first in a new terminal. Remove it, or run the launcher directly at ${launcher}.`,
      );
    }
    // An old link of ours is updated where it is, so a t8gnull that works now keeps working. It is
    // removed only once a new link exists elsewhere.
    const onPath = pathEntries(env.PATH, ":").map((entry) => entry.replace(/\/+$/, ""));
    for (const directory of new Set([
      ...(replaced === undefined ? [] : [path.dirname(replaced)]),
      ...candidates.filter((candidate) => onPath.includes(candidate)),
      ...candidates.filter((candidate) => !onPath.includes(candidate)),
    ])) {
      const link = path.join(directory, "t8gnull");
      const created = (yield* exists(directory))
        ? yield* writableDirectory(directory)
        : yield* fs.makeDirectory(directory, { recursive: true }).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
      if (!created) continue;
      // Our own link is swapped in place; anything else there makes symlink fail and stays.
      const staging = `${link}.${yield* Random.nextIntBetween(0, 0xffffff)}.tmp`;
      const linked = yield* (
        link === replaced
          ? fs
              .symlink(launcher, staging)
              .pipe(
                Effect.andThen(
                  fs
                    .rename(staging, link)
                    .pipe(Effect.tapError(() => fs.remove(staging).pipe(Effect.ignore))),
                ),
              )
          : fs.symlink(launcher, link)
      ).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!linked) continue;
      if (replaced !== undefined && replaced !== link) {
        yield* fs.remove(replaced).pipe(Effect.ignore);
      }
      return yield* recordLink(link);
    }
    return yield* fail(
      `Another t8gnull command is already in ~/.local/bin and ~/bin, or neither is writable. Run the launcher directly at ${launcher}.`,
    );
  }).pipe(Effect.withSpan("desktop.cliCommand.install"));

  const uninstall: DesktopCliCommand["Service"]["uninstall"] = Effect.gen(function* () {
    if (windows) {
      if (yield* exists(ownedPathMarker)) {
        const entries = pathEntries(yield* readUserPath, ";");
        const kept = entries.filter((entry) => !sameWindowsPath(entry, binDirectory));
        if (kept.length !== entries.length) yield* writeUserPath(kept.join(";"));
        yield* fs.remove(ownedPathMarker).pipe(Effect.ignore);
      }
      yield* fs.remove(pendingPathMarker).pipe(Effect.ignore);
      return yield* state;
    }
    for (const directory of knownLocations(environment.homeDirectory, environment.platform)) {
      const link = path.join(directory, "t8gnull");
      if ((yield* leadsHere(link)) && (yield* isOurLink(link))) {
        yield* fs.remove(link).pipe(Effect.mapError(() => fail(`Could not remove ${link}.`)));
      }
    }
    yield* fs.remove(linkMarker).pipe(Effect.ignore);
    yield* Ref.set(addedToPath, undefined);
    return yield* state;
  }).pipe(Effect.withSpan("desktop.cliCommand.uninstall"));

  // One at a time, so Settings and onboarding cannot both append the line.
  const addToPathPermit = yield* Semaphore.make(1);
  const addToPath: DesktopCliCommand["Service"]["addToPath"] = Effect.gen(function* () {
    const installed = yield* recordedInstall;
    if (Option.isNone(installed) || !(yield* leadsHere(installed.value))) {
      return yield* fail("Install the t8gnull command first.");
    }
    const setup = startupLine(installed.value);
    if (setup === undefined) {
      return yield* fail("t8gnull cannot add t8gnull to this shell's PATH.");
    }
    const shadowedBy = yield* foreignFirstOnPath;
    if (Option.isSome(shadowedBy)) {
      return yield* fail(
        `Another t8gnull at ${shadowedBy.value} runs first; t8gnull leaves it in place.`,
      );
    }
    if (yield* folderOnPath(installed.value)) return yield* state;
    if (!(yield* hasLine(setup))) {
      yield* fs.makeDirectory(path.dirname(setup.path), { recursive: true }).pipe(
        Effect.andThen(
          fs.writeFileString(setup.path, `\n# Added by t8gnull\n${setup.line}\n`, { flag: "a" }),
        ),
        Effect.mapError(() => fail(`Could not add t8gnull to ${setup.file}.`)),
      );
    }
    yield* Ref.set(addedToPath, setup.path);
    return yield* state;
  }).pipe(addToPathPermit.withPermits(1), Effect.withSpan("desktop.cliCommand.addToPath"));

  return DesktopCliCommand.of({ state, install, uninstall, addToPath });
});

export const layer = Layer.effect(DesktopCliCommand, make);
