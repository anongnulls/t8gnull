# Network activity and privacy in t8gnull

This document summarizes the network controls implemented in `t8gnull`, what outbound requests can occur during builds or interactive use, and what the repository's automated checks cover. It describes static source rules and local test harnesses rather than live network captures from production provider subscriptions.

## What can leave the machine

Cloning, installing dependencies and building can contact source hosts, registries or distribution mirrors for pnpm packages, Zig components, terminal source, Cargo crates and Electron packaging dependencies. These services can see your IP address, requested artifacts and client metadata. Treat build traffic separately from application use.

| Trigger                                                                    | Component and recipient                                                                                                                    | Information and limits                                                                                                                              |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open a workspace, resume a session or use the terminal                     | The browser or app sends project selections, drafts, commands and session requests to the selected server.                                 | The local server uses loopback by default. A remote environment moves workspace access and execution to that host.                                  |
| Configure a provider, sign in or inspect usage                             | The [driver](apps/server/src/provider/builtInDrivers.ts), client or SDK may communicate with the provider's identity and account services. | Account identifiers, authorization data and plan usage. Downloading a client can also disclose platform and version information to its distributor. |
| Start or resume a turn                                                     | The server passes context to the selected client or SDK, which may send it to the model service.                                           | Prompt, thread history, project instructions, attachments, selected files and tool results. The client can add its own context.                     |
| Use Git, SSH, a terminal, an agent tool or a configured remote integration | The selected executable or service communicates with its configured hosts.                                                                 | Repository data, commands, credentials and any files the program can read. A local shell runs with the permissions of its account.                  |
| Open an interactive preview or delegate browser work                       | The preview engine contacts the chosen site and the resources it embeds.                                                                   | Page requests, IP address, cookies, form input and navigation data. Review preview permissions before granting access to a signed-in page.          |

A provider can require sign-in, metering and client identifiers. A native client may also perform its own reporting. The required and optional traffic for each plan remains unverified. An opt-out preference or a successful API-key request cannot establish what happens with a subscription. Check the client, plan and provider policy before sending sensitive work.

Codex runs a separate process for account setup. After sign-in, refreshing the provider can load models, skills and usage information. The native client can populate plugin and app caches inside the selected provider home, even before you start a task. Cache size does not measure network traffic. Check the client’s plugin settings before connecting an account. Task sessions keep the plugins you configured.

## Request controls

Every built-in provider driver runs inside an isolated profile directory under `<T8GNULL_HOME>/providers/<driver>/` (additional instances under `<T8GNULL_HOME>/providers/<driver>/instances/<sha256>`), constructed by [the environment builder](packages/provider-core/src/server/instanceEnvironment.ts) and [the bare child allowlist](packages/shared/src/brand.ts). Subprocesses receive synthetic `HOME`, `USERPROFILE`, `XDG_*`, and `TMPDIR` paths inside that directory, with vendor CLI installs confined to `<T8GNULL_HOME>/tools/bin`. On macOS, Claude retains `USER` and receives an isolated per-profile file keychain (`<synthetic HOME>/Library/Keychains/isolated.keychain-db`, unlocked via a companion `0600` `.keychain-pass` and scoped via `<synthetic HOME>/Library/Preferences/com.apple.security.plist` by [the isolated macOS keychain helper](packages/provider-core/src/server/isolatedMacOsKeychain.ts)) so Claude CLI sign-in, token refresh, and sign-out work without touching the host Login Keychain.

By default, provider subprocesses do not inherit host provider or cloud authentication variables (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `GEMINI_API_KEY`, `CURSOR_API_KEY`, `KIRO_API_KEY`, `AWS_*`, `GOOGLE_CLOUD_*`, `HF_TOKEN`, and similar keys) or host toolchain pointers (`CARGO_HOME`, `RUSTUP_HOME`, `GOPATH`, `GIT_CONFIG_GLOBAL`, `SSH_AUTH_SOCK`). Set `T8GNULL_ALLOW_AMBIENT_AUTH=1` before starting the server to opt into inheriting ambient provider and cloud authentication variables; toolchain variables remain stripped and synthetic `HOME`/`XDG_*` isolation remains active. Session, skill, MCP, and usage scanners read only the isolated provider directories, active project workspace, and any explicit per-instance paths configured in Settings. Choosing a custom provider home path or enabling `T8GNULL_ALLOW_AMBIENT_AUTH=1` can expose existing accounts or settings to that client. Sign-in success and native network behavior remain unverified.

The [Node guard](packages/shared/src/security/egressFirewall.ts) restricts covered requests to loopback by default. To grant extra destinations, `T8GNULL_ALLOWED_EGRESS_HOSTS` accepts comma-separated hostnames. A leading dot includes the domain and subdomains. `T8GNULL_STRICT_EGRESS=1` ignores those extra destinations. These controls do not automatically apply to separately launched clients.

[Electron policy](apps/desktop/src/security/electronLockdown.ts) applies to the main session. [Preview sessions](apps/desktop/src/preview/DualPartitionSecurity.ts) have separate storage and permissions. Review saved grants in Privacy & Security. Page content, browser extensions and native helpers require separate observation.

`ERR_T8GNULL_EGRESS_BLOCKED` indicates a rejected request. A rejection still means a request was attempted. Application checks cover selected APIs. Native code, subprocesses and services reached through a local proxy can make their own connections. A local model can also invoke a network tool. Use a separate OS account or virtual machine when a task needs stronger isolation.

### Project skills and Cursor tools

The server looks for project skills in the selected workspace. For fx, it skips parent directories. The fx, Claude and Cursor scanners resolve project links before reading skills and skip targets outside that workspace. Selecting your home folder or an alias of it does not turn your personal skill directories into project sources.

When project tools are enabled, the server skips Cursor MCP settings that resolve outside the project. Provider profiles and explicitly configured search paths are separate sources. A native client you start can apply its own discovery rules. Review those settings before opening a project that contains links to other directories.

### Codex account selection

The server rejects legacy managed Codex tasks because their account helper is unavailable. A saved profile can still appear in the account list. To use the native client, select **Use existing CLI** in the Codex provider settings if your policy allows it. Review the provider home and the signed-in account before sending a task. Switching profiles can change which conversations and local settings are available. Live task and resume checks remain open.

### Managed client downloads

For Antigravity you can use an existing local `agy` executable. To download or update a managed copy, review the two entries for [the release selector](apps/server/src/provider/antigravityCliRelease.ts) in [the network action list](strip-manifest.json). The first request asks Google for a release matching the operating system and CPU. The second downloads the selected version. Both expose the requesting IP address. The installer checks the package hash against the manifest. Under the default request policy, these downloads need the two exact hostnames in `T8GNULL_ALLOWED_EGRESS_HOSTS` before starting the server. A host grant applies to other covered requests to the same host until you remove it and restart. Managed installation remains unverified.

### Worktree cleanup

An automatic cleanup keeps a worktree if checking its merge or unchanged status would require a network remote. A local file remote can still be checked. Automatic cleanup also skips worktrees that need an approved project removal command. Run manual cleanup to allow that command. Choosing **Delete now** in storage settings can contact your configured Git remote and remove eligible data. Review the active rules before running it.

## Changes you can inspect

The [source host registry](apps/server/src/sourceControl/builtInDrivers.ts) has no remote adapters. Local Git and user-requested Git transfers remain available. Integrated host sign-in, issue lookup and pull request review through those adapters are unavailable.

The fork removes the mobile clients, hosted relay and issue tracker packages. [Compatibility packages](packages/) retain interfaces for translation and feature flags. A package name or import can remain even when its implementation has changed. The development lockfile exception for `playwright-core` supports browser tests.

The web build compiles a terminal parser from the [pinned source revision](native/libghostty-vt/VERSION) and a Markdown parser from [local source](apps/web/deps/words/). After installing dependencies, run `pnpm --dir apps/web build:wasm`. The [terminal builder](apps/web/scripts/build-libghostty-wasm.mjs) checks the expected hashes of `ghostty-vt.wasm` and `ghostty-write-pty.wasm` under `apps/web/src/terminal/ghostty/generated/`. Run `node scripts/build-pierre-words.ts --verify` to check `apps/web/deps/words/dist/words.wasm` and related outputs. These checks cover specific files.

The path, dependency, and host rules live in [strip-manifest.json](strip-manifest.json), and fork-owned files are listed in [fork-stubs-manifest.json](fork-stubs-manifest.json). Under `scrubbed-baseline` history mode (`gnull-contract.json`), raw upstream commit objects are intentionally omitted from `.git/objects`; to inspect the full tree difference against the recorded upstream baseline (`v0.1.15`, `4a68c84103da3859d8b363a009216590b1b795ed`), clone the upstream repo into a separate temporary directory and compare trees with `diff -ru --exclude=.git <upstream-dir> .`.

## Running the local checks

Build the workspace first (see [README.md](README.md)), then run the static and runtime checks with a disposable `T8GNULL_HOME`:

```sh
T8GNULL_HOME="$(mktemp -d)" just audit-privacy
T8GNULL_HOME="$(mktemp -d)" just test-egress
```

- `just audit-privacy` checks manifests, lockfiles, WASM checksums, and compiled server/web/desktop outputs.
- `just test-egress` runs `scripts/test-egress.ts` with `T8GNULL_REQUIRE_OS_SANDBOX=1` (network namespaces and `strace` on Linux, `sandbox-exec` on macOS). It tests CLI startup, local HTTP/WebSocket handling, terminal streaming, provider stubs, a short idle window, request-header filtering, and a sentinel-leak regression suite covering all built-in driver environments, scanners, and `T8GNULL_ALLOW_AMBIENT_AUTH=1`. It does not observe external provider CLIs, live user previews, or full packaged desktop workflows.

## Manual inspection tips

When auditing a real Electron or browser workflow manually:

- Start from a clean temporary `T8GNULL_HOME` and verify your packet/socket observer captures a known local test request first.
- Observe the Electron desktop app and standalone browser UI independently across fresh start, returning profile, idle wait, and active provider turns.
- Compare external CLI providers directly against running them through `t8gnull` under the same account and settings so provider-native traffic is separated from server traffic.
- Report unexpected outbound requests privately following [SECURITY.md](SECURITY.md) with a minimal synthetic reproduction.

## Checking a clean checkout

CI runs `pnpm audit --audit-level=low` before installing the workspace. This online check sends dependency names and versions to the configured registry. It covers both production and development packages in the lockfile. A passing result means the registry reported no matching advisories at that time.

Before installing dependencies, run `node scripts/audit-privacy.ts --allow-missing-dist`.
This mode checks the source, pinned binary hashes and a combined SHA-256 digest of the package manifests, dependency patches, pnpm hook, workspace configuration, lockfile and stripping policy. It rejects partial installations and build directories. Review any changes to those inputs before updating the digest in the audit script. Run `just check` after installation to validate the dependency graph, installed licenses, rendered icons, generated assets, compiled outputs and runtime controls.
