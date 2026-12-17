# Installing and building `t8gnull` from source

`t8gnull` is distributed as source code with no prebuilt release binaries, package-manager formulas, or built-in auto-updaters. Build and install locally from a Git checkout.

## 1. Prerequisites

Install the required toolchain for your platform before cloning.

### All platforms

- Git and Bash
- `just` **1.59.0**
- Node.js **26.15.0**
- `pnpm` **12.29.0**
- `curl`, `tar` with `xz` support, and `shasum` or `sha256sum`
- Network access during initial dependency installation and first terminal WASM build (see [Offline / pre-seeded terminal build](#offline--pre-seeded-terminal-build) to supply Zig and terminal sources locally)

### macOS

- Xcode Command Line Tools (`xcode-select --install`) and `sandbox-exec`
- Rust and Cargo (`rustup`), with the host macOS target installed:
  ```sh
  # Apple silicon
  rustup target add aarch64-apple-darwin
  # Intel
  rustup target add x86_64-apple-darwin
  ```

### Linux

- GCC, `iproute2`, `util-linux`, `strace`, `curl`, `tar`, `xz-utils`
- Permission to create unprivileged user and network namespaces (`unshare -Urn`) for `just test-egress`
- On Debian or Ubuntu, install the build and tracing tools with
  ```sh
  sudo apt-get update
  sudo apt-get install -y gcc iproute2 util-linux strace curl tar xz-utils
  ```

## 2. Build and install

Clone the repository and run the locked install, build, and verification commands from the repository root:

```sh
git clone https://github.com/heuraxiom/t8gnull.git
cd t8gnull
just install
just check
```

What each step does:

- `just install` runs `VP_GIT_HOOKS=0 pnpm install --frozen-lockfile`, runs `just build`, verifies `apps/server/dist/bin.mjs` is executable, and optionally links the CLI or copies the macOS `.app` when destination environment variables are set.
- `just build` runs `pnpm build` (web, server, and Electron main/preload) and, on macOS, packages the unpacked `.app` bundle via `pnpm dist:desktop:artifact --platform mac --target dir --skip-build`.
- `just check` runs `just build`, `just audit-privacy`, and `just test-egress` (`T8GNULL_REQUIRE_OS_SANDBOX=1 pnpm test:egress`) in order.

### Optional CLI link and macOS app installation

Standard builds omit the browser cookie importer and its native keyring helper. To build with this capability, set `T8GNULL_DISABLE_BROWSER_IMPORT=0` for install, build and verification. Enabling import in Settings then grants access to browser data. On Debian or Ubuntu this optional build also needs `pkg-config` and `libsecret-1-dev`.

By default, the build outputs stay in the checkout. Package managers and compilers can use external caches and temporary directories. To expose the CLI on your `PATH` or copy the macOS `.app` during `just install`, set unused destinations first:

```sh
T8GNULL_BIN_DIR="$HOME/.local/bin" \
T8GNULL_APP_INSTALL_DIR="$HOME/Applications" \
just install
```

- `T8GNULL_BIN_DIR` creates a symlink at `"$T8GNULL_BIN_DIR/t8gnull"` pointing to `"$PWD/apps/server/dist/bin.mjs"`. It refuses to overwrite an existing file or different symlink. Keep the checkout in place while the symlink is in use.
- `T8GNULL_APP_INSTALL_DIR` (macOS only) stages, verifies `codesign`, and copies `t8gnull.app` to `"$T8GNULL_APP_INSTALL_DIR/t8gnull.app"`. It refuses to overwrite an existing destination and never stops or launches a running app.
- `T8GNULL_SKIP_APP_INSTALL=1` skips copying the macOS `.app` even if `T8GNULL_APP_INSTALL_DIR` is set.
- `CSC_IDENTITY_AUTO_DISCOVERY=false` can be set in headless or CI environments to disable signing identity auto-discovery during Electron packaging.

### Offline / pre-seeded terminal build

The browser terminal parser (`apps/web/scripts/build-libghostty-wasm.mjs`) builds with Zig **0.17.0** from the pinned terminal commit in [`native/libghostty-vt/VERSION`](../native/libghostty-vt/VERSION) (`573c4a21e02311ae87844af26b6a7a179f82858e`).

- Set `GHOSTTY_ZIG=/path/to/zig` to use a local Zig **0.17.0** binary instead of downloading the SHA-256-verified archive (the build also auto-detects `zig` on `PATH` if its version is `0.17.0`).
- Set `GHOSTTY_SOURCE_DIR=/path/to/ghostty-checkout` to export the pinned commit via `git archive` instead of downloading the source tarball. Your local checkout is never modified.

Note: Zig itself must still be able to resolve or read cached Zig dependencies for the pinned commit during the first WASM compilation. Once built, subsequent rebuilds reuse `apps/web/src/terminal/ghostty/generated/*.wasm` when their checksums match.

## 3. Built artifacts and launch

| Surface                      | Output path                     | Launch command                        |
| :--------------------------- | :------------------------------ | :------------------------------------ |
| CLI & local web server       | `apps/server/dist/bin.mjs`      | `node apps/server/dist/bin.mjs`       |
| Headless foreground server   | `apps/server/dist/bin.mjs`      | `node apps/server/dist/bin.mjs serve` |
| macOS `.app` (Apple silicon) | `release/mac-arm64/t8gnull.app` | `open release/mac-arm64/t8gnull.app`  |
| macOS `.app` (Intel)         | `release/mac/t8gnull.app`       | `open release/mac/t8gnull.app`        |

Platform-aware launch from the checkout root:

```sh
case "$(uname -s)-$(node -p process.arch)" in
  Darwin-arm64) open release/mac-arm64/t8gnull.app ;;
  Darwin-x64) open release/mac/t8gnull.app ;;
  Linux-*) node apps/server/dist/bin.mjs ;;
esac
```

Runtime profile and egress variables:

- `T8GNULL_HOME` — isolated profile directory (default: `~/.t8gnull`). Use a disposable directory for tests.
- `T8GNULL_STRICT_EGRESS=1` — enforces strict egress filtering on covered network calls.
- `T8GNULL_ALLOWED_EGRESS_HOSTS` — comma-separated allowlist of hosts or suffixes.
- `ERR_T8GNULL_EGRESS_BLOCKED` — structured error code returned on egress policy denial.

## 4. Verification checklist

Run these checks after building:

```sh
just check
node apps/server/dist/bin.mjs --version
```

On macOS, verify the packaged application signature:

```sh
case "$(node -p process.arch)" in
  arm64) app="release/mac-arm64/t8gnull.app" ;;
  x64) app="release/mac/t8gnull.app" ;;
esac
test -x "$app/Contents/MacOS/t8gnull"
codesign --verify --deep --strict "$app"
```

Additional targeted checks (optional):

- `just audit-privacy` — static manifest, lockfile, dependency, and built-asset audit.
- `just test-egress` — runtime firewall and OS-sandbox (`sandbox-exec` / `unshare -Urn`) verification.
- `pnpm typecheck` and `pnpm exec vp lint` — TypeScript and lint checks.

## 5. Upgrading and rebuilding

`t8gnull` has no built-in updater. Update by pulling source changes and rebuilding:

```sh
git pull --ff-only
just install
just check
```

If dependencies and lockfiles did not change, `just build` skips `pnpm install` and recompiles the workspace (and repacks the macOS `.app` on Darwin).

### Atomic `/Applications/t8gnull.app` replacement on macOS

To rebuild, verify `codesign`, gracefully quit a running `/Applications/t8gnull.app`, back up the previous bundle to `${T8GNULL_HOME:-$HOME/.t8gnull}/state/t8gnull.app.prev`, swap atomically into `/Applications/t8gnull.app`, refresh LaunchServices, and relaunch:

```sh
bash scripts/rebuild-app.sh
```

Useful flags:

- `--no-launch` — install without opening the app afterward.
- `--install-built` — install the already-built bundle from `release/` without rebuilding.
- `--skip-build` — skip `pnpm build` and repackage existing `dist/` outputs.
- `--check` — run `pnpm typecheck` before building.
- `--arch arm64|x64` — target a specific macOS architecture.

When `T8GNULL_APP_INSTALL_DIR` is set, `scripts/rebuild-app.sh` operates strictly in non-destructive mode: it installs only into an empty path and never replaces, quits, registers, or launches an app.

## 6. Uninstalling cleanly

`t8gnull` never modifies shell startup files, system Keychain entries, or LaunchAgents. To remove it completely:

1. Quit any running `t8gnull.app` or `t8gnull` server process.
2. Remove any CLI symlink created via `T8GNULL_BIN_DIR`:
   ```sh
   rm -f "${T8GNULL_BIN_DIR:-$HOME/.local/bin}/t8gnull"
   ```
3. Remove any installed macOS `.app` bundle (for example `/Applications/t8gnull.app` or `"$T8GNULL_APP_INSTALL_DIR/t8gnull.app"`).
4. Delete the cloned `t8gnull` repository directory.
5. Optionally remove profile state and history (default `~/.t8gnull`, or `$T8GNULL_HOME`):
   ```sh
   rm -rf "${T8GNULL_HOME:-$HOME/.t8gnull}"
   ```

## 7. Troubleshooting

- **`Refusing to overwrite ...` during `just install`:** `T8GNULL_BIN_DIR` and `T8GNULL_APP_INSTALL_DIR` fail closed by design. Remove the existing symlink or `.app` bundle first, pick a fresh directory, or use `bash scripts/rebuild-app.sh` (without `T8GNULL_APP_INSTALL_DIR`) to replace `/Applications/t8gnull.app`.
- **Missing Rust target on macOS:** Electron packaging requires Rust/Cargo and the target matching your Mac. Run `rustup target add aarch64-apple-darwin` (Apple silicon) or `rustup target add x86_64-apple-darwin` (Intel) and retry `just build`.
- **`GHOSTTY_ZIG must point to Zig 0.17.0`:** Check `"$GHOSTTY_ZIG" version`; it must print exactly `0.17.0`. Unset `GHOSTTY_ZIG` to let the build fetch the verified archive automatically.
- **`GHOSTTY_SOURCE_DIR` archive error:** Ensure the local Git repository contains commit `573c4a21e02311ae87844af26b6a7a179f82858e` (`git -C "$GHOSTTY_SOURCE_DIR" cat-file -t 573c4a21e02311ae87844af26b6a7a179f82858e`).
- **`just test-egress` fails on Linux with user-namespace errors:** `just test-egress` sets `T8GNULL_REQUIRE_OS_SANDBOX=1` and requires `unshare -Urn` plus `iproute2` and `strace`. Confirm unprivileged user namespaces are allowed by the host kernel and AppArmor policy.
- **Native dependency build failures on Linux:** Install `gcc` and check the compiler output for missing headers, then re-run `just install`.
