set shell := ["bash", "-euo", "pipefail", "-c"]
set default-list := true

# Install locked dependencies and build locally. External destinations are optional.
install:
    #!/usr/bin/env bash
    set -euo pipefail
    VP_GIT_HOOKS=0 pnpm install --frozen-lockfile
    just build
    cli="$PWD/apps/server/dist/bin.mjs"
    test -x "$cli"
    if [[ -n "${T8GNULL_BIN_DIR:-}" ]]; then
        link="$T8GNULL_BIN_DIR/t8gnull"
        mkdir -p "$T8GNULL_BIN_DIR"
        if [[ ! -L "$link" || "$(readlink "$link")" != "$cli" ]]; then
            if [[ -e "$link" || -L "$link" ]]; then
                echo "Refusing to overwrite $link" >&2
                exit 1
            fi
            ln -s "$cli" "$link"
            echo "Linked $link to $cli"
        fi
    fi
    if [[ "$(uname -s)" == Darwin && -n "${T8GNULL_APP_INSTALL_DIR:-}" && "${T8GNULL_SKIP_APP_INSTALL:-0}" != 1 ]]; then
        bash scripts/rebuild-app.sh --install-built --no-launch
    fi

# Compile the workspace and package the app on macOS.
build:
    pnpm build
    if [ "$(uname -s)" = Darwin ]; then pnpm dist:desktop:artifact --platform mac --target dir --skip-build; fi

# Inspect source, lockfile and compiled output.
audit-privacy:
    pnpm audit:privacy

# Run the runtime checks with a required OS sandbox.
test-egress:
    T8GNULL_REQUIRE_OS_SANDBOX=1 pnpm test:egress

# Prepare an uncommitted merge from a release tag or full commit SHA.
sync-upstream ref:
    node scripts/sync-upstream.ts {{quote(ref)}}

# Build and run both verification suites.
check: build audit-privacy test-egress
