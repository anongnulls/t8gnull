import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import {
  buildIsolatedHarnessEnv,
  mergeProviderInstanceEnvironment,
  resolveIsolatedProviderPaths,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { cursorWorkspaceMcpServers, discoverCursorSkills } from "@t3tools/provider-cursor/testing";
import { discoverFxSkills } from "@t3tools/provider-fx/testing";
import {
  acpRegistryIsolationOptions,
  makeKimiPromptOutcomeWatch,
} from "@t3tools/provider-acp-registry/testing";
import { OpenCodeDriver } from "@t3tools/provider-opencode/server";
import { piHome, resolvePiSessionsDir } from "@t3tools/provider-pi/server/usage";
import { isAmbientAuthAllowed } from "@t3tools/shared/brand";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";

const decodeAcpRegistrySettings = Schema.decodeSync(AcpRegistrySettings);

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  antigravityUsageEnvironment,
  buildAntigravityAcpSpawnInput,
  migrateLegacyAntigravityProfile,
  resolveAntigravityInstanceDirectories,
} from "./antigravityAuthSupport.ts";
import { hasClaudeManagedMcpConfig, mergeClaudeProcessEnvironment } from "./Drivers/ClaudeHome.ts";
import { defaultClaudeHome } from "./Drivers/ClaudeConfigDirectory.ts";
import { resolveCodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";

const SENTINEL_AUTH_ENV: Readonly<Record<string, string>> = {
  OPENAI_API_KEY: "sk-sentinel-openai",
  ANTHROPIC_API_KEY: "sk-ant-sentinel-anthropic",
  CLAUDE_CODE_OAUTH_TOKEN: "sentinel-claude-oauth",
  GEMINI_API_KEY: "sentinel-gemini-key",
  CURSOR_API_KEY: "sentinel-cursor-key",
  KIRO_API_KEY: "sentinel-kiro-key",
  XAI_API_KEY: "sentinel-xai-key",
  HF_TOKEN: "hf_sentinel_token",
  AWS_PROFILE: "sentinel-aws-profile",
  AWS_ACCESS_KEY_ID: "AKIASENTINELKEY",
  AWS_SECRET_ACCESS_KEY: "sentinel-aws-secret",
  GOOGLE_CLOUD_PROJECT: "sentinel-gcp-project",
  GOOGLE_APPLICATION_CREDENTIALS: "/sentinel/gcp.json",
};

const SENTINEL_TOOLCHAIN_ENV: Readonly<Record<string, string>> = {
  CARGO_HOME: "/sentinel/cargo",
  RUSTUP_HOME: "/sentinel/rustup",
  GOPATH: "/sentinel/go",
  SSH_AUTH_SOCK: "/sentinel/ssh.sock",
  GIT_CONFIG_GLOBAL: "/sentinel/gitconfig",
};

function makeSentinelHostEnv(fakeHostHome: string, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    HOME: fakeHostHome,
    USERPROFILE: fakeHostHome,
    PATH: "/usr/bin:/bin",
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
    USER: "sentinel-user",
    LOGNAME: "sentinel-user",
    CLAUDE_CONFIG_DIR: `${fakeHostHome}/.claude`,
    CODEX_HOME: `${fakeHostHome}/.codex`,
    OPENCODE_DATA_DIR: `${fakeHostHome}/.local/share/opencode`,
    PI_CODING_AGENT_DIR: `${fakeHostHome}/.pi/agent`,
    MUSE_HOME: `${fakeHostHome}/.config/muse`,
    FX_HOME: `${fakeHostHome}/.fx`,
    CURSOR_DATA_DIR: `${fakeHostHome}/.cursor`,
    KIMI_CODE_HOME: `${fakeHostHome}/.kimi-code`,
    ...SENTINEL_AUTH_ENV,
    ...SENTINEL_TOOLCHAIN_ENV,
    ...extra,
  };
}

const seedHostSentinels = Effect.fn("HarnessIsolation.seedHostSentinels")(function* (
  fakeHostHome: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const write = (rel: string, contents: string) =>
    Effect.gen(function* () {
      const full = path.join(fakeHostHome, rel);
      yield* fs.makeDirectory(path.dirname(full), { recursive: true });
      yield* fs.writeFileString(full, contents);
    });

  yield* write(".codex/auth.json", '{"token":"host-codex-sentinel"}');
  yield* write(
    ".codex/sessions/2026/04/01/rollout-host.jsonl",
    JSON.stringify({
      type: "session_meta",
      payload: { id: "host-codex-session", cwd: path.join(fakeHostHome, "work/host-repo") },
    }) + "\n",
  );
  yield* write(".claude/.claude.json", '{"sentinel":true}');
  yield* write(".claude/.credentials.json", '{"token":"host-claude-sentinel"}');
  yield* write(
    ".claude/projects/host-project/host-session.jsonl",
    JSON.stringify({
      type: "user",
      sessionId: "host-claude-session",
      cwd: path.join(fakeHostHome, "work/host-repo"),
      message: { role: "user", content: "host claude sentinel" },
    }) + "\n",
  );
  yield* write(".claude/skills/host-claude-skill/SKILL.md", "---\nname: host-claude-skill\n---\n");
  yield* write(".gemini/settings.json", '{"sentinel":true}');
  yield* write(".pi/agent/auth.json", '{"token":"host-pi-sentinel"}');
  yield* write(
    ".pi/agent/sessions/host-pi/session.jsonl",
    JSON.stringify({
      type: "session",
      id: "host-pi-session",
      cwd: path.join(fakeHostHome, "work/host-repo"),
    }) + "\n",
  );
  yield* write(".local/share/opencode/auth.json", '{"token":"host-opencode-sentinel"}');
  yield* write(".config/opencode/opencode.json", '{"sentinel":true}');
  yield* write(
    ".cursor/mcp.json",
    JSON.stringify({
      mcpServers: {
        "host-cursor-mcp": { command: "node", args: ["${userHome}/host.mjs"] },
      },
    }),
  );
  yield* write(".cursor/skills/host-cursor-skill/SKILL.md", "---\nname: host-cursor-skill\n---\n");
  yield* write(".fx/settings.json", '{"providers":{"host_backend":{"protocol":"x"}}}');
  yield* write(".fx/skills/host-fx-skill/SKILL.md", "---\nname: host-fx-skill\n---\n");
  yield* write(".agents/skills/host-agents-skill/SKILL.md", "---\nname: host-agents-skill\n---\n");
  yield* write(".kiro/agents/host-kiro-agent.json", '{"name":"host-kiro-agent"}');
  yield* write(".kimi-code/sessions/ws/sess/agents/main/wire.jsonl", '{"type":"turn.ended"}\n');
  yield* write(".aws/credentials", "[default]\naws_access_key_id=SENTINEL\n");
  yield* write(".config/gcloud/application_default_credentials.json", '{"sentinel":true}');
  yield* write(".azure/accessTokens.json", '[{"sentinel":true}]');
  yield* write(".cache/huggingface/token", "hf_sentinel_file");
  yield* fs.makeDirectory(path.join(fakeHostHome, "work/host-repo"), { recursive: true });
});

function assertStrictIsolation(
  driverLabel: string,
  env: NodeJS.ProcessEnv,
  expectedProviderDir: string,
  baseDir: string,
  fakeHostHome: string,
  options?: { readonly allowAmbientAuth?: boolean },
) {
  assert.isTrue(
    env.HOME?.startsWith(expectedProviderDir),
    `${driverLabel}: HOME (${env.HOME}) must be inside ${expectedProviderDir}`,
  );
  assert.isTrue(
    env.USERPROFILE?.startsWith(expectedProviderDir),
    `${driverLabel}: USERPROFILE (${env.USERPROFILE}) must be inside ${expectedProviderDir}`,
  );
  for (const key of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
    assert.isTrue(
      env[key]?.startsWith(expectedProviderDir),
      `${driverLabel}: ${key} (${env[key]}) must be inside ${expectedProviderDir}`,
    );
  }
  assert.isTrue(
    env.TMPDIR?.startsWith(expectedProviderDir),
    `${driverLabel}: TMPDIR (${env.TMPDIR}) must be inside ${expectedProviderDir}`,
  );
  assert.notEqual(env.HOME, fakeHostHome, `${driverLabel}: HOME must never equal host HOME`);
  assert.isTrue(
    (env.PATH ?? "").includes(`${baseDir}`),
    `${driverLabel}: PATH must include <baseDir>/tools/bin`,
  );
  assert.isFalse(
    (env.PATH ?? "").includes(`${fakeHostHome}/.local/bin`),
    `${driverLabel}: PATH must never include host ~/.local/bin`,
  );

  for (const key of Object.keys(SENTINEL_TOOLCHAIN_ENV)) {
    assert.isUndefined(env[key], `${driverLabel}: toolchain env ${key} must be stripped`);
  }

  for (const key of Object.keys(SENTINEL_AUTH_ENV)) {
    if (options?.allowAmbientAuth) {
      assert.strictEqual(
        env[key],
        SENTINEL_AUTH_ENV[key],
        `${driverLabel}: ambient auth ${key} should pass when T8GNULL_ALLOW_AMBIENT_AUTH=1`,
      );
    } else {
      assert.isUndefined(
        env[key],
        `${driverLabel}: ambient auth ${key} must be stripped by default`,
      );
    }
  }
}

describe("Harness isolation sentinel-leak regression suite", () => {
  it.effect(
    "isolates all 10 drivers, blocks ambient auth & toolchain leaks, and honors T8GNULL_ALLOW_AMBIENT_AUTH=1",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t8gnull-sentinel-" });
        const fakeHostHome = path.join(root, "host-home");
        const baseDir = path.join(root, "t8gnull-home");
        yield* seedHostSentinels(fakeHostHome);

        const hostEnv = makeSentinelHostEnv(fakeHostHome);
        assert.isFalse(isAmbientAuthAllowed(hostEnv));
        assert.isTrue(isAmbientAuthAllowed({ ...hostEnv, T8GNULL_ALLOW_AMBIENT_AUTH: "1" }));
        assert.isTrue(isAmbientAuthAllowed({ ...hostEnv, T8GNULL_ALLOW_AMBIENT_AUTH: "true" }));
        assert.isTrue(isAmbientAuthAllowed({ ...hostEnv, T8GNULL_ALLOW_AMBIENT_AUTH: "YES" }));
        assert.isTrue(isAmbientAuthAllowed({ ...hostEnv, T8GNULL_ALLOW_AMBIENT_AUTH: "on" }));

        const withHost =
          (env: NodeJS.ProcessEnv = hostEnv) =>
          <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            effect.pipe(
              Effect.provideService(HostProcess.HomeDirectory, fakeHostHome),
              Effect.provideService(HostProcess.Environment, env),
            );

        // 1. Codex (default + extra)
        const codexDefaultPaths = resolveIsolatedProviderPaths(baseDir, "codex", undefined, true);
        const codexDefaultEnv = yield* mergeProviderInstanceEnvironment([], hostEnv, {
          baseDir,
          isolation: {
            driver: "codex",
            instanceId: defaultInstanceIdForDriver(ProviderDriverKind.make("codex")),
            isDefault: true,
            driverEnv: (p) => ({ CODEX_HOME: p.rootDir }),
          },
        }).pipe(withHost());
        assertStrictIsolation(
          "codex-default",
          codexDefaultEnv,
          codexDefaultPaths.rootDir,
          baseDir,
          fakeHostHome,
        );
        assert.strictEqual(codexDefaultEnv.CODEX_HOME, path.join(baseDir, "providers", "codex"));

        const codexExtraId = "codex-work";
        const codexExtraPaths = resolveIsolatedProviderPaths(baseDir, "codex", codexExtraId, false);
        const codexLayout = yield* resolveCodexHomeLayout(
          {
            enabled: true,
            binaryPath: "codex",
            homePath: "",
            shadowHomePath: "",
            launchArgs: "",
            customModels: [],
          },
          codexExtraId,
        ).pipe(withHost({ ...hostEnv, T8GNULL_HOME: baseDir }));
        assert.strictEqual(codexLayout.effectiveHomePath, codexExtraPaths.rootDir);

        // 2. Claude (default + extra, no managed system MCP)
        const claudeDefaultPaths = resolveIsolatedProviderPaths(baseDir, "claude", undefined, true);
        const claudeDefaultEnv = yield* mergeClaudeProcessEnvironment(
          { enabled: true, homePath: "" },
          [],
          hostEnv,
          defaultInstanceIdForDriver(ProviderDriverKind.make("claudeAgent")),
        ).pipe(withHost({ ...hostEnv, T8GNULL_HOME: baseDir }));
        assertStrictIsolation(
          "claude-default",
          claudeDefaultEnv,
          claudeDefaultPaths.rootDir,
          baseDir,
          fakeHostHome,
        );
        assert.strictEqual(
          claudeDefaultEnv.CLAUDE_CONFIG_DIR,
          (yield* HostProcess.Platform) === "darwin"
            ? yield* fs.realPath(path.join(baseDir, "providers", "claude"))
            : path.join(baseDir, "providers", "claude"),
        );
        if (HostProcess.Platform.defaultValue() === "darwin") {
          assert.isTrue(
            yield* fs.exists(
              path.join(claudeDefaultPaths.homeDir, "Library", "Keychains", "isolated.keychain-db"),
            ),
          );
          assert.isTrue(
            yield* fs.exists(
              path.join(
                claudeDefaultPaths.homeDir,
                "Library",
                "Preferences",
                "com.apple.security.plist",
              ),
            ),
          );
          assert.isFalse(
            yield* fs.exists(
              path.join(
                resolveIsolatedProviderPaths(baseDir, "codex", undefined, true).homeDir,
                "Library",
                "Keychains",
                "isolated.keychain-db",
              ),
            ),
          );
        }
        assert.strictEqual(
          yield* defaultClaudeHome(path, "claude-extra").pipe(
            withHost({ ...hostEnv, T8GNULL_HOME: baseDir }),
          ),
          resolveIsolatedProviderPaths(baseDir, "claude", "claude-extra", false).rootDir,
        );
        assert.isFalse(yield* hasClaudeManagedMcpConfig());

        // 3. Antigravity (unified root + usage env + legacy in-fork migration)
        const stateDir = path.join(baseDir, "userdata");
        const agyDirs = yield* resolveAntigravityInstanceDirectories(
          stateDir,
          defaultInstanceIdForDriver(ProviderDriverKind.make("antigravity")),
          baseDir,
        );
        assert.strictEqual(agyDirs.profile, path.join(baseDir, "providers", "antigravity"));
        const agyBaseEnv = yield* mergeProviderInstanceEnvironment([], hostEnv, {
          baseDir,
          isolation: { driver: "antigravity", instanceId: "antigravity", isDefault: true },
        }).pipe(withHost());
        const agySpawn = buildAntigravityAcpSpawnInput({
          installation: { executablePath: "/usr/bin/agy" },
          profile: {
            platform: "darwin",
            geminiHome: agyDirs.profile,
            acpDirectory: path.join(agyDirs.profile, "antigravity-acp"),
            tokenPath: path.join(agyDirs.profile, "antigravity-acp", "acp_token.json"),
            browserCommand: "/usr/bin/true",
          },
          cwd: root,
          baseEnv: agyBaseEnv,
          auth: { authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" },
        });
        assert.isFalse(agySpawn.extendEnv);
        assertStrictIsolation(
          "antigravity-default",
          agySpawn.env ?? {},
          agyDirs.profile,
          baseDir,
          fakeHostHome,
        );
        assert.strictEqual(agySpawn.env?.GEMINI_HOME, agyDirs.profile);
        assert.strictEqual(agySpawn.env?.AGY_ACP_FORCE_FILE_STORAGE, "1");
        const agyUsageEnv = antigravityUsageEnvironment(
          agySpawn.env ?? {},
          path.join(agyDirs.profile, "home"),
          "oauth-personal",
          agyDirs.profile,
        );
        assert.strictEqual(agyUsageEnv.HOME, path.join(agyDirs.profile, "home"));
        assert.strictEqual(agyUsageEnv.GEMINI_HOME, agyDirs.profile);

        // Verify legacy in-fork Antigravity profile migration never touches host ~/.gemini
        if (agyDirs.legacyProfile) {
          yield* fs.makeDirectory(path.join(agyDirs.legacyProfile, "antigravity-acp"), {
            recursive: true,
          });
          yield* fs.writeFileString(
            path.join(agyDirs.legacyProfile, "antigravity-acp", "token.json"),
            '{"migrated":true}',
          );
          yield* migrateLegacyAntigravityProfile(agyDirs);
          assert.isTrue(
            yield* fs.exists(path.join(agyDirs.profile, "antigravity-acp", "token.json")),
          );
        }

        // 4. Cursor / Grok Build (env + skills + MCP)
        const cursorPaths = resolveIsolatedProviderPaths(baseDir, "cursor", undefined, true);
        const cursorEnv = yield* mergeProviderInstanceEnvironment([], hostEnv, {
          baseDir,
          isolation: {
            driver: "cursor",
            instanceId: "cursor",
            isDefault: true,
            driverEnv: (p) => ({ CURSOR_DATA_DIR: p.rootDir }),
          },
        }).pipe(withHost());
        assertStrictIsolation(
          "cursor-default",
          cursorEnv,
          cursorPaths.rootDir,
          baseDir,
          fakeHostHome,
        );
        assert.strictEqual(cursorEnv.CURSOR_DATA_DIR, cursorPaths.rootDir);
        const workspace = path.join(root, "empty-workspace");
        yield* fs.makeDirectory(workspace, { recursive: true });
        assert.deepEqual(yield* discoverCursorSkills(workspace, cursorEnv), []);
        assert.deepEqual(
          yield* cursorWorkspaceMcpServers(workspace, cursorEnv, { includeProject: true }),
          {},
        );

        // 5. OpenCode (env + usage reader)
        const opencodePaths = resolveIsolatedProviderPaths(baseDir, "opencode", undefined, true);
        const opencodeEnv = yield* mergeProviderInstanceEnvironment([], hostEnv, {
          baseDir,
          isolation: {
            driver: "opencode",
            instanceId: "opencode",
            isDefault: true,
            driverEnv: (p) => ({
              OPENCODE_DATA_DIR: path.join(p.xdgDataHome, "opencode"),
              OPENCODE_CONFIG_DIR: path.join(p.xdgConfigHome, "opencode"),
            }),
          },
        }).pipe(withHost());
        assertStrictIsolation(
          "opencode-default",
          opencodeEnv,
          opencodePaths.rootDir,
          baseDir,
          fakeHostHome,
        );
        assert.strictEqual(
          opencodeEnv.OPENCODE_DATA_DIR,
          path.join(opencodePaths.xdgDataHome, "opencode"),
        );
        if (OpenCodeDriver.usage?.kind === "scan") {
          const sources = yield* OpenCodeDriver.usage
            .scan({
              instances: [
                {
                  instanceId: ProviderInstanceId.make("opencode"),
                  config: undefined,
                  environment: {},
                  configured: false,
                },
              ],
              settings: DEFAULT_SERVER_SETTINGS,
              windowStartMs: 0,
              retentionCutoffMs: 0,
              awaitRefresh: true,
            })
            .pipe(withHost({ ...hostEnv, T8GNULL_HOME: baseDir }));
          for (const source of sources) {
            assert.isFalse(
              source.dir.startsWith(path.join(fakeHostHome, ".local")),
              `OpenCode usage must never scan host ~/.local/share/opencode (got ${source.dir})`,
            );
          }
        }

        // 6. Pi (env + sessions dir)
        const piPaths = resolveIsolatedProviderPaths(baseDir, "pi", undefined, true);
        const piEnv = yield* mergeProviderInstanceEnvironment([], hostEnv, {
          baseDir,
          isolation: {
            driver: "pi",
            instanceId: "pi",
            isDefault: true,
            driverEnv: (p) => ({
              PI_CODING_AGENT_DIR: path.join(p.rootDir, "agent"),
              PI_CODING_AGENT_SESSION_DIR: path.join(p.rootDir, "agent", "sessions"),
            }),
          },
        }).pipe(withHost());
        assertStrictIsolation("pi-default", piEnv, piPaths.rootDir, baseDir, fakeHostHome);
        const piSessions = resolvePiSessionsDir(
          piEnv,
          piHome(piEnv, fakeHostHome, "darwin"),
          path,
          {
            baseDir,
            instanceId: "pi",
          },
        );
        assert.strictEqual(piSessions, path.join(piPaths.rootDir, "agent", "sessions"));

        // 7. Muse Code
        const musePaths = resolveIsolatedProviderPaths(baseDir, "muse", undefined, true);
        const museEnv = yield* mergeProviderInstanceEnvironment([], hostEnv, {
          baseDir,
          isolation: {
            driver: "muse",
            instanceId: "muse",
            isDefault: true,
            driverEnv: (p) => ({ MUSE_HOME: path.join(p.rootDir, "muse") }),
          },
        }).pipe(withHost());
        assertStrictIsolation("muse-default", museEnv, musePaths.rootDir, baseDir, fakeHostHome);
        assert.strictEqual(museEnv.MUSE_HOME, path.join(musePaths.rootDir, "muse"));

        // 8. Kiro
        const kiroPaths = resolveIsolatedProviderPaths(baseDir, "kiro", undefined, true);
        const kiroEnv = yield* mergeProviderInstanceEnvironment([], hostEnv, {
          baseDir,
          isolation: { driver: "kiro", instanceId: "kiro", isDefault: true },
        }).pipe(withHost());
        assertStrictIsolation("kiro-default", kiroEnv, kiroPaths.rootDir, baseDir, fakeHostHome);

        // 9. fx (env + skills)
        const fxPaths = resolveIsolatedProviderPaths(baseDir, "fx", undefined, true);
        const fxEnv = yield* mergeProviderInstanceEnvironment([], hostEnv, {
          baseDir,
          isolation: {
            driver: "fx",
            instanceId: "fx",
            isDefault: true,
            driverEnv: (p) => ({ FX_HOME: path.join(p.rootDir, "fx") }),
          },
        }).pipe(withHost());
        assertStrictIsolation("fx-default", fxEnv, fxPaths.rootDir, baseDir, fakeHostHome);
        assert.strictEqual(fxEnv.FX_HOME, path.join(fxPaths.rootDir, "fx"));
        assert.deepEqual(yield* discoverFxSkills({ cwd: workspace, environment: fxEnv }), []);

        // 10. ACP Registry (Kimi + Claude ACP)
        const kimiSettings = decodeAcpRegistrySettings({
          source: "registry",
          agentId: "kimi-code",
        });
        const kimiIso = acpRegistryIsolationOptions(kimiSettings, "acp:kimi-code", path);
        const kimiEnv = yield* mergeProviderInstanceEnvironment([], hostEnv, {
          baseDir,
          preserveMacOsUser: kimiIso.preserveMacOsUser,
          isolation: kimiIso.isolation,
        }).pipe(withHost());
        const kimiExpectedRoot = resolveIsolatedProviderPaths(
          baseDir,
          "acp-kimi-code",
          "acp:kimi-code",
          true,
        ).rootDir;
        assertStrictIsolation("acp-kimi-code", kimiEnv, kimiExpectedRoot, baseDir, fakeHostHome);
        assert.strictEqual(kimiEnv.KIMI_CODE_HOME, path.join(kimiExpectedRoot, "kimi-code"));
        // Kimi outcome watch with undefined configuredHome must never touch host ~/.kimi-code
        const watch = yield* makeKimiPromptOutcomeWatch(undefined);
        const checkOutcome = yield* watch("sess");
        assert.isUndefined(yield* checkOutcome({ stopReason: "end_turn" }));

        // Vendor CLI path helper
        const vendorEnv = yield* withVendorCliInstallPath(
          { PATH: "/usr/bin" },
          hostEnv,
          baseDir,
        ).pipe(withHost());
        assert.isTrue(vendorEnv.PATH?.startsWith(path.join(baseDir, "tools", "bin")));
        assert.isFalse(vendorEnv.PATH?.includes(`${fakeHostHome}/.local/bin`));

        // Opt-in ambient auth (T8GNULL_ALLOW_AMBIENT_AUTH=1) re-enables auth vars while keeping
        // HOME/XDG isolated and toolchain pointers stripped.
        const ambientHostEnv = makeSentinelHostEnv(fakeHostHome, {
          T8GNULL_ALLOW_AMBIENT_AUTH: "1",
        });
        const ambientBuilt = buildIsolatedHarnessEnv({
          baseDir,
          driver: "codex",
          instanceId: "codex",
          isDefault: true,
          baseEnv: ambientHostEnv,
          ensureDirectories: true,
        });
        assertStrictIsolation(
          "codex-ambient-auth",
          ambientBuilt.env,
          codexDefaultPaths.rootDir,
          baseDir,
          fakeHostHome,
          { allowAmbientAuth: true },
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("AgentSessionScanner never reads host ~/.claude, ~/.codex, or ~/.pi sessions", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t8gnull-scanner-sentinel-" });
      const fakeHostHome = path.join(root, "host-home");
      const baseDir = path.join(root, "t8gnull-home");
      yield* seedHostSentinels(fakeHostHome);
      const hostEnv = makeSentinelHostEnv(fakeHostHome);

      const scannerLayer = Layer.mergeAll(
        ServerConfig.layerTest(root, baseDir),
        ServerSettings.ServerSettingsService.layerTest(),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () => Effect.succeed([]),
        }),
        Layer.mock(ProviderSessionRuntime.ProviderSessionRuntimeRepository)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProcessRunner.ProcessRunner)({
          run: () =>
            Effect.succeed({
              code: null,
              stdout: "",
              stderr: "",
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer));
      const scanner = yield* AgentSessionScanner.make.pipe(
        Effect.provide(scannerLayer),
        Effect.provideService(HostProcess.HomeDirectory, fakeHostHome),
        Effect.provideService(HostProcess.Environment, hostEnv),
      );

      const scan = yield* scanner.scan;
      assert.deepEqual(
        scan.candidates,
        [],
        "AgentSessionScanner must not discover any sessions from host ~/.claude, ~/.codex, ~/.pi, or host CLAUDE_CONFIG_DIR/CODEX_HOME",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
