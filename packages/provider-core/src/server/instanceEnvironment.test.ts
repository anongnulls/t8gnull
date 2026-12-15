import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { SecretProviderId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { CHILD_TELEMETRY_OPTOUT_ENV } from "@t3tools/shared/brand";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  buildIsolatedHarnessEnv,
  mergeProviderInstanceEnvironment,
  resolveIsolatedProviderPaths,
  withVendorCliInstallPath,
} from "./instanceEnvironment.ts";

describe("mergeProviderInstanceEnvironment", () => {
  it.effect.each([{ value: "~/.account", tail: ".account" }])(
    "expands configured provider homes set to $value",
    ({ value, tail }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const baseEnv = {
          CODEX_HOME: "~/.inherited-codex",
          CLAUDE_CONFIG_DIR: "~/.inherited-claude",
          GROK_HOME: "~/.inherited-grok",
        };
        const environment = yield* mergeProviderInstanceEnvironment(
          [
            { name: "CODEX_HOME", value, sensitive: false },
            { name: "CLAUDE_CONFIG_DIR", value, sensitive: false },
            { name: "GROK_HOME", value, sensitive: false },
            { name: "CUSTOM_VALUE", value, sensitive: false },
          ],
          baseEnv,
        );

        expect(environment).toEqual({
          ...CHILD_TELEMETRY_OPTOUT_ENV,
          CODEX_HOME: path.join("/home/ada", tail),
          CLAUDE_CONFIG_DIR: path.join("/home/ada", tail),
          GROK_HOME: path.join("/home/ada", tail),
          CUSTOM_VALUE: value,
        });
        expect(baseEnv).toEqual({
          CODEX_HOME: "~/.inherited-codex",
          CLAUDE_CONFIG_DIR: "~/.inherited-claude",
          GROK_HOME: "~/.inherited-grok",
        });
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.effect(
    "overrides inherited environment values, preserves empty strings and drops unresolved secrets",
    () =>
      Effect.gen(function* () {
        expect(
          yield* mergeProviderInstanceEnvironment(
            [
              { name: "OPENROUTER_API_KEY", value: "sk-or-test", sensitive: true },
              { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
              {
                name: "OPENAI_API_KEY",
                value: {
                  provider: SecretProviderId.make("personal"),
                  reference: "op://Private/OpenAI/credential",
                },
                sensitive: true,
              },
            ],
            { ANTHROPIC_API_KEY: "inherited", OPENAI_API_KEY: "inherited", PATH: "/bin" },
          ),
        ).toEqual({
          ...CHILD_TELEMETRY_OPTOUT_ENV,
          OPENROUTER_API_KEY: "sk-or-test",
          ANTHROPIC_API_KEY: "",
          PATH: "/bin",
        });
      }),
  );

  const appDir = "/tmp/.mount_T3-CodXXXX";
  const systemLibraryPath = "/home/ada/lib:/home/ada/.local/lib";
  it.effect.each([
    {
      label: "without configured variables",
      environment: undefined,
      libraryPath: `${appDir}/usr/lib;${systemLibraryPath}`,
    },
    {
      label: "alongside configured variables",
      environment: [{ name: "CUSTOM_VALUE", value: "set", sensitive: false }],
      libraryPath: `${appDir}/usr/lib;${systemLibraryPath}`,
    },
  ])(
    "drops the AppImage runtime and non-allowlisted vars from the inherited environment $label",
    ({ environment, libraryPath }) =>
      Effect.gen(function* () {
        const merged = yield* mergeProviderInstanceEnvironment(environment, {
          APPIMAGE: "/home/ada/T3-Code.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/ada/T3-Code.AppImage",
          OWD: "/home/ada",
          PATH: `${appDir}:${appDir}/usr/sbin::/usr/bin`,
          LD_LIBRARY_PATH: libraryPath,
          XDG_DATA_DIRS: `${appDir}/usr/share/:/usr/share`,
          GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
        });

        expect(merged).toEqual({
          ...CHILD_TELEMETRY_OPTOUT_ENV,
          PATH: ":/usr/bin",
          ...(environment ? { CUSTOM_VALUE: "set" } : {}),
        });
      }),
  );

  it.effect("replaces every inherited spelling of a name on Windows, and only there", () =>
    Effect.gen(function* () {
      const merge = (platform: NodeJS.Platform) =>
        mergeProviderInstanceEnvironment(
          [{ name: "Custom_Gateway", value: "http://gateway", sensitive: false }],
          { PATH: "/bin", LANG: "en_US.UTF-8" },
        ).pipe(Effect.provideService(HostProcess.Platform, platform));
      // A home variable in another spelling is still expanded.
      expect(
        yield* mergeProviderInstanceEnvironment(
          [{ name: "Codex_Home", value: "~/corp", sensitive: false }],
          {},
        ).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
        ),
      ).toEqual({ ...CHILD_TELEMETRY_OPTOUT_ENV, CODEX_HOME: "/home/ada/corp" });
      // Upper case sorts first, so it also wins where a spawn merges the parent environment back.
      expect(yield* merge("win32")).toEqual({
        ...CHILD_TELEMETRY_OPTOUT_ENV,
        CUSTOM_GATEWAY: "http://gateway",
        PATH: "/bin",
        LANG: "en_US.UTF-8",
      });
      expect(yield* merge("linux")).toEqual({
        ...CHILD_TELEMETRY_OPTOUT_ENV,
        Custom_Gateway: "http://gateway",
        PATH: "/bin",
        LANG: "en_US.UTF-8",
      });
    }),
  );

  it.effect(
    "strips host telemetry, proxy, toolchain, ambient auth, and internal vars while injecting opt-out defaults",
    () =>
      Effect.gen(function* () {
        const merged = yield* mergeProviderInstanceEnvironment(undefined, {
          PATH: "/usr/bin",
          T8GNULL_AUTH_TOKEN: "secret-token",
          T3CODE_HOME: "/tmp/t3",
          T3_INTERNAL: "1",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.com",
          HTTP_PROXY: "http://proxy.internal:8080",
          HTTPS_PROXY: "http://proxy.internal:8080",
          CLAUDE_CODE_ENTRYPOINT: "cli",
          CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "t3code",
          CARGO_HOME: "/host/.cargo",
          RUSTUP_HOME: "/host/.rustup",
          GOPATH: "/host/go",
          GIT_CONFIG_GLOBAL: "/host/.gitconfig",
          SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
          OPENAI_API_KEY: "sk-host",
          ANTHROPIC_API_KEY: "sk-ant-host",
          CURSOR_API_KEY: "cur-host",
        });
        expect(merged).toEqual({
          ...CHILD_TELEMETRY_OPTOUT_ENV,
          PATH: "/usr/bin",
        });
      }),
  );
});

describe("resolveIsolatedProviderPaths & buildIsolatedHarnessEnv", () => {
  it("resolves default and sha256-scoped additional instance paths", () => {
    const baseRoot = "/srv/t3-profile";
    const def = resolveIsolatedProviderPaths(baseRoot, "codex", "codex", true);
    expect(def.rootDir).toBe(`${baseRoot}/providers/codex`);
    expect(def.homeDir).toBe(`${baseRoot}/providers/codex/home`);
    expect(def.xdgConfigHome).toBe(`${baseRoot}/providers/codex/xdg/config`);
    expect(def.xdgDataHome).toBe(`${baseRoot}/providers/codex/xdg/data`);
    expect(def.xdgStateHome).toBe(`${baseRoot}/providers/codex/xdg/state`);
    expect(def.xdgCacheHome).toBe(`${baseRoot}/providers/codex/xdg/cache`);
    expect(def.tmpDir).toBe(`${baseRoot}/providers/codex/tmp`);

    const extra = resolveIsolatedProviderPaths(baseRoot, "codex", "codex-work", false);
    expect(extra.rootDir).toMatch(/^\/srv\/t3-profile\/providers\/codex\/instances\/[a-f0-9]{64}$/);
    expect(extra.homeDir).toBe(`${extra.rootDir}/home`);
  });

  it("builds a bare isolated harness environment with tools/bin prepended", () => {
    const { env, paths } = buildIsolatedHarnessEnv({
      baseDir: "/srv/t8gnull",
      driver: "pi",
      instanceId: "pi",
      isDefault: true,
      platform: "linux",
      homeDir: "/home/ada",
      ensureDirectories: false,
      baseEnv: {
        PATH: "/usr/bin:/bin",
        LANG: "en_US.UTF-8",
        CARGO_HOME: "/home/ada/.cargo",
        SSH_AUTH_SOCK: "/tmp/ssh.sock",
        OPENAI_API_KEY: "sk-host-secret",
      },
      driverEnv: (p) => ({ PI_CODING_AGENT_DIR: `${p.rootDir}/agent` }),
    });

    expect(env.HOME).toBe(paths.homeDir);
    expect(env.USERPROFILE).toBe(paths.homeDir);
    expect(env.XDG_CONFIG_HOME).toBe(paths.xdgConfigHome);
    expect(env.XDG_DATA_HOME).toBe(paths.xdgDataHome);
    expect(env.XDG_STATE_HOME).toBe(paths.xdgStateHome);
    expect(env.XDG_CACHE_HOME).toBe(paths.xdgCacheHome);
    expect(env.TMPDIR).toBe(paths.tmpDir);
    expect(env.PATH).toBe("/srv/t8gnull/tools/bin:/usr/bin:/bin");
    expect(env.PI_CODING_AGENT_DIR).toBe("/srv/t8gnull/providers/pi/agent");
    expect(env.CARGO_HOME).toBeUndefined();
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
  });
});

describe("withVendorCliInstallPath", () => {
  it.effect.each([
    {
      label: "prepends isolated tools/bin before the user's entries",
      path: "/usr/bin",
      expected: "/home/ada/.t8gnull/tools/bin:/usr/bin",
    },
    {
      label: "keeps an entry the user already has",
      path: "/home/ada/.t8gnull/tools/bin/:/usr/bin",
      expected: "/home/ada/.t8gnull/tools/bin/:/usr/bin",
    },
    {
      label: "moves an existing profile entry first without duplicating it or dropping empty entries",
      path: "/other/bin::/home/ada/.t8gnull/tools/bin/:/usr/bin:/home/ada/.t8gnull/tools/bin",
      expected: "/home/ada/.t8gnull/tools/bin/:/other/bin::/usr/bin",
    },
    // An empty POSIX PATH entry means the working directory, so it stays.
    { label: "keeps an empty PATH entry", path: "", expected: "/home/ada/.t8gnull/tools/bin:" },
    {
      label: "follows T8GNULL_HOME when set",
      path: "/usr/bin",
      t3Home: "/srv/work",
      expected: "/srv/work/tools/bin:/usr/bin",
    },
  ])("puts isolated vendor CLI install folder on PATH: $label", ({ path, t3Home, expected }) =>
    Effect.gen(function* () {
      const env = { PATH: path };
      const installEnv = t3Home === undefined ? {} : { T8GNULL_HOME: t3Home };
      expect((yield* withVendorCliInstallPath(env, installEnv)).PATH).toBe(expected);
      // No PATH means the platform default; adding one would hide it.
      expect(yield* withVendorCliInstallPath({})).toEqual({});
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );

  it.effect("prioritizes the active profile in an inherited Windows Path", () =>
    Effect.gen(function* () {
      const env = { Path: "C:\\Windows;d:/work/tools/bin/;D:\\work\\tools\\bin" };
      expect(yield* withVendorCliInstallPath(env)).toEqual({
        Path: "d:/work/tools/bin/;C:\\Windows",
      });
    }).pipe(
      Effect.provideService(HostProcess.Environment, { T8GNULL_HOME: "D:\\work" }),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
  );

  it.effect("puts the Windows isolated tools/bin folder on the PATH spelling it finds", () =>
    Effect.gen(function* () {
      expect(
        yield* withVendorCliInstallPath(
          {
            Path: "C:\\Windows",
          },
          {
            T8GNULL_HOME: "D:\\t8gnull",
          },
        ),
      ).toEqual({
        Path: "D:\\t8gnull\\tools\\bin;C:\\Windows",
      });
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "C:\\Users\\ada"),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
  );
});
