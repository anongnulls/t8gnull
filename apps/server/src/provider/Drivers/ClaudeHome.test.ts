import { CHILD_TELEMETRY_OPTOUT_ENV } from "@t3tools/shared/brand";
import * as NodeOS from "node:os";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { claudeCliLogin } from "./ClaudeConfigDirectory.ts";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  claudeSignedOutMessage,
  hasClaudeManagedMcpConfig,
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";

it.layer(NodeServices.layer)("ClaudeHome", (it) => {
  describe("Claude home resolution", () => {
    it.effect("uses one macOS credential identity for setup and task through a profile alias", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const profile = path.join(root, "profile");
        const alias = path.join(root, "alias");
        yield* fs.makeDirectory(profile);
        yield* fs.symlink(profile, alias);
        const host = { T8GNULL_HOME: alias, PATH: "/usr/bin:/bin" };
        const merged = yield* mergeClaudeProcessEnvironment(
          { homePath: "", enabled: false },
          undefined,
          host,
        ).pipe(
          Effect.provideService(HostProcess.Environment, host),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        const setup = yield* makeClaudeEnvironment({ homePath: "" }).pipe(
          Effect.provideService(HostProcess.Environment, { ...host, T8GNULL_HOME: profile }),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        expect(setup.CLAUDE_CONFIG_DIR).toBe(path.join(profile, "providers", "claude"));
        expect(merged.CLAUDE_CONFIG_DIR).toBe(setup.CLAUDE_CONFIG_DIR);
        const custom = yield* makeClaudeEnvironment({ homePath: path.join(alias, "custom") }).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        expect(custom.CLAUDE_CONFIG_DIR).toBe(path.join(profile, "custom"));
        const explicit = yield* mergeClaudeProcessEnvironment(
          { homePath: "", enabled: false },
          [{ name: "CLAUDE_CONFIG_DIR", value: path.join(alias, "custom"), sensitive: false }],
          host,
        ).pipe(
          Effect.provideService(HostProcess.Environment, host),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        expect(explicit.CLAUDE_CONFIG_DIR).toBe(custom.CLAUDE_CONFIG_DIR);
      }),
    );

    it.effect("rejects redirected managed Claude state before creating credentials", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const outside = path.join(root, "outside");
        yield* fs.makeDirectory(outside);
        yield* fs.makeDirectory(path.join(root, "providers"));
        yield* fs.symlink(outside, path.join(root, "providers", "claude"));
        const result = yield* mergeClaudeProcessEnvironment(
          { homePath: "", enabled: false },
          undefined,
          { T8GNULL_HOME: root },
        ).pipe(Effect.provideService(HostProcess.Environment, { T8GNULL_HOME: root }), Effect.exit);
        expect(result._tag).toBe("Failure");
        expect(yield* fs.readDirectory(outside)).toEqual([]);
      }),
    );

    it.effect("isolates default and extra instances with bare synthetic HOME and XDG paths", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const host = {
          T8GNULL_HOME: root,
          PATH: "/usr/bin:/bin",
          CLAUDE_CONFIG_DIR: path.join(root, "outside"),
          CLAUDE_CODE_PLUGIN_DIRS: "outside",
          CARGO_HOME: "/host/.cargo",
          SSH_AUTH_SOCK: "/tmp/ssh.sock",
          ANTHROPIC_API_KEY: "sk-ant-host",
        };
        yield* Effect.gen(function* () {
          const merged = yield* mergeClaudeProcessEnvironment(
            { homePath: "", enabled: true },
            undefined,
            host,
          );
          const expectedRoot = path.join(root, "providers", "claude");
          expect(merged.CLAUDE_CONFIG_DIR).toBe(expectedRoot);
          expect(merged.HOME).toBe(path.join(expectedRoot, "home"));
          expect(merged.USERPROFILE).toBe(path.join(expectedRoot, "home"));
          expect(merged.XDG_CONFIG_HOME).toBe(path.join(expectedRoot, "xdg", "config"));
          expect(merged.XDG_DATA_HOME).toBe(path.join(expectedRoot, "xdg", "data"));
          expect(merged.CLAUDE_CODE_PLUGIN_DIRS).toBeUndefined();
          expect(merged.CARGO_HOME).toBeUndefined();
          expect(merged.SSH_AUTH_SOCK).toBeUndefined();
          expect(merged.ANTHROPIC_API_KEY).toBeUndefined();
          expect(merged.PATH).toContain(path.join(root, "tools", "bin"));

          const login = yield* claudeCliLogin(merged);
          expect(login.native).toBe(false);
          expect(login.environment.CLAUDE_CONFIG_DIR).toBe(expectedRoot);

          const extra = yield* mergeClaudeProcessEnvironment(
            { homePath: "", enabled: true },
            undefined,
            host,
            "claude-work",
          );
          expect(extra.CLAUDE_CONFIG_DIR).toMatch(
            new RegExp(
              `^${expectedRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\\\/]instances[\\\\/][a-f0-9]{64}$`,
            ),
          );
          expect(extra.HOME).toBe(path.join(extra.CLAUDE_CONFIG_DIR!, "home"));

          const custom = path.join(root, "explicit");
          const instance = yield* makeClaudeEnvironment({ homePath: custom });
          expect((yield* claudeCliLogin(instance)).environment.CLAUDE_CONFIG_DIR).toBe(custom);
        }).pipe(Effect.provideService(HostProcess.Environment, host));
      }),
    );

    it.effect("never reads host managed-mcp.json", () =>
      Effect.gen(function* () {
        expect(yield* hasClaudeManagedMcpConfig()).toBe(false);
      }),
    );

    it.effect("resolves configured Claude HOME and stamps continuation/cache keys with it", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = "~/.claude-work";
        const resolved = path.resolve(NodeOS.homedir(), ".claude-work");

        expect(yield* resolveClaudeHomePath({ homePath })).toBe(resolved);
        const spawnHome =
          (yield* HostProcess.Platform) === "darwin"
            ? path.join(
                yield* (yield* FileSystem.FileSystem).realPath(NodeOS.homedir()),
                ".claude-work",
              )
            : resolved;
        expect((yield* makeClaudeEnvironment({ homePath })).CLAUDE_CONFIG_DIR).toBe(spawnHome);
        expect(yield* makeClaudeContinuationGroupKey({ homePath })).toBe(`claude:home:${resolved}`);
        expect(yield* makeClaudeCapabilitiesCacheKey({ binaryPath: "claude", homePath })).toBe(
          `claude\0${resolved}\0`,
        );
      }),
    );

    it.effect("uses inherited CLAUDE_CONFIG_DIR when homePath is empty", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const inherited = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const environment = { CLAUDE_CONFIG_DIR: inherited };

        expect(yield* resolveClaudeHomePath({ homePath: "" }, environment)).toBe(inherited);
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" }, environment)).toBe(
          `claude:home:${inherited}`,
        );

        const explicit = path.resolve(NodeOS.homedir(), ".claude-work");
        expect(yield* resolveClaudeHomePath({ homePath: "~/.claude-work" }, environment)).toBe(
          explicit,
        );
      }),
    );
  });

  it.effect("isolates the selected login and skips reading settings when disabled", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-root-" });
      const homePath = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-" }),
      );
      const host = {
        T8GNULL_HOME: root,
        CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
        CLAUDECODE: "1",
        CLAUDE_CODE_SESSION_ID: "host-session",
        CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/host-claude.sock",
        CLAUDE_EFFORT: "high",
        ELECTRON_RUN_AS_NODE: "1",
        LANG: "en_US.UTF-8",
        UNALLOWLISTED_HOST_VAR: "nope",
      };
      const instance = [
        { name: "CLAUDE_CODE_ENTRYPOINT", value: "instance", sensitive: false },
        { name: "CLAUDE_EFFORT", value: "low", sensitive: false },
      ];

      const mergedDefault = yield* mergeClaudeProcessEnvironment(
        { homePath, enabled: true },
        undefined,
        host,
      ).pipe(Effect.provideService(HostProcess.Platform, "linux"));
      const providerRoot = path.join(root, "providers", "claude");
      expect(mergedDefault).toEqual({
        ...CHILD_TELEMETRY_OPTOUT_ENV,
        LANG: "en_US.UTF-8",
        HOME: path.join(providerRoot, "home"),
        USERPROFILE: path.join(providerRoot, "home"),
        XDG_CONFIG_HOME: path.join(providerRoot, "xdg", "config"),
        XDG_DATA_HOME: path.join(providerRoot, "xdg", "data"),
        XDG_STATE_HOME: path.join(providerRoot, "xdg", "state"),
        XDG_CACHE_HOME: path.join(providerRoot, "xdg", "cache"),
        TMPDIR: path.join(providerRoot, "tmp"),
        TMP: path.join(providerRoot, "tmp"),
        TEMP: path.join(providerRoot, "tmp"),
        CLAUDE_CONFIG_DIR: homePath,
      });

      const mergedWithOverrides = yield* mergeClaudeProcessEnvironment(
        { homePath, enabled: true },
        instance,
        host,
      ).pipe(Effect.provideService(HostProcess.Platform, "linux"));
      expect(mergedWithOverrides.CLAUDE_CODE_ENTRYPOINT).toBe("instance");
      expect(mergedWithOverrides.CLAUDE_EFFORT).toBe("low");
      expect(mergedWithOverrides.UNALLOWLISTED_HOST_VAR).toBeUndefined();

      yield* fileSystem.writeFileString(
        path.join(homePath, "settings.json"),
        JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: "custom" } }),
      );
      expect(
        (yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host))
          .CLAUDE_CODE_ENTRYPOINT,
      ).toBe("custom");
      expect(
        (yield* mergeClaudeProcessEnvironment({ homePath, enabled: false }, instance, host))
          .CLAUDE_CODE_ENTRYPOINT,
      ).toBe("instance");
    }),
  );

  describe("claudeSignedOutMessage", () => {
    it("formats an inline isolated CLAUDE_CONFIG_DIR command without bogus cwd for absolute paths", () => {
      const message = claudeSignedOutMessage({
        configDir: "/tmp/example/.t8gnull/providers/claude",
        cwd: "/tmp/project",
        platform: "darwin",
      });
      expect(message).toContain("isolated Claude profile");
      expect(message).toContain("separate from ~/.claude");
      expect(message).toContain(
        "`CLAUDE_CONFIG_DIR=/tmp/example/.t8gnull/providers/claude claude auth login`",
      );
      expect(message).not.toContain('from "/tmp/project"');
      expect(message).not.toContain("run `claude auth login`");
    });

    it("quotes isolated paths with spaces and uses status wording when requested", () => {
      const message = claudeSignedOutMessage({
        configDir: "/tmp/my app/claude",
        cwd: "/tmp/project",
        context: "status",
        platform: "linux",
      });
      expect(message).toContain("`CLAUDE_CONFIG_DIR='/tmp/my app/claude' claude auth login`");
      expect(message).toContain("then try again.");
      expect(message).not.toContain("start a new thread");
    });

    it("includes cwd only for relative CLAUDE_CONFIG_DIR values and supports Windows PowerShell", () => {
      const relative = claudeSignedOutMessage({
        configDir: ".claude-local",
        cwd: "/tmp/project",
        platform: "darwin",
      });
      expect(relative).toContain('from "/tmp/project"');
      expect(relative).toContain("`CLAUDE_CONFIG_DIR=.claude-local claude auth login`");

      const win = claudeSignedOutMessage({
        configDir: "C:\\Users\\dev\\.t8gnull\\providers\\claude",
        cwd: "C:\\project",
        platform: "win32",
      });
      expect(win).toContain(
        "`$env:CLAUDE_CONFIG_DIR='C:\\Users\\dev\\.t8gnull\\providers\\claude'; claude auth login`",
      );
      expect(win).not.toContain('from "C:\\\\project"');
    });

    it("uses bare claude auth login only when no isolated configDir is active", () => {
      const turnMessage = claudeSignedOutMessage({
        configDir: undefined,
        cwd: "/tmp/project",
        platform: "darwin",
      });
      expect(turnMessage).toContain("run `claude auth login`");
      expect(turnMessage).not.toContain("CLAUDE_CONFIG_DIR");
    });

    it("includes isolated HOME alongside CLAUDE_CONFIG_DIR on macOS only", () => {
      const darwinMsg = claudeSignedOutMessage({
        configDir: "/tmp/example/.t8gnull/providers/claude",
        isolatedHomeDir: "/tmp/example/.t8gnull/providers/claude/home",
        cwd: "/tmp/project",
        platform: "darwin",
      });
      expect(darwinMsg).toContain(
        "`HOME=/tmp/example/.t8gnull/providers/claude/home CLAUDE_CONFIG_DIR=/tmp/example/.t8gnull/providers/claude claude auth login`",
      );

      const linuxMsg = claudeSignedOutMessage({
        configDir: "/tmp/example/.t8gnull/providers/claude",
        isolatedHomeDir: "/tmp/example/.t8gnull/providers/claude/home",
        cwd: "/tmp/project",
        platform: "linux",
      });
      expect(linuxMsg).toContain(
        "`CLAUDE_CONFIG_DIR=/tmp/example/.t8gnull/providers/claude claude auth login`",
      );
      expect(linuxMsg).not.toContain("HOME=");
    });
  });

  it.effect("restores USER on macOS so Keychain lookup succeeds under synthetic HOME", () =>
    Effect.gen(function* () {
      const homePath = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "t3-claude-darwin-user-",
      });
      const merged = yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, undefined, {
        T8GNULL_HOME: homePath,
        HOME: "/tmp/home",
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin"));
      expect(merged.USER).toBe(NodeOS.userInfo().username);
    }),
  );
});
