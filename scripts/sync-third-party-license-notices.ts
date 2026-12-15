// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Build-time filesystem license generator.

import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  generateThirdPartyLicenseManifest,
  syncThirdPartyLicenseNotices,
  type ThirdPartyLicenseEntry,
} from "./lib/third-party-licenses.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");
const configFile = NodePath.join(REPO_ROOT, "third-party-licenses.config.json");
const outputFile = NodePath.join(REPO_ROOT, "THIRD_PARTY_LICENSES.txt");
const nodeLicenseFile = NodePath.join(REPO_ROOT, "scripts/licenses/NODE_LICENSE.txt");

await syncThirdPartyLicenseNotices(configFile);

const manifest = await generateThirdPartyLicenseManifest({
  configFile,
  packageManifests: [
    { bundle: "server", path: NodePath.join(REPO_ROOT, "apps/server/package.json") },
    { bundle: "web", path: NodePath.join(REPO_ROOT, "apps/web/package.json") },
    { bundle: "desktop", path: NodePath.join(REPO_ROOT, "apps/desktop/package.json") },
  ],
});

const nodeLicenseText = (await NodeFSP.readFile(nodeLicenseFile, "utf8")).trim();

// Exclude host-specific optional prebuild subpackages so generated notices are
// identical regardless of build host OS/architecture (the parent packages remain listed).
const PLATFORM_SUBPACKAGE_RE =
  /-(?:darwin|linux|win32|freebsd|android)-(?:arm64|x64|ia32|arm)(?:-(?:gnu|musl|msvc|eabihf|universal))?$/i;

const EXTRA_PLATFORM_AND_RUNTIME_NOTICES: ReadonlyArray<ThirdPartyLicenseEntry> = [
  {
    kind: "custom",
    name: "nodejs",
    version: null,
    license: "MIT",
    bundles: ["desktop"],
    sourceUrl: "https://github.com/nodejs/node",
    noticeText: nodeLicenseText,
  },
];

const normalizedManifestEntries = manifest.entries.filter(
  (entry) => !PLATFORM_SUBPACKAGE_RE.test(entry.name),
);
const existingKeys = new Set(normalizedManifestEntries.map((entry) => entry.name));
const mergedEntries: ReadonlyArray<ThirdPartyLicenseEntry> = [
  ...normalizedManifestEntries,
  ...EXTRA_PLATFORM_AND_RUNTIME_NOTICES.filter((extra) => !existingKeys.has(extra.name)),
].sort((a, b) => a.name.localeCompare(b.name));

interface LockedRustCrate {
  readonly name: string;
  readonly version: string;
  readonly helpers: ReadonlyArray<string>;
}

async function parseRustCargoLocks(): Promise<ReadonlyArray<LockedRustCrate>> {
  const lockFiles: ReadonlyArray<{ readonly helper: string; readonly relPath: string }> = [
    { helper: "hyprland-snap-shot", relPath: "native/hyprland-snap-shot/Cargo.lock" },
    { helper: "kde-snap-shot", relPath: "native/kde-snap-shot/Cargo.lock" },
  ];
  const byCrate = new Map<string, { name: string; version: string; helpers: Set<string> }>();
  for (const { helper, relPath } of lockFiles) {
    const absPath = NodePath.join(REPO_ROOT, relPath);
    let raw: string;
    try {
      raw = await NodeFSP.readFile(absPath, "utf8");
    } catch {
      continue;
    }
    const blocks = raw.split(/\n\[\[package\]\]\n/).slice(1);
    for (const block of blocks) {
      const nameMatch = /^name = "([^"]+)"/m.exec(block);
      const versionMatch = /^version = "([^"]+)"/m.exec(block);
      const sourceMatch = /^source = "([^"]+)"/m.exec(block);
      if (!nameMatch || !versionMatch || !sourceMatch) continue;
      const name = nameMatch[1]!;
      const version = versionMatch[1]!;
      const key = `${name}@${version}`;
      const existing = byCrate.get(key);
      if (existing) {
        existing.helpers.add(helper);
      } else {
        byCrate.set(key, { name, version, helpers: new Set([helper]) });
      }
    }
  }
  return [...byCrate.values()]
    .map((entry) => ({
      name: entry.name,
      version: entry.version,
      helpers: [...entry.helpers].sort((a, b) => a.localeCompare(b)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

const rustCrates = await parseRustCargoLocks();

function formatEntry(entry: ThirdPartyLicenseEntry): string {
  const versionSuffix = entry.version ? `@${entry.version}` : "";
  const header = `${entry.name}${versionSuffix} [${entry.license}]`;
  const lines = [header, `Bundles: ${entry.bundles.join(", ")}`];
  if (entry.sourceUrl) {
    lines.push(`Source: ${entry.sourceUrl}`);
  }
  lines.push("-".repeat(Math.min(72, Math.max(24, header.length))), entry.noticeText.trim());
  return lines.join("\n");
}

const sections = [
  `THIRD-PARTY LICENSES AND NOTICES FOR t8gnull
==============================================

0. Local Source Build Third-Party Notice
-----------------------------------------
The MIT License in LICENSE applies strictly to t8gnull's own source code and
fork modifications. Local source builds (macOS .app and server bundles) also
include third-party components under their own respective licenses:
- Electron / Chromium (MIT / BSD-3-Clause; includes dynamically linked
  LGPL-2.1-or-later libffmpeg.dylib / libffmpeg.so / ffmpeg.dll; see
  LICENSE-FFMPEG, FFMPEG-SOURCE.md for LGPL-2.1 §6 source availability and
  dynamic relinking instructions, LICENSES.chromium.html, and
  LICENSE.electron.txt). Locally built desktop artifacts carry SPDX expression
  "MIT AND LGPL-2.1-or-later".
- Node.js runtime helper (MIT; full text below and in NODE_LICENSE.txt).
- pdfjs-dist standard fonts: ONLY BSD-3-Clause Foxit Type 1 fonts
  (Foxit*.pfb + standard_fonts/LICENSE_FOXIT) are bundled into web/app builds;
  GPL-2.0 Red Hat Liberation Sans fonts are strictly excluded.
- Patched @pierre/diffs@1.7.0-beta.4 (Apache-2.0): locally patched via
  patches/@pierre__diffs@1.7.0-beta.4.patch with Apache-2.0 §4(b) modification
  notices in each patched JS/d.ts file and below.
- Linux desktop snapshot helpers (native/hyprland-snap-shot,
  native/kde-snap-shot) include BSD-3-Clause Hyprland Wayland protocol files
  (Copyright © 2022 Vaxry; Copyright © 2025 WhySoBad; verbatim text below and
  in native/hyprland-snap-shot/protocols/LICENSE) and locked permissive Rust
  crates listed in Section 6.
- @anthropic-ai/claude-agent-sdk (unmodified, externalized in node_modules with
  Anthropic's verbatim LICENSE.md; Copyright (c) Anthropic PBC, All rights
  reserved, subject to Anthropic's Commercial / SDK Terms of Service).
  NON-REDISTRIBUTABLE LOCAL BUILD NOTICE: Locally built t8gnull.app bundles
  that copy node_modules are strictly for personal local use and must NOT be
  redistributed.
- Build-time devDependencies include lightningcss (MPL-2.0;
  https://github.com/parcel-bundler/lightningcss), caniuse-lite (CC-BY-4.0;
  https://github.com/browserslist/caniuse-lite), and @pierre/wat-tools
  (Apache-2.0; vendored under apps/web/deps/words).
- Dual-licensed dependencies: dompurify is elected under Apache-2.0 (of
  MPL-2.0 OR Apache-2.0) and jszip is elected under MIT (of MIT OR
  GPL-3.0-or-later).
- Linux desktop source builds with BrowserImport enabled dynamically link
  against system libsecret (LGPL-2.1+); default source builds compile
  BrowserImport out via T8GNULL_DISABLE_BROWSER_IMPORT=1.

1. Upstream Project
-------------------
t8gnull is an unofficial community fork of pingdotgg/t3code (v0.1.15).
Copyright (c) 2026 T3 Tools Inc.
Copyright (c) 2026 t8gnull contributors (fork modifications)
Licensed under the MIT License. See LICENSE in the repository root.

2. Retained Official Lab Agent SDKs (Local Agent Integration)
-------------------------------------------------------------
- @anthropic-ai/claude-agent-sdk (Anthropic PBC — Proprietary / Commercial SDK
  license terms; kept external & unmodified in node_modules)
- @muse-code/sdk (Meta Platforms, Inc. — MIT)
- OpenAI Codex CLI / MCP protocol adapters
- Optional Cursor provider: @cursor/sdk is NOT bundled or redistributed; users
  who opt in install @cursor/sdk locally under Cursor's Terms of Service.

3. WebAssembly source and build provenance
---------------------------------------
- @pierre/words (apps/web/deps/words, Apache-2.0)
  Upstream: pierrecomputer/pierre@b049b9e (fork commit 7c04b7f185a34ab3fd80aec53e7e6b9fb780619d)
  Local build uses vendored WAT, TypeScript, WAT tools and Unicode 17 tables.
  Generated dist/words.wasm SHA-256: 4d22e6e550ecb3676940c12d884dfce08cc4a560979822e56b501a70b2fd8c54 (0 host/WASI imports)
  Embedded data notices: WHATWG HTML entities CC-BY-4.0, Unicode EastAsianWidth Unicode-3.0, STIX Two Math SIL OFL 1.1
  Verify offline with node scripts/build-pierre-words.ts --verify
- libghostty-vt (MIT, revision 573c4a21e02311ae87844af26b6a7a179f82858e)
  Built with Zig 0.17.0 from the Ghostty source pinned in native/libghostty-vt/VERSION.
  The PTY callback comes from apps/web/scripts/ghostty-write-pty.zig.

4. Removed Dependencies
-----------------------
The following upstream packages are NOT included in t8gnull:
- @cursor/sdk / @cursor/sdk-* (Proprietary Anysphere SDK & 18 MB patch) — removed
- heic-to (LGPL-3.0) — removed
- lamejs / @breezystack/lamejs (LGPL-3.0) — removed
- posthog-js / posthog-node — removed
- @clerk/* — removed
- gt-react / gt-i18n — replaced by MIT zero-dep @t3tools/gt-noop
- @statsig/* — replaced by MIT zero-dep @t3tools/statsig-noop

5. Complete Production Dependency & Custom Third-Party Notices (${String(mergedEntries.length)} entries)
======================================================================================`,
  ...mergedEntries.map(formatEntry),
  `6. Linux Native Snapshot Helper Rust Crates (${String(rustCrates.length)} locked crates)
======================================================================================
The optional Linux Wayland snapshot helpers (native/hyprland-snap-shot and
native/kde-snap-shot) are compiled from source during Linux desktop builds using
the locked Cargo.lock dependencies below (all sourced from crates.io under
permissive MIT / Apache-2.0 / BSD / Zlib / ISC / Unicode-3.0 licenses):

${rustCrates.map((crate) => `- ${crate.name}@${crate.version} (helpers: ${crate.helpers.join(", ")}) — https://crates.io/crates/${crate.name}/${crate.version}`).join("\n")}`,
];

await NodeFSP.writeFile(outputFile, `${sections.join("\n\n").replace(/\r\n?/g, "\n")}\n`, "utf8");
console.log(
  `[licenses:sync] Wrote ${NodePath.relative(REPO_ROOT, outputFile)} (${String(mergedEntries.length)} notices).`,
);
