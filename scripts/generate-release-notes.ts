#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * Local source-build verification notes generator for t8gnull.
 * Produces deterministic Markdown summarizing source-only build, checksum, and verification commands.
 */

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

interface CliArgs {
  readonly tag: string;
  readonly repo: string;
  readonly checksumsPath?: string;
  readonly output?: string;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let tag = process.env.GITHUB_REF_NAME || "";
  let repo = process.env.GITHUB_REPOSITORY || "tenignull/t8gnull";
  let checksumsPath: string | undefined;
  let output: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--tag") tag = argv[++i] ?? tag;
    else if (arg === "--repo") repo = argv[++i] ?? repo;
    else if (arg === "--checksums") checksumsPath = argv[++i];
    else if (arg === "--output") output = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/generate-release-notes.ts --tag <vX.Y.Z-t8gnull.N> [--repo owner/repo] [--checksums SHA256SUMS.txt] [--output RELEASE_NOTES.md]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!tag) {
    throw new Error("--tag <tag> is required");
  }

  return {
    tag,
    repo,
    ...(checksumsPath !== undefined ? { checksumsPath } : {}),
    ...(output !== undefined ? { output } : {}),
  };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const baseVersion = args.tag.replace(/^v/, "").split("-")[0] || args.tag;
  const desktopApp = `t8gnull-${baseVersion}-arm64.app`;

  let checksumBlock = "_No local checksums file provided._";
  if (args.checksumsPath && NodeFS.existsSync(args.checksumsPath)) {
    const raw = NodeFS.readFileSync(args.checksumsPath, "utf8").trim();
    if (raw.length > 0) {
      checksumBlock = ["```text", raw, "```"].join("\n");
    }
  }

  const lines = [
    `# t8gnull \`${args.tag}\``,
    "",
    "Local-first, zero-egress desktop & server fork built strictly from source.",
    "",
    `> **Source-only distribution:** Clone \`https://github.com/${args.repo}\` and build locally. There are no prebuilt binary releases or external package registry mirrors.`,
    "",
    "## Build & Install From Source",
    "",
    "```bash",
    `git clone https://github.com/${args.repo}.git && cd t8gnull`,
    `git checkout ${args.tag}`,
    "just install",
    "just check",
    "```",
    "",
    `On macOS, \`just install\` packages \`${desktopApp}\` and installs \`/Applications/t8gnull.app\` with \`T8GNULL_DISABLE_BROWSER_IMPORT=1\` by default.`,
    "",
    "## Verify Local Signature & Checksums",
    "",
    "```bash",
    "codesign --verify --deep --strict /Applications/t8gnull.app",
    "shasum -a 256 -c SHA256SUMS.txt --ignore-missing",
    "```",
    "",
    "## SHA-256 Checksums (`SHA256SUMS.txt`)",
    "",
    checksumBlock,
    "",
    `**Full Commit History:** https://github.com/${args.repo}/commits/${args.tag}`,
    "",
  ];

  const markdown = lines.join("\n");
  if (args.output) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.resolve(args.output)), { recursive: true });
    NodeFS.writeFileSync(args.output, markdown, "utf8");
    console.log(`[generate-release-notes] Wrote ${args.output} (${markdown.length} bytes).`);
  } else {
    process.stdout.write(markdown);
  }
}

main();
