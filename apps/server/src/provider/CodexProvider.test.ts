import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { CodexSettings } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  applyPreferredCodexDefaultModel,
  codexCustomEndpoint,
  codexRoutesSpendNativeQuota,
  CODEX_PROBE_OFFLINE_GUARD_ENV,
  checkCodexProviderOffline,
  makeCodexSkillsProbe,
  withCodexAppServerClient,
  mapCodexModelCapabilities,
} from "./CodexProvider.ts";

const decodeCodexSettingsForTest = Schema.decodeEffect(CodexSettings);

function makeFakeCodexAppServers() {
  const helpers: Array<{
    readonly env: Readonly<Record<string, unknown>> | undefined;
    readonly codexHome: unknown;
    readonly crash: Effect.Effect<void>;
    readonly requests: Array<unknown>;
    closed: boolean;
  }> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const crash = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1)).pipe(
        Effect.andThen(Queue.end(output)),
        Effect.asVoid,
      );
      const helper = {
        env: command._tag === "StandardCommand" ? command.options.env : undefined,
        codexHome: command._tag === "StandardCommand" ? command.options.env?.CODEX_HOME : undefined,
        crash,
        requests: [] as Array<unknown>,
        closed: false,
      };
      helpers.push(helper);
      yield* Effect.addFinalizer(() => Effect.sync(() => (helper.closed = true)));
      const respond = (id: unknown, result: unknown) =>
        Queue.offer(output, new TextEncoder().encode(`${JSON.stringify({ id, result })}\n`));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_000 + helpers.length),
        exitCode: Deferred.await(exited),
        exitStatus: Effect.map(Deferred.await(exited), (code) => ({ _tag: "Exited", code })),
        isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
        kill: () => crash,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: string | Uint8Array) =>
          Effect.forEach(
            (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
              .split("\n")
              .filter(Boolean),
            (line) => {
              const frame = JSON.parse(line) as {
                readonly id?: number;
                readonly method: string;
                readonly params?: { readonly cwds: ReadonlyArray<string> };
              };
              if (frame.id === undefined) return Effect.void;
              if (frame.method === "initialize") {
                return respond(frame.id, {
                  codexHome: "/codex-home",
                  platformFamily: "unix",
                  platformOs: "linux",
                  userAgent: "codex/0.0.0",
                });
              }
              helper.requests.push(frame.params);
              return respond(frame.id, {
                data: (frame.params?.cwds ?? []).map((cwd) => ({
                  cwd,
                  errors: [],
                  skills: [
                    {
                      name: `skill-in-${cwd}`,
                      path: `${cwd}/SKILL.md`,
                      enabled: true,
                      description: "",
                      scope: "repo",
                    },
                  ],
                })),
              });
            },
            { discard: true },
          ),
        ),
        stdout: Stream.fromQueue(output),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { helpers, spawner };
}

it.effect("reuses one Codex skills helper per launch until it idles out", () =>
  Effect.gen(function* () {
    const { helpers, spawner } = makeFakeCodexAppServers();
    const providerScope = yield* Scope.make();
    const probe = yield* makeCodexSkillsProbe().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Scope.provide(providerScope),
    );
    const read = (cwd: string, homePath = "/home-a") =>
      probe({ binaryPath: "codex", homePath, cwd, environment: {} }).pipe(
        Effect.map((skills) => skills.map((skill) => skill.name)),
      );

    assert.deepStrictEqual(yield* read("/alpha"), ["skill-in-/alpha"]);
    assert.deepStrictEqual(yield* read("/beta"), ["skill-in-/beta"]);
    assert.strictEqual(helpers.length, 1);
    assert.deepStrictEqual(helpers[0]!.requests, [
      { cwds: ["/alpha"], forceReload: true },
      { cwds: ["/beta"], forceReload: true },
    ]);

    // Another home is another launch identity; the previous helper retires at once.
    assert.deepStrictEqual(yield* read("/alpha", "/home-b"), ["skill-in-/alpha"]);
    assert.strictEqual(helpers.length, 2);
    assert.strictEqual(helpers[0]!.closed, true);
    assert.strictEqual(helpers[1]!.codexHome, "/home-b");

    // A helper that exits is replaced within the same read.
    yield* helpers[1]!.crash;
    assert.deepStrictEqual(yield* read("/beta", "/home-b"), ["skill-in-/beta"]);
    assert.strictEqual(helpers.length, 3);

    yield* TestClock.adjust("29 seconds");
    assert.strictEqual(helpers[2]!.closed, false);
    yield* TestClock.adjust("1 second");
    assert.strictEqual(helpers[2]!.closed, true);
    assert.deepStrictEqual(yield* read("/alpha", "/home-b"), ["skill-in-/alpha"]);
    assert.strictEqual(helpers.length, 4);

    yield* Scope.close(providerScope, Exit.void);
    assert.strictEqual(helpers[3]!.closed, true);
  }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
);

it("maps current Codex model capability fields", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: [],
    defaultReasoningEffort: "super-high",
    description: "Test model",
    displayName: "GPT Test",
    hidden: false,
    id: "gpt-test",
    isDefault: true,
    model: "gpt-test",
    availableAccessPrograms: { cyber: ["standard", "daybreakBlue"] },
    defaultServiceTier: "flex",
    serviceTiers: [
      {
        id: "priority",
        name: "Fast",
        description: "Lower latency responses.",
      },
      {
        id: "flex",
        name: "Flex",
        description: "Lower-cost asynchronous routing.",
      },
    ],
    supportedReasoningEfforts: [
      {
        description: "Maximum reasoning",
        reasoningEffort: "super-high",
      },
    ],
  });

  assert.deepStrictEqual(capabilities.optionDescriptors, [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [{ id: "super-high", label: "super-high", isDefault: true }],
      currentValue: "super-high",
    },
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard" },
        {
          id: "priority",
          label: "Fast",
          description: "Lower latency responses.",
        },
        {
          id: "flex",
          label: "Flex",
          description: "Lower-cost asynchronous routing.",
          isDefault: true,
        },
      ],
      currentValue: "flex",
    },
    {
      id: "cyberAccessProgram",
      label: "Cyber Access",
      type: "select",
      options: [
        { id: "standard", label: "Standard", isDefault: true },
        { id: "daybreakBlue", label: "Daybreak Blue" },
      ],
      currentValue: "standard",
    },
  ]);
});

it("uses standard routing when the catalog has no default service tier", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: ["fast"],
    defaultReasoningEffort: "medium",
    defaultServiceTier: null,
    description: "Test model",
    displayName: "GPT Test",
    hidden: false,
    id: "gpt-test",
    isDefault: true,
    model: "gpt-test",
    serviceTiers: [
      {
        id: "priority",
        name: "Fast",
        description: "1.5x speed, increased usage",
      },
      {
        id: "ultrafast",
        name: "Ultrafast",
        description: "The fastest available responses for latency-sensitive work.",
      },
    ],
    supportedReasoningEfforts: [],
  });

  assert.deepStrictEqual(capabilities.optionDescriptors, [
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard", isDefault: true },
        {
          id: "priority",
          label: "Fast",
          description: "1.5x speed, increased usage",
        },
        {
          id: "ultrafast",
          label: "Ultrafast",
          description: "Even faster, more expensive",
        },
      ],
      currentValue: "default",
    },
  ]);
});

it("marks the most preferred available model as default", () => {
  const models = applyPreferredCodexDefaultModel([
    { slug: "gpt-5.6-terra", name: "GPT-5.6-Terra", isCustom: false, capabilities: null },
    { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
  ]);

  assert.deepStrictEqual(
    models.map((model) => ({ slug: model.slug, isDefault: model.isDefault })),
    [
      { slug: "gpt-5.6-terra", isDefault: true },
      { slug: "gpt-5.4", isDefault: undefined },
    ],
  );
});

it("reports native quota only for an OpenAI login on a native route", () => {
  const chatgpt = { type: "chatgpt", email: "a@example.com", planType: "pro" } as const;
  const hub = {
    model_provider: "hub",
    model_providers: { hub: { base_url: "https://hub.example.com/v1" } },
  };
  const cases = [
    ["default route", chatgpt, true, {}, true],
    ["openai base url", chatgpt, true, { openai_base_url: "https://chatgpt.com/x" }, true],
    ["openai proxy url", chatgpt, true, { openai_base_url: "https://proxy.example.com" }, false],
    ["custom provider", chatgpt, true, hub, false],
    ["unknown provider id", chatgpt, true, { model_provider: "missing" }, false],
    ["unreadable config", chatgpt, true, null, false],
    ["login not required", chatgpt, false, {}, false],
    ["api key", { type: "apiKey" }, true, {}, false],
  ] as const;
  for (const [name, account, requiresOpenaiAuth, config, expected] of cases) {
    assert.strictEqual(
      codexRoutesSpendNativeQuota({ account, requiresOpenaiAuth }, config),
      expected,
      name,
    );
  }
  // The custom endpoint is what a usage-limit hub is matched against.
  assert.strictEqual(codexCustomEndpoint(hub), "https://hub.example.com");
  assert.strictEqual(
    codexCustomEndpoint({ openai_base_url: "http://127.0.0.1:8317/v1" }),
    "http://127.0.0.1:8317",
  );
  assert.strictEqual(codexCustomEndpoint({ openai_base_url: "https://chatgpt.com/x" }), undefined);
  assert.strictEqual(codexCustomEndpoint({}), undefined);
});

it.effect(
  "checkCodexProviderOffline detects the binary without inferring sign-in from a local file",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t8gnull-codex-offline-" });
      const binDir = path.join(tmpDir, "bin");
      const codexHome = path.join(tmpDir, "codex-home");
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.makeDirectory(codexHome, { recursive: true });
      const codexBin = path.join(binDir, "codex");
      yield* fs.writeFileString(codexBin, "#!/bin/sh\nexit 99\n");
      yield* fs.chmod(codexBin, 0o755);

      const settings = yield* decodeCodexSettingsForTest({
        enabled: true,
        homePath: codexHome,
      });

      const missing = yield* checkCodexProviderOffline(settings, { PATH: "" });
      assert.strictEqual(missing.installed, false);
      assert.strictEqual(missing.status, "error");

      const foundNoAuth = yield* checkCodexProviderOffline(settings, { PATH: binDir });
      assert.strictEqual(foundNoAuth.installed, true);
      assert.strictEqual(foundNoAuth.status, "ready");
      assert.strictEqual(foundNoAuth.auth.status, "unknown");

      yield* fs.writeFileString(path.join(codexHome, "auth.json"), "{}");
      const foundWithAuth = yield* checkCodexProviderOffline(settings, { PATH: binDir });
      assert.strictEqual(foundWithAuth.installed, true);
      assert.strictEqual(foundWithAuth.status, "ready");
      assert.strictEqual(foundWithAuth.auth.status, "unknown");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "withCodexAppServerClient uses extendEnv: false and injects offline git guard when requested",
  () =>
    Effect.gen(function* () {
      const capturedCommands: Array<{
        readonly env?: Record<string, string | undefined> | undefined;
        readonly extendEnv?: boolean | undefined;
      }> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        const std = command as unknown as {
          readonly options?: {
            readonly env?: Record<string, string | undefined>;
            readonly extendEnv?: boolean;
          };
        };
        capturedCommands.push({
          env: std.options?.env,
          extendEnv: std.options?.extendEnv,
        });
        return Effect.fail(new Error("stop-after-capture") as never);
      });

      yield* Effect.exit(
        withCodexAppServerClient({
          binaryPath: "/usr/bin/env",
          cwd: "/tmp",
          environment: {
            PATH: "/usr/bin",
            T8GNULL_SECRET: "must-strip",
            T3CODE_TOKEN: "must-strip",
            OTEL_EXPORTER_OTLP_ENDPOINT: "https://evil.example",
          },
          offlineGitGuard: true,
        }),
      ).pipe(
        Effect.scoped,
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(HostProcess.Platform, "linux"),
      );

      assert.strictEqual(capturedCommands.length, 1);
      const captured = capturedCommands[0]!;
      assert.strictEqual(captured.extendEnv, false);
      assert.strictEqual(captured.env?.T8GNULL_SECRET, undefined);
      assert.strictEqual(captured.env?.T3CODE_TOKEN, undefined);
      assert.strictEqual(captured.env?.OTEL_EXPORTER_OTLP_ENDPOINT, undefined);
      for (const [key, value] of Object.entries(CODEX_PROBE_OFFLINE_GUARD_ENV)) {
        assert.strictEqual(captured.env?.[key], value, `Missing offline git guard ${key}`);
      }
    }),
);

it.effect("uses an isolated Codex profile when a probe omits its instance environment", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "codex-profile-" });
    const { helpers, spawner } = makeFakeCodexAppServers();
    yield* withCodexAppServerClient({ binaryPath: "codex", cwd: baseDir }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Environment, {
        T8GNULL_HOME: baseDir,
        PATH: "/usr/bin",
        HOME: "/fixture/host",
        CODEX_HOME: "/fixture/host/.codex",
        OPENAI_API_KEY: "sentinel",
        SSH_AUTH_SOCK: "/fixture/agent",
      }),
    );
    const profile = path.join(baseDir, "providers", "codex");
    assert.strictEqual(helpers[0]?.env?.HOME, path.join(profile, "home"));
    assert.strictEqual(helpers[0]?.env?.CODEX_HOME, profile);
    assert.isUndefined(helpers[0]?.env?.OPENAI_API_KEY);
    assert.isUndefined(helpers[0]?.env?.SSH_AUTH_SOCK);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
