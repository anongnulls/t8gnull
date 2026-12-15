import { BRAND } from "./brand.ts";
import { trimEndChars } from "./String.ts";

/**
 * The vendors' own install scripts for the CLIs t8gnull can set up on first run. The server runs
 * these and the clients show them, so both read this one table. None needs Node or sudo.
 */
const VENDOR_CLI_INSTALL_COMMANDS = {
  claudeAgent: {
    binary: "claude",
    posix: "curl -fsSL https://claude.ai/install.sh | bash",
    windows: "irm https://claude.ai/install.ps1 | iex",
  },
  codex: {
    binary: "codex",
    // CODEX_NON_INTERACTIVE skips the script's "Start Codex now?" prompt.
    posix: "curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh",
    windows: "$env:CODEX_NON_INTERACTIVE='1'; irm https://chatgpt.com/codex/install.ps1 | iex",
  },
  antigravity: {
    binary: "agy",
    posix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    windows: "irm https://antigravity.google/cli/install.ps1 | iex",
  },
} as const;

export type VendorCliInstallDriver = keyof typeof VENDOR_CLI_INSTALL_COMMANDS;

export function vendorCliInstallCommand(
  driver: VendorCliInstallDriver,
  platform: "darwin" | "linux" | "windows" | "unknown",
): string {
  const commands = VENDOR_CLI_INSTALL_COMMANDS[driver];
  return platform === "windows" ? commands.windows : commands.posix;
}

export function vendorCliBinary(driver: VendorCliInstallDriver): string {
  return VENDOR_CLI_INSTALL_COMMANDS[driver].binary;
}

function readEnvValue(env: NodeJS.ProcessEnv, name: string, windows: boolean): string | undefined {
  return (
    (windows
      ? Object.entries(env).findLast(([key]) => key.toUpperCase() === name)?.[1]
      : env[name]
    )?.trim() || undefined
  );
}

function resolveForkBaseDirectory(input: {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly baseDir?: string;
}): string {
  const windows = input.platform === "win32";
  const sep = windows ? "\\" : "/";
  const explicit = input.baseDir?.trim() || readEnvValue(input.env, "T8GNULL_HOME", windows);
  if (explicit) {
    if (explicit === "~") return input.home;
    if (explicit.startsWith("~/") || (windows && explicit.startsWith("~\\"))) {
      const trimmedHome = trimEndChars(input.home, "/\\");
      return `${trimmedHome}${sep}${explicit.slice(2)}`;
    }
    return trimEndChars(explicit, "/\\");
  }
  const trimmedHome = trimEndChars(input.home, "/\\");
  return `${trimmedHome}${sep}${BRAND.dataDirName}`;
}

/**
 * Confined vendor CLI install binary directory (`<baseDir>/tools/bin`).
 * Vendor installers run with an isolated synthetic HOME/LOCALAPPDATA and their binaries
 * are linked or installed into `<baseDir>/tools/bin`, never into host `~/.local/bin`.
 */
export function vendorCliToolsBinDir(input: {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly baseDir?: string;
}): string {
  const sep = input.platform === "win32" ? "\\" : "/";
  const baseDir = resolveForkBaseDirectory(input);
  return `${baseDir}${sep}tools${sep}bin`;
}

export function vendorCliInstallDirectories(input: {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly baseDir?: string;
}): ReadonlyArray<string> {
  return [vendorCliToolsBinDir(input)];
}
