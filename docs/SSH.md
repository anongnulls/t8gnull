# Remote SSH hosts

`t8gnull` can connect from the desktop app to a Linux or macOS host over OpenSSH (`packages/ssh/src/tunnel.ts`, `apps/desktop/src/ssh/DesktopSshEnvironment.ts`), or you can tunnel a remote server manually with `ssh -L`.

## Why automatic remote downloads are disabled

`t8gnull` is built from source and does not download binaries automatically at runtime. The SSH launcher never runs `curl`, `wget`, or an archive fetcher on a remote host. If `t8gnull` is not already installed on the remote host, SSH bootstrap exits with an error instead of fetching binaries over the network.

## Remote executable lookup order

When the desktop client opens an SSH environment in packaged mode, the remote runner script (`~/.t8gnull/ssh-launch/<state-key>/run-t3.sh`) resolves the server binary in this exact order:

1. Exact versioned runtime matching the local app version (`apps/server/package.json`):
   `~/.t8gnull/runtime/versions/<version>/t8gnull`
2. Prepends each existing directory to `$PATH` (if not already present):
   - `~/.local/bin`
   - `~/.t8gnull/bin`
   - `/opt/homebrew/bin`
   - `/home/linuxbrew/.linuxbrew/bin`
   - `/usr/local/bin`
3. Searches the resulting `$PATH` for `t8gnull`, then falls back to `t8gnull-server`.
4. Exits non-zero if no executable is found.

> **Important (`node` on non-interactive SSH `PATH`):** `T8GNULL_BIN_DIR="$HOME/.local/bin" just install` symlinks `~/.local/bin/t8gnull` to `<checkout>/apps/server/dist/bin.mjs`, which begins with `#!/usr/bin/env node`. In packaged mode the runner script does not source interactive shell profiles (`~/.bashrc`, `~/.zshrc`) or version managers (`nvm`, `fnm`, `mise`, `asdf`). Ensure `node` 26.15.0 is reachable in one of the directories above or the default non-interactive SSH `PATH` — or install a small executable wrapper script (see Troubleshooting below).

## Remote host prerequisites (Linux and macOS)

Install these build and runtime prerequisites on the remote host before building from source:

- **Common (Linux and macOS):** Git, Bash, `just` 1.59.0, Node.js 26.15.0, `pnpm` 12.26.0, `curl`, `tar` with `xz` support, and `shasum` or `sha256sum`.
- **Terminal native build:** Zig 0.17.0 (point `GHOSTTY_ZIG` at an existing executable or let `just install` fetch the pinned toolchain; supply a local terminal checkout via `GHOSTTY_SOURCE_DIR` if needed).
- **Linux:** GCC, `pkg-config`, and `libsecret-1-dev` (Debian/Ubuntu) or equivalent libsecret development headers. Running `just check` also requires `iproute2`, `util-linux`, `strace`, and unprivileged user/network namespaces.
- **macOS remote:** Xcode Command Line Tools, `sandbox-exec`, and Rust with Cargo (matching macOS target).
- **SSH access:** OpenSSH server reachable via an entry in the local `~/.ssh/config` (discovered automatically by the desktop app) or a `user@host` target. Key-based authentication via `ssh-agent` is recommended.

## Building and installing on the remote host

Run these commands on the remote host. Keep the cloned checkout in place because `~/.local/bin/t8gnull` links directly to `apps/server/dist/bin.mjs`.

```sh
git clone https://github.com/tenignull/t8gnull.git
cd t8gnull
T8GNULL_BIN_DIR="$HOME/.local/bin" just install
```

Optional verification on the remote host (requires the Linux/macOS sandbox prerequisites listed above):

```sh
just check
```

To pin an exact versioned path for the highest-priority lookup slot (optional):

```sh
ver="$(node -p "require('./apps/server/package.json').version")"
mkdir -p "$HOME/.t8gnull/runtime/versions/$ver"
ln -s "$PWD/apps/server/dist/bin.mjs" "$HOME/.t8gnull/runtime/versions/$ver/t8gnull"
```

## Verifying remote SSH resolution

Run this from your **local** machine against the remote SSH host alias (`<host>`). It exercises the same non-interactive shell environment that the desktop SSH launcher uses:

```sh
ssh <host> 'PATH="$HOME/.local/bin:$HOME/.t8gnull/bin:/opt/homebrew/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:$PATH"; command -v t8gnull && t8gnull --version'
```

Expected result: the full path to `t8gnull` followed by the installed version string, with exit status `0`. Compare the printed version against your local `t8gnull` version (`node -p "require('./apps/server/package.json').version"`).

## Connecting and tunneling

### Desktop SSH environment (built-in)

1. Configure the host alias in `~/.ssh/config` on your local machine and verify passwordless or agent-backed login works.
2. In `t8gnull`, open **Add Environment → SSH** and select the discovered host alias (or enter `user@host`).
3. The launcher verifies the remote binary, starts (or adopts an already-running) `t8gnull serve --host 127.0.0.1 --port <port> --base-dir "$HOME/.t8gnull"` on the remote host (default port `3773`, scanning up to 200 ports), establishes an OpenSSH tunnel over loopback, and pairs the session.
4. Remote desktop previews route through the Electron `LoopbackTunnel` SOCKS5 proxy; explicit port forwards create separate local loopback listeners that should be stopped when no longer needed. See [docs/internals/05_remote.md](./internals/05_remote.md) for architecture details.

### Manual SSH loopback tunnel (browser or isolated `T8GNULL_HOME`)

The built-in SSH launcher always targets the remote account's default profile (`$HOME/.t8gnull`). To use a browser directly or an isolated remote profile (`T8GNULL_HOME`), run the server on the remote host and forward its loopback port manually:

```sh
# On the remote host:
T8GNULL_HOME="$HOME/.t8gnull-remote" T8GNULL_NO_BROWSER=1 \
  t8gnull serve --host 127.0.0.1 --port 3773

# On your local machine (separate terminal):
ssh -N -L 3773:127.0.0.1:3773 <host>
```

Then open `http://127.0.0.1:3773` locally or pair via **Add Environment → Remote link** using the pairing code printed by the remote server. Keep pairing links and codes private.

## Troubleshooting

- **`Remote host does not have t8gnull pre-installed on PATH`:**
  Verify `~/.local/bin/t8gnull` exists and is executable (`ls -l ~/.local/bin/t8gnull`), and that the source checkout it points to was not moved or deleted.
- **`env: node: No such file or directory` during SSH launch:**
  `node` is only on your interactive login `PATH` (for example inside `~/.nvm`, `~/.fnm`, or `~/.local/share/mise`). Either symlink Node 26.15.0 into `~/.local/bin/node`, or replace the `~/.local/bin/t8gnull` symlink with an executable wrapper:
  ```sh
  cat > "$HOME/.local/bin/t8gnull" <<'EOF'
  #!/bin/sh
  exec /absolute/path/to/node /absolute/path/to/t8gnull/apps/server/dist/bin.mjs "$@"
  EOF
  chmod +x "$HOME/.local/bin/t8gnull"
  ```
- **Version mismatch or database migration refusal:**
  Rebuild both local and remote checkouts from the same Git commit (`just build`). An older client intentionally refuses to downgrade a newer running remote server; if you pin `~/.t8gnull/runtime/versions/<version>/t8gnull`, update the symlink after rebuilding.
- **Inspecting remote launch logs and state:**
  Managed SSH launches store `server.log`, `port`, `pid`, `managed`, `launcher`, and `run-t3.sh` under `~/.t8gnull/ssh-launch/<state-key>/` (mode `0700`). Check the latest `server.log` if the remote server fails readiness probing.
- **Stale launch lock:**
  If a launch was abruptly killed (`SIGKILL`) and reports a held lock, inspect `~/.t8gnull/ssh-launch/.launch.lock` and `.launch.lock.break` on the remote host once you confirm no launch is running.
- **Strict egress on the remote host:**
  Set `T8GNULL_STRICT_EGRESS=1` and `T8GNULL_ALLOWED_EGRESS_HOSTS` in the remote server's environment when restricting outbound requests; denied requests surface `ERR_T8GNULL_EGRESS_BLOCKED`.
