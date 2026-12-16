# t8gnull

> **Unofficial Community Fork & Non-Affiliation Notice:** `t8gnull` is an independent, unofficial [MIT-licensed](LICENSE) community fork of [pingdotgg/t3code](https://github.com/pingdotgg/t3code) (upstream copyright T3 Tools, Inc.). It is not affiliated with, endorsed by, or sponsored by T3 Tools, Inc. or any model provider.

> **100% Source-Only — Zero Prebuilt Binaries — No Official npm, PyPI, crates.io, or Homebrew Packages:** The only canonical source repository is `https://github.com/tenignull/t8gnull`. Do not install prebuilt binaries or third-party package registry listings claiming to be `t8gnull`. Verify signed Git commits and tags locally with `git verify-tag` / `git verify-commit` (never GitHub `/archive/*.tar.gz` tarballs) against the maintainer SSH signing key fingerprint `SHA256:yJPC2aYXhYq53vJzoT/TAvcXEIQxAEfV1hEb5jPm0Fs`.

Before building, [verify the baseline tag and current commit](SECURITY.md#verify-a-fresh-clone).

> **Non-Redistributable Local `.app` Build Notice:** Local builds from source install third-party dependencies including `@anthropic-ai/claude-agent-sdk` (unmodified, externalized in `node_modules` with Anthropic's verbatim `LICENSE.md`, governed by Anthropic Commercial / SDK Terms) and Electron/Chromium (including LGPL-2.1+ `libffmpeg.dylib`). Locally built `.app` bundles are for personal local use only and must not be redistributed. See [NOTICE](NOTICE) and [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt).

A coding workspace for the browser and Electron. A local Node.js server manages agent sessions, Git worktrees, and terminals.

## Build and run from source

Prerequisites for building locally on macOS or Linux:

- Use Git, Bash, just 1.59.0, Node.js 26.15.0, pnpm 12.29.0, curl, tar with xz support and either shasum or sha256sum.
- On macOS use Xcode Command Line Tools and `sandbox-exec`, plus Rust with Cargo and a matching macOS target.
- Linux checks need GCC, `iproute2`, `util-linux`, `strace` and permission to use user and network namespaces.

```sh
git clone https://github.com/tenignull/t8gnull.git
cd t8gnull
just install
just build
just check
case "$(uname -s)-$(node -p process.arch)" in
  Darwin-arm64) open release/mac-arm64/t8gnull.app ;;
  Darwin-x64) open release/mac/t8gnull.app ;;
  Linux-*) node apps/server/dist/bin.mjs ;;
esac
```

`just install` resolves locked dependencies and builds from source. Allow network access for dependencies and build tools. Use `just build` for subsequent builds. `just check` rebuilds and runs the static and runtime checks.

The terminal build uses Zig 0.17.0. Set `GHOSTTY_ZIG` to an existing executable or let the build download the pinned toolchain. It also fetches the pinned terminal source and Zig dependencies. To supply the source locally, point `GHOSTTY_SOURCE_DIR` at a Git checkout containing the [required commit](native/libghostty-vt/VERSION).

The macOS build writes `release/mac-arm64/t8gnull.app` on Apple silicon and `release/mac/t8gnull.app` on Intel. To create a command link, set `T8GNULL_BIN_DIR` before `just install`. To copy the app on macOS, set `T8GNULL_APP_INSTALL_DIR`. Choose unused destinations. Keep the checkout in place for linked commands.

For full build, linking, offline and troubleshooting steps, see [docs/INSTALL.md](docs/INSTALL.md). For remote SSH host setup, see [docs/SSH.md](docs/SSH.md).

## First use

Earlier releases shared some browser storage keys with other apps on the same origin. This release leaves those records untouched and starts with separate drafts, history, preferences and permissions. To review earlier prompt text, use the same browser profile and address, then choose Settings → Privacy & security → Local prompt recovery → Review text. Copy only your own text. Attachments and permissions are never imported.

- On macOS, ⌘W closes the active panel or terminal first. When neither is open, it hides the window. Click the Dock icon to resume. To quit, hold ⌘Q for about 1.2 seconds or press it twice within half a second. Change this in Settings → General → Quit shortcut, or choose Quit from the app menu.
- Run `node apps/server/dist/bin.mjs` to open the browser on either platform. Add `serve` for a foreground server without a browser. Keep pairing details private.
- Open a trusted project. Configure a provider in Settings and review its executable, sign-in method and workspace access before starting a turn. Native controls such as the desktop folder picker require the app.
- The [driver list](apps/server/src/provider/builtInDrivers.ts) includes Codex, Claude, Antigravity, Muse, Grok Build, Kiro, fx, OpenCode, Pi, and local ACP Registry agents. Have a compatible client available. Use a local `agy` executable for Antigravity. The [Grok Build adapter](packages/provider-cursor/src/server/sdk.ts) needs a separately installed `@cursor/sdk`. Set `T8GNULL_CURSOR_SDK_PATH` to its location.
- Every built-in provider driver runs with an isolated synthetic `HOME`, `XDG_*`, and `TMPDIR` under `<T8GNULL_HOME>/providers/<driver>/` (extra instances under `instances/<sha256>`), and vendor CLI installers write to `<T8GNULL_HOME>/tools/bin`. Choose a custom provider home path or instance environment override only if you intentionally want a driver to read another directory.
- Provider subprocesses start from a bare environment allowlist that strips ambient provider/cloud credentials and host toolchain variables by default. Set `T8GNULL_ALLOW_AMBIENT_AUTH=1` before starting the server only if you explicitly want subprocesses to inherit ambient provider or cloud authentication variables. See [PRIVACY_AUDIT.md](PRIVACY_AUDIT.md#request-controls).
- The remote ACP registry is disabled. Local ACP integration, managed downloads and cross-provider handoffs remain unverified.
- Thread worktree preparation skips Git hooks and optional filters. A required filter such as Git LFS can prevent checkout. Automatically refreshing an existing thread checkout requires Git 2.42 or later and stops if rollback would change the original file contents. Initialize submodules and run any needed filters yourself after reviewing the repository. For projects that need those steps before launch, prepare a trusted checkout first and use it as the thread workspace.
- If a checkout is interrupted, preserve any partial files first. Wait for active Git operations to finish. Never clear another user’s worktree or index lock. Verify the registered repository, branch and contents before finishing the checkout manually. Pending setup can resume only for the same worktree registration.
- If an upgrade or interrupted recovery leaves an unverified setup marker, automatic setup pauses. Verify the repository, branch and files in each original checkout. Review and complete any outstanding project setup manually. Once you have confirmed it succeeded, remove only the marker file named in the error and retry the turn. Keep the worktree and Git metadata intact.
- For custom worktree commands in `t8gnull.json`, review the script before approving it. Update any earlier variable names to `T8GNULL_PROJECT_ROOT`, `T8GNULL_WORKTREE_ROOT`, `T8GNULL_WORKTREE_PROJECT_PATH`, `T8GNULL_WORKTREE_BRANCH`, `T8GNULL_WORKTREE_BASE` and `T8GNULL_WORKTREE_REPOSITORIES`. Setup and teardown scripts can use `T8GNULL_WORKTREE_PATH`. To select an interactive shell use `T8GNULL_TERMINAL_SHELL`. Existing project files and scripts are left untouched.
- If you maintain a tool allowlist, review the built-in MCP server names `0-local` and `0-local-direct` and the tools you intend to allow. Restart active sessions after changing provider policy.
- For a Codex subscription, open **Settings → Providers → Codex**, select **Use existing CLI** and confirm the provider home belongs to the intended account. Legacy managed profiles cannot start tasks. Sign in through the selected CLI in its isolated profile. A saved account or a successful sign-in alone does not establish that the account can run a task.
- Use Git locally or choose an explicit fetch or pull. The built-in remote hosting adapters are absent, so their account sign-in, issue lookup and pull request tools are unavailable.
- Device automation and the built-in feedback submission tool are unavailable. To report a problem, follow [the reporting guide](SECURITY.md).
- The fork omits the mobile clients, hosted relay, desktop updater and bundled Jira and Linear integrations. Rebuild from source to update.

## Profiles and network controls

Set `T8GNULL_HOME` to store configuration and state outside the default `~/.t8gnull` directory. Keep profile directories and diagnostic logs private; changing `T8GNULL_HOME` only relocates state and does not sandbox process permissions.

Once you start a turn or run a tool, the configured provider, CLI, or preview page handles its own requests and can receive prompts, files, and tool output. See [PRIVACY_AUDIT.md](PRIVACY_AUDIT.md) for the request controls, covered surfaces, and automated check boundaries, and [SECURITY.md](SECURITY.md) for private issue reporting.

## Source and license

`t8gnull` is an independent [MIT-licensed](LICENSE) fork of [pingdotgg/t3code](https://github.com/pingdotgg/t3code). The recorded upstream baseline `v0.1.15` is `4a68c84103da3859d8b363a009216590b1b795ed` (tracked in [gnull-contract.json](gnull-contract.json) and [strip-manifest.json](strip-manifest.json) under `scrubbed-baseline` history mode).

[Build reference](AGENTS.md) · [Architecture](ARCHITECTURE.md) · [Performance](PERF_LEDGER.md) · [Notice](NOTICE) · [Contributing](CONTRIBUTING.md) · [Third-party notices](THIRD_PARTY_LICENSES.txt)
