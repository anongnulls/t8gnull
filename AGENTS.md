# t8gnull

## Install, build and run

Use Git, Bash, just 1.59.0, Node.js 26.15.0, pnpm 12.26.0, curl, tar with xz support and either shasum or sha256sum. The terminal build downloads Zig 0.17.0 unless a matching toolchain is available.
On macOS use Xcode Command Line Tools and `sandbox-exec`, plus Rust with Cargo and a matching macOS target.
Linux checks need GCC, `iproute2`, `util-linux`, `strace` and permission to use user and network namespaces.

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

- The macOS build writes `release/mac-arm64/t8gnull.app` on Apple silicon and `release/mac/t8gnull.app` on Intel.
- Run `node apps/server/dist/bin.mjs` for the browser or add `serve` for headless use.
- To create a command link, set `T8GNULL_BIN_DIR` before `just install`. To copy the app on macOS, set `T8GNULL_APP_INSTALL_DIR`. Choose unused destinations. Keep the checkout in place for linked commands.

- See [docs/INSTALL.md](docs/INSTALL.md) for full build options and [docs/SSH.md](docs/SSH.md) for SSH setup.

## Local settings

- `T8GNULL_HOME` sets the profile directory (default `~/.t8gnull`). Use a new directory for tests.
- `T8GNULL_ALLOW_AMBIENT_AUTH=1` opts into forwarding host provider and cloud authentication variables to isolated provider subprocesses (default off; driver `HOME`/`XDG_*` directories remain isolated under `<T8GNULL_HOME>/providers/<driver>/`).
- `T8GNULL_STRICT_EGRESS=1` restricts covered network requests. See [network scope](PRIVACY_AUDIT.md).
- `T8GNULL_ALLOWED_EGRESS_HOSTS` takes comma-separated hosts or suffixes. Extra destinations are ignored in strict mode.
- `ERR_T8GNULL_EGRESS_BLOCKED` identifies a policy denial.
- `just check` runs the build, static audit and runtime tests. The tests set `T8GNULL_REQUIRE_OS_SANDBOX=1`.

## Development notes

- Use a disposable `T8GNULL_HOME` directory when running local tests or experiments.
- Keep profile state, credentials, and raw logs out of commits and issue reports.
- Run `pnpm typecheck`, `pnpm exec vp lint`, and `just check` after source changes.
- Follow [SECURITY.md](SECURITY.md) for sensitive or network-policy issues.
