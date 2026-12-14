import { assert, describe, it } from "@effect/vitest";
import {
  applyT8gnullEnvAdapter,
  buildBareChildEnv,
  isAmbientAuthAllowed,
  sanitizeAgentChildEnv,
} from "./brand.ts";

describe("brand", () => {
  it("keeps explicit settings without creating or adopting legacy aliases", () => {
    const env: Record<string, string | undefined> = {
      T3CODE_HOME: "/ambient/legacy-home",
      T3CODE_PORT: "3773",
      T3CODE_WORKFLOWS: "/ambient/workflows",
      T8GNULL_HOME: "/explicit/t8gnull-home",
      T8GNULL_PORT: "4123",
      PATH: "/usr/bin",
    };

    applyT8gnullEnvAdapter(env);

    assert.deepEqual(env, {
      T8GNULL_HOME: "/explicit/t8gnull-home",
      T8GNULL_PORT: "4123",
      PATH: "/usr/bin",
    });
  });

  it("sanitizeAgentChildEnv strips host prefix vars and injects telemetry opt-out", () => {
    const cleaned = sanitizeAgentChildEnv(
      {
        PATH: "/usr/bin",
        T8GNULL_HOME: "/tmp/h",
        T3CODE_PORT: "3773",
        HTTP_PROXY: "http://127.0.0.1:8888",
      },
      { injectTelemetryOptOut: true },
    );

    assert.equal(cleaned.PATH, "/usr/bin");
    assert.isUndefined(cleaned.T8GNULL_HOME);
    assert.isUndefined(cleaned.T3CODE_PORT);
    assert.isUndefined(cleaned.HTTP_PROXY);
    assert.equal(cleaned.DO_NOT_TRACK, "1");
  });

  it("isAmbientAuthAllowed defaults to false and accepts truthy opt-in values", () => {
    assert.equal(isAmbientAuthAllowed({}), false);
    assert.equal(isAmbientAuthAllowed({ T8GNULL_ALLOW_AMBIENT_AUTH: "0" }), false);
    assert.equal(isAmbientAuthAllowed({ T8GNULL_ALLOW_AMBIENT_AUTH: "false" }), false);
    for (const truthy of ["1", "true", "TRUE", "yes", "YeS", "on", "ON"]) {
      assert.equal(isAmbientAuthAllowed({ T8GNULL_ALLOW_AMBIENT_AUTH: truthy }), true);
    }
  });

  it("buildBareChildEnv keeps only allowlisted essentials and gates ambient auth", () => {
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TERM: "xterm-256color",
      TZ: "UTC",
      USER: "alice",
      CARGO_HOME: "/host/.cargo",
      RUSTUP_HOME: "/host/.rustup",
      GOPATH: "/host/go",
      GIT_CONFIG_GLOBAL: "/host/.gitconfig",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
      OPENAI_API_KEY: "sk-sentinel-openai",
      ANTHROPIC_API_KEY: "sk-sentinel-anthropic",
      CURSOR_API_KEY: "cur-sentinel",
      AWS_ACCESS_KEY_ID: "AKIA-SENTINEL",
    };

    const bare = buildBareChildEnv(hostEnv, { platform: "darwin", injectTelemetryOptOut: true });
    assert.equal(bare.PATH, "/usr/bin:/bin");
    assert.equal(bare.LANG, "en_US.UTF-8");
    assert.equal(bare.LC_ALL, "en_US.UTF-8");
    assert.equal(bare.TERM, "xterm-256color");
    assert.equal(bare.TZ, "UTC");
    assert.isUndefined(bare.USER);
    assert.isUndefined(bare.CARGO_HOME);
    assert.isUndefined(bare.RUSTUP_HOME);
    assert.isUndefined(bare.GOPATH);
    assert.isUndefined(bare.GIT_CONFIG_GLOBAL);
    assert.isUndefined(bare.SSH_AUTH_SOCK);
    assert.isUndefined(bare.OPENAI_API_KEY);
    assert.isUndefined(bare.ANTHROPIC_API_KEY);
    assert.isUndefined(bare.CURSOR_API_KEY);
    assert.isUndefined(bare.AWS_ACCESS_KEY_ID);

    const darwinClaude = buildBareChildEnv(hostEnv, {
      platform: "darwin",
      preserveMacOsUser: true,
    });
    assert.equal(darwinClaude.USER, "alice");
    assert.isUndefined(darwinClaude.ANTHROPIC_API_KEY);

    const linuxClaude = buildBareChildEnv(hostEnv, {
      platform: "linux",
      preserveMacOsUser: true,
    });
    assert.isUndefined(linuxClaude.USER);

    const withAmbient = buildBareChildEnv(
      { ...hostEnv, T8GNULL_ALLOW_AMBIENT_AUTH: "1" },
      { platform: "linux" },
    );
    assert.equal(withAmbient.OPENAI_API_KEY, "sk-sentinel-openai");
    assert.equal(withAmbient.ANTHROPIC_API_KEY, "sk-sentinel-anthropic");
    assert.equal(withAmbient.CURSOR_API_KEY, "cur-sentinel");
    assert.equal(withAmbient.AWS_ACCESS_KEY_ID, "AKIA-SENTINEL");
    // Toolchain pointers stay stripped even with ambient auth enabled.
    assert.isUndefined(withAmbient.CARGO_HOME);
    assert.isUndefined(withAmbient.SSH_AUTH_SOCK);
    assert.isUndefined(withAmbient.GIT_CONFIG_GLOBAL);
  });
});
