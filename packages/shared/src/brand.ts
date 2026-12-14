/**
 * Canonical external, user-facing, OS, and packaging identity constants for t8gnull.
 * Internal TypeScript workspace package scopes (@t3tools/*) and oxlint rules (t3code/*)
 * are intentionally left unchanged to keep upstream merges clean.
 */

export const BRAND = {
  name: "t8gnull",
  displayName: "t8gnull",
  appBundleName: "t8gnull.app",
  bundleId: "dev.t8gnull.app",
  devBundleId: "dev.t8gnull.app.dev",
  urlScheme: "t8gnull",
  urlSchemePrefix: "t8gnull://",
  cliBin: "t8gnull",
  helperServerBin: "t8gnull-server",
  dataDirName: ".t8gnull",
  userDataDirProd: "t8gnull-v2",
  userDataDirDev: "t8gnull-dev",
  projectConfigFile: "t8gnull.json",
  systemdServiceUnit: "t8gnull.service",
  launchdLabel: "dev.t8gnull.service",
  tempDirPrefix: "t8gnull-",
  linuxPolicyPath: "/etc/t8gnull/policy.json",
  macosPolicyPath: "/Library/Application Support/t8gnull/policy.json",
  iconName: "t8gnull",
  previewUserPartition: "persist:t8gnull-preview-user",
  previewAgentPartitionPrefix: "temp:t8gnull-preview-agent-",
  clientInfoName: "t8gnull",
  envPrefix: "T8GNULL_",
  legacyEnvPrefix: "T3CODE_",
} as const;

/**
 * Env vars stripped from spawned AI agent CLIs and terminal shells to prevent
 * internal host configuration, telemetry opt-ins, or upstream identity strings leaking.
 */
export const CHILD_STRIPPED_ENV_KEYS = [
  "CLAUDE_CODE_ENTRYPOINT",
  "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "NODE_USE_ENV_PROXY",
] as const;

export const CHILD_STRIPPED_ENV_PREFIXES = ["T8GNULL_", "T3CODE_", "T3_", "OTEL_"] as const;

/**
 * Default opt-out telemetry environment variables injected into spawned AI coding CLIs
 * when child CLI telemetry opt-out is enabled (default: ON, toggleable in Settings).
 */
export const CHILD_TELEMETRY_OPTOUT_ENV: Readonly<Record<string, string>> = {
  DO_NOT_TRACK: "1",
  DISABLE_TELEMETRY: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  POSTHOG_DISABLED: "1",
  OTEL_SDK_DISABLED: "true",
  CODEX_DISABLE_TELEMETRY: "1",
};

let childTelemetryOptOutPolicyReader: ((baseDir?: string) => boolean) | undefined;

export function registerChildTelemetryOptOutPolicyReader(
  reader: ((baseDir?: string) => boolean) | undefined,
): void {
  childTelemetryOptOutPolicyReader = reader;
}

/** Keep explicit runtime settings and discard inherited legacy settings before CLI dispatch. */
export function applyT8gnullEnvAdapter(
  env: Record<string, string | undefined> = process.env,
): void {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith(BRAND.legacyEnvPrefix)) delete env[key];
  }
}

/**
 * Opt-in environment flag allowing ambient host provider/cloud credentials to be forwarded
 * to spawned harnesses or read by providers. Disabled by default.
 */
export const AMBIENT_AUTH_ENV_KEY = "T8GNULL_ALLOW_AMBIENT_AUTH" as const;

const TRUTHY_ENV_PATTERN = /^(?:1|true|yes|on)$/i;

/** Returns true only when `T8GNULL_ALLOW_AMBIENT_AUTH` is explicitly enabled (`1|true|yes|on`). */
export function isAmbientAuthAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[AMBIENT_AUTH_ENV_KEY];
  return typeof raw === "string" && TRUTHY_ENV_PATTERN.test(raw.trim());
}

const BARE_HARNESS_ALLOWED_KEYS = new Set([
  "PATH",
  "LANG",
  "TERM",
  "COLORTERM",
  "TZ",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "NO_COLOR",
  "FORCE_COLOR",
]);

const BARE_HARNESS_WINDOWS_KEYS = new Set(["SYSTEMROOT", "COMSPEC", "PATHEXT", "WINDIR"]);

const BARE_HARNESS_MACOS_USER_KEYS = new Set(["USER", "LOGNAME"]);

const AMBIENT_AUTH_ALLOWED_KEYS = new Set([
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
  "KIRO_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
  "MOONSHOT_API_KEY",
  "KIMI_API_KEY",
  "META_API_KEY",
  "OPENCODE_API_KEY",
  "HF_TOKEN",
  "COPILOT_GITHUB_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
]);

const AMBIENT_AUTH_ALLOWED_PREFIXES = ["AWS_", "AZURE_", "GOOGLE_CLOUD_", "CLOUDSDK_"] as const;

export function isAmbientAuthEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (AMBIENT_AUTH_ALLOWED_KEYS.has(upper)) return true;
  return AMBIENT_AUTH_ALLOWED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export interface BareChildEnvOptions {
  readonly platform?: NodeJS.Platform;
  readonly preserveMacOsUser?: boolean;
  readonly allowAmbientAuth?: boolean;
  readonly injectTelemetryOptOut?: boolean;
  readonly baseDir?: string;
}

/**
 * Builds a strict bare allowlist environment for spawning external AI harnesses.
 * Never forwards host dev-toolchain pointers (CARGO_HOME, RUSTUP_HOME, GOPATH,
 * GIT_CONFIG_GLOBAL, SSH_AUTH_SOCK) or ambient provider/cloud secrets unless
 * `T8GNULL_ALLOW_AMBIENT_AUTH` is explicitly enabled.
 */
export function buildBareChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  options?: BareChildEnvOptions,
): Record<string, string> {
  const platform = options?.platform ?? "linux";
  const windows = platform === "win32";
  const preserveMacOsUser = platform === "darwin" && options?.preserveMacOsUser === true;
  const allowAmbientAuth = options?.allowAmbientAuth ?? isAmbientAuthAllowed(baseEnv);
  const out: Record<string, string> = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if ((CHILD_STRIPPED_ENV_KEYS as readonly string[]).includes(key)) continue;
    if (CHILD_STRIPPED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;

    const allowed =
      (windows ? BARE_HARNESS_ALLOWED_KEYS.has(upper) : BARE_HARNESS_ALLOWED_KEYS.has(key)) ||
      (windows ? upper.startsWith("LC_") : key.startsWith("LC_")) ||
      (windows && BARE_HARNESS_WINDOWS_KEYS.has(upper)) ||
      (preserveMacOsUser && BARE_HARNESS_MACOS_USER_KEYS.has(key)) ||
      (allowAmbientAuth && isAmbientAuthEnvKey(key));

    if (allowed) {
      out[key] = value;
    }
  }

  const injectOptOut =
    options?.injectTelemetryOptOut ??
    (baseEnv.T8GNULL_CHILD_TELEMETRY_OPTOUT !== "0" &&
      (childTelemetryOptOutPolicyReader?.(options?.baseDir) ?? true));
  if (injectOptOut) {
    for (const [key, value] of Object.entries(CHILD_TELEMETRY_OPTOUT_ENV)) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Sanitizes an environment map before spawning an external AI coding agent CLI.
 */
export function sanitizeAgentChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  options?: { readonly injectTelemetryOptOut?: boolean; readonly baseDir?: string },
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if ((CHILD_STRIPPED_ENV_KEYS as readonly string[]).includes(key)) continue;
    if (CHILD_STRIPPED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    out[key] = value;
  }
  const injectOptOut =
    options?.injectTelemetryOptOut ??
    (baseEnv.T8GNULL_CHILD_TELEMETRY_OPTOUT !== "0" &&
      (childTelemetryOptOutPolicyReader?.(options?.baseDir) ?? true));
  if (injectOptOut) {
    for (const [key, value] of Object.entries(CHILD_TELEMETRY_OPTOUT_ENV)) {
      out[key] = value;
    }
  }
  return out;
}
