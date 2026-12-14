import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const environmentFor = (
  path: Path.Path,
  input: { home: string; baseDir: string; platform?: NodeJS.Platform; isPackaged?: boolean },
) =>
  DesktopEnvironment.DesktopEnvironment.of({
    path,
    platform: input.platform ?? "linux",
    isPackaged: input.isPackaged ?? true,
    homeDirectory: input.home,
    baseDir: input.baseDir,
    stateDir: path.join(input.baseDir, "userdata"),
    desktopSettingsPath: path.join(input.baseDir, "userdata", "desktop-settings.json"),
    serverRoot: "/opt/t8gnull/resources/app.asar",
    appImagePath: Option.none(),
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

const commandIn = (
  input: {
    home: string;
    baseDir?: string;
    platform?: NodeJS.Platform;
    isPackaged?: boolean;
    env?: NodeJS.ProcessEnv;
  },
  spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"],
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const baseDir = input.baseDir ?? path.join(input.home, ".t8gnull");
    yield* fs.makeDirectory(path.join(baseDir, "userdata"), { recursive: true });
    const make = DesktopCliCommand.make.pipe(
      Effect.provideService(
        DesktopEnvironment.DesktopEnvironment,
        environmentFor(path, { ...input, baseDir }),
      ),
      Effect.provideService(HostProcess.Environment, input.env ?? { PATH: "", SHELL: "/bin/zsh" }),
    );
    return yield* spawner
      ? make.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
      : make;
  });

/** `inherited` stands in for the app's own environment, which `extendEnv` passes on. */
const fakePowerShell = (initial: string, inherited: Record<string, string> = {}) => {
  const registry = {
    path: initial,
    failReads: false,
    failAfterWrite: false,
    failWrites: false,
    reads: 0,
    writes: 0,
  };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const { options } = command as unknown as {
        readonly options: { readonly env?: Record<string, string>; readonly extendEnv?: boolean };
      };
      const env = { ...(options.extendEnv ? inherited : {}), ...options.env };
      let exitCode = 0;
      let stdout = "";
      if (env.T8GNULL_SET !== "1") registry.reads += 1;
      if (env.T8GNULL_SET === "1" && registry.failWrites) {
        exitCode = 1;
        registry.failReads = true;
      } else if (env.T8GNULL_SET === "1") {
        registry.path = env.T8GNULL_PATH ?? "";
        registry.writes += 1;
        if (registry.failAfterWrite) exitCode = 1;
      } else if (registry.failReads) {
        exitCode = 1;
      } else {
        stdout = Buffer.from(registry.path, "utf8").toString("base64");
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(exitCode),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { registry, spawner };
};

it.layer(NodeServices.layer)("DesktopCliCommand", (it) => {
  it.effect("keeps fresh and returning launches out of the shell until Install is requested", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const bin = path.join(home, ".local", "bin");
      const shellFile = path.join(home, ".zshrc");
      yield* fs.writeFileString(shellFile, "# user settings");
      const env = { PATH: bin, SHELL: "/bin/zsh" };
      const accesses: string[] = [];
      const fileSystem: FileSystem.FileSystem = {
        ...fs,
        stat: (target) => {
          accesses.push(target);
          return fs.stat(target);
        },
        readLink: (target) => {
          accesses.push(target);
          return fs.readLink(target);
        },
        readFileString: (target, encoding) => {
          accesses.push(target);
          return fs.readFileString(target, encoding);
        },
      };
      for (const platform of ["linux", "darwin"] as const) {
        const baseDir = path.join(home, platform);
        for (const _launch of ["fresh", "returning"]) {
          const command = yield* commandIn({ home, env, baseDir, platform }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          );
          expect((yield* command.state).installedPath).toBeNull();
          expect(yield* fs.exists(bin)).toBe(false);
          expect(yield* fs.exists(path.join(home, "bin"))).toBe(false);
          expect(yield* fs.readFileString(shellFile)).toBe("# user settings");
          expect(accesses.every((target) => target.startsWith(baseDir + path.sep))).toBe(true);
          accesses.length = 0;
        }
      }

      const win = fakePowerShell("C:\\tools");
      const windows = yield* commandIn({ home, platform: "win32" }, win.spawner);
      expect((yield* windows.state).installedPath).toBeNull();
      expect(win.registry).toMatchObject({ reads: 0, writes: 0, path: "C:\\tools" });

      const first = yield* commandIn({ home, env });
      const link = path.join(bin, "t8gnull");
      expect(yield* first.install).toMatchObject({ installedPath: link, onPath: true });
      const returning = yield* commandIn({ home, env });
      expect(yield* returning.state).toMatchObject({ installedPath: link, onPath: true });
      expect(yield* fs.readFileString(shellFile)).toBe("# user settings");

      const otherProfile = yield* commandIn({ home, baseDir: path.join(home, "other"), env });
      expect((yield* otherProfile.state).installedPath).toBeNull();
      yield* otherProfile.uninstall;
      expect((yield* returning.state).installedPath).toBe(link);
      yield* returning.uninstall;
      expect(yield* fs.exists(link)).toBe(false);
    }),
  );

  it.effect("links the launcher onto PATH and removes only that link", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const command = yield* commandIn({ home, env });
      const link = path.join(home, ".local", "bin", "t8gnull");

      expect(yield* command.state).toEqual({
        supported: true,
        installedPath: null,
        onPath: false,
        launcherPath: null,
      });
      expect(yield* fs.exists(path.dirname(link))).toBe(false);
      const installed = yield* command.install;
      expect(installed.installedPath).toBe(link);
      expect(installed.launcherPath).toBe(path.join(home, ".t8gnull", "bin", "t8gnull"));
      expect(installed.pathSetup).toEqual({ file: "~/.zshrc", added: false });
      expect(yield* fs.readLink(link)).toBe(path.join(home, ".t8gnull", "bin", "t8gnull"));
      expect((yield* command.install).installedPath).toBe(link);

      // Add to PATH appends one line, once, and keeps a final line with no newline intact.
      const zshrc = path.join(home, ".zshrc");
      yield* fs.writeFileString(zshrc, "# mine");
      // A folder already on PATH needs nothing.
      env.PATH = path.join(home, ".local", "bin");
      yield* command.addToPath;
      expect(yield* fs.readFileString(zshrc)).toBe("# mine");
      env.PATH = "";
      expect((yield* command.state).pathSetup).toEqual({ file: "~/.zshrc", added: false });
      yield* Effect.all([command.addToPath, command.addToPath], { concurrency: "unbounded" });
      expect((yield* command.addToPath).pathSetup).toEqual({ file: "~/.zshrc", added: true });
      expect(yield* fs.readFileString(zshrc)).toBe(
        '# mine\n# Added by t8gnull\nexport PATH="$PATH:$HOME/.local/bin"\n',
      );

      expect((yield* command.uninstall).installedPath).toBeNull();
      expect(yield* fs.exists(link)).toBe(false);
      expect(yield* fs.exists(path.join(home, ".t8gnull", "bin", "t8gnull"))).toBe(true);
      // A new app instance should not undo an explicit uninstall.
      const reopened = yield* commandIn({ home, env });
      expect((yield* reopened.state).installedPath).toBeNull();
      expect(yield* fs.exists(link)).toBe(false);

      // A delayed shell PATH update cannot silently recreate the link either.
      const laterHome = yield* fs.makeTempDirectoryScoped();
      const later = yield* commandIn({ home: laterHome, env });
      yield* later.install;
      yield* later.uninstall;
      env.PATH = path.join(laterHome, ".local", "bin");
      expect((yield* later.state).installedPath).toBeNull();
      expect(yield* fs.exists(path.join(laterHome, ".local", "bin", "t8gnull"))).toBe(false);

      // An app that ran before left its settings or launcher. Its user may have removed t8gnull or
      // chosen another, so first launch leaves it to Settings, where Install still works.
      for (const left of ["userdata/desktop-settings.json", "bin/t8gnull"]) {
        const upgradedHome = yield* fs.makeTempDirectoryScoped();
        const leftFile = path.join(upgradedHome, ".t8gnull", left);
        yield* fs.makeDirectory(path.dirname(leftFile), { recursive: true });
        yield* fs.writeFileString(leftFile, `#!/bin/sh\n# ${DesktopCliShim.MARKER}\n`);
        const upgraded = yield* commandIn({ home: upgradedHome, env });
        expect((yield* upgraded.state).installedPath).toBeNull();
        const upgradedLink = path.join(upgradedHome, ".local", "bin", "t8gnull");
        expect(yield* fs.exists(upgradedLink)).toBe(false);
        expect((yield* upgraded.install).installedPath).toBe(upgradedLink);
      }
    }),
  );

  it.effect("never replaces or removes a t8gnull command it did not create", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const command = yield* commandIn({ home, env });
      const theirs = path.join(home, ".local", "bin", "t8gnull");
      yield* fs.makeDirectory(path.dirname(theirs), { recursive: true });
      yield* fs.writeFileString(theirs, "other t8gnull\n");
      yield* fs.makeDirectory(path.join(home, "bin"), { recursive: true });
      yield* fs.symlink(path.join(home, "gone"), path.join(home, "bin", "t8gnull"));

      const error = yield* Effect.flip(command.install);
      expect(error.message).toContain("Another t8gnull command is already in");
      yield* command.uninstall;
      expect(yield* fs.readFileString(theirs)).toBe("other t8gnull\n");
      expect(yield* fs.readLink(path.join(home, "bin", "t8gnull"))).toBe(path.join(home, "gone"));

      // A fresh install beside someone else's t8gnull (even off PATH or a dangling link) adds no second
      // t8gnull in ~/bin.
      for (const dangling of [false, true]) {
        const besideHome = yield* fs.makeTempDirectoryScoped();
        const other = path.join(besideHome, ".local", "bin", "t8gnull");
        yield* fs.makeDirectory(path.dirname(other), { recursive: true });
        yield* dangling
          ? fs.symlink(path.join(besideHome, "gone"), other)
          : fs.writeFileString(other, "other t8gnull\n");
        expect((yield* (yield* commandIn({ home: besideHome })).state).installedPath).toBeNull();
        expect(yield* fs.exists(path.join(besideHome, "bin", "t8gnull"))).toBe(false);
      }

      const launcher = path.join(home, ".t8gnull", "bin", "t8gnull");
      yield* fs.writeFileString(launcher, "other t8gnull\n");
      env.PATH = path.dirname(launcher);
      expect(yield* command.state).toMatchObject({ onPath: false, shadowedBy: launcher });
      expect((yield* Effect.flip(command.install)).message).toContain("Could not set up");
      yield* command.uninstall;
      expect(yield* fs.readFileString(launcher)).toBe("other t8gnull\n");
    }),
  );

  it.effect(
    "replaces a source-built t8gnull symlink in place on install without removing it on uninstall",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const binDir = path.join(home, ".local", "bin");
        const repoServerDir = path.join(home, "src", "t8gnull", "apps", "server");
        const sourceBin = path.join(repoServerDir, "dist", "bin.mjs");
        yield* fs.makeDirectory(path.dirname(sourceBin), { recursive: true });
        yield* fs.writeFileString(
          path.join(repoServerDir, "package.json"),
          JSON.stringify({ name: "t3", bin: { t8gnull: "./dist/bin.mjs" } }),
        );
        yield* fs.writeFileString(sourceBin, "#!/usr/bin/env node\n", { mode: 0o755 });
        yield* fs.makeDirectory(binDir, { recursive: true });
        const link = path.join(binDir, "t8gnull");
        yield* fs.symlink(sourceBin, link);

        const command = yield* commandIn({
          home,
          env: { PATH: binDir, SHELL: "/bin/zsh" },
        });

        // Uninstall must never delete a symlink that does not point to our marked launcher.
        yield* command.uninstall;
        expect(yield* fs.readLink(link)).toBe(sourceBin);

        // Install atomically replaces the source-built symlink in place instead of throwing.
        const installed = yield* command.install;
        const expectedLauncher = path.join(home, ".t8gnull", "bin", "t8gnull");
        expect(installed).toMatchObject({ installedPath: link, onPath: true });
        expect(yield* fs.readLink(link)).toBe(expectedLauncher);

        // An unrelated apps/server/dist/bin.mjs symlink (not owned by t8gnull) is still refused.
        const otherHome = yield* fs.makeTempDirectoryScoped();
        const otherBinDir = path.join(otherHome, ".local", "bin");
        const unrelatedServerDir = path.join(otherHome, "other", "apps", "server");
        const unrelatedBin = path.join(unrelatedServerDir, "dist", "bin.mjs");
        yield* fs.makeDirectory(path.dirname(unrelatedBin), { recursive: true });
        yield* fs.writeFileString(
          path.join(unrelatedServerDir, "package.json"),
          JSON.stringify({ name: "other-app", bin: { other: "./dist/bin.mjs" } }),
        );
        yield* fs.writeFileString(unrelatedBin, "#!/usr/bin/env node\n", { mode: 0o755 });
        yield* fs.makeDirectory(otherBinDir, { recursive: true });
        const otherLink = path.join(otherBinDir, "t8gnull");
        yield* fs.symlink(unrelatedBin, otherLink);

        const otherCommand = yield* commandIn({
          home: otherHome,
          env: { PATH: otherBinDir, SHELL: "/bin/zsh" },
        });
        const error = yield* Effect.flip(otherCommand.install);
        expect(error.message).toContain(`Another t8gnull at ${otherLink} runs first`);
        expect(yield* fs.readLink(otherLink)).toBe(unrelatedBin);
      }),
  );

  it.effect("leaves the Windows PATH alone when it cannot be read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const userPath = "C:\\Users\\Me\\npm;%USERPROFILE%\\tools";
      const { registry, spawner } = fakePowerShell(userPath);
      const command = yield* commandIn({ home, platform: "win32" }, spawner);

      registry.failReads = true;
      const error = yield* Effect.flip(command.install);
      expect(error.message).toContain("left unchanged");
      expect(registry).toMatchObject({ path: userPath, writes: 0 });

      registry.failReads = false;
      const launcherDir = DesktopCliShim.launcherPath(
        environmentFor(yield* Path.Path, { home, baseDir: `${home}/.t8gnull`, platform: "win32" }),
      ).replace(/[\\/]t8gnull\.cmd$/, "");
      yield* command.install;
      expect(registry.path).toBe(`${userPath};${launcherDir}`);
      yield* command.uninstall;
      expect(registry.path).toBe(userPath);

      // A `;` in the folder would split it into two PATH entries, so nothing is written.
      const split = fakePowerShell(userPath);
      const semicolon = yield* commandIn(
        { home, baseDir: `${home}\\t8gnull;Home`, platform: "win32" },
        split.spawner,
      );
      expect((yield* Effect.flip(semicolon.install)).message).toContain('has a ";"');
      expect(split.registry).toMatchObject({ path: userPath, writes: 0 });

      // An inherited T8GNULL_SET=1 never turns a read into a write of the whole PATH.
      const inherited = fakePowerShell(userPath, { T8GNULL_SET: "1", T8GNULL_PATH: "C:\\other" });
      const reader = yield* commandIn({ home, platform: "win32" }, inherited.spawner);
      yield* reader.install;
      expect(inherited.registry).toMatchObject({ path: `${userPath};${launcherDir}`, writes: 1 });
    }),
  );
});
