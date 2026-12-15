import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  auditInstalledPackageLicenses,
  auditOAuthClientIds,
  inspectRepository,
  checkLock,
  maskActions,
  defaultColors,
  evaluateSpdxTier3,
  localPath,
  validateFiles,
  validateMetadata,
  validateRecipes,
  validateWorkflow,
} from "./audit-repository.mjs";

NodeTest.test("the checkout and public recipes match the manifests", () => { inspectRepository(); });

const metadata = ["gnull-contract", "strip-manifest", "fork-stubs-manifest"].map((name) =>
  JSON.parse(NodeFS.readFileSync(new URL("../" + name + ".json", import.meta.url), "utf8")),
);

NodeTest.test("manifests agree on the upstream and declare complete rules", () => {
  validateMetadata(...metadata);
  for (const change of [
    ([contract]) => { contract.baselineCommit = "a".repeat(12); },
    ([contract]) => { contract.commands.check = "just build"; },
    ([contract]) => { contract.refPolicy.allowSha = "true"; },
    ([contract]) => { contract.other = true; },
    ([, strip]) => { strip.upstreamBaselineTag += "-old"; },
    ([, strip]) => { strip.bannedDependencies.js = []; },
    ([, strip]) => { delete strip.bannedDomains; },
    ([, strip]) => { strip.bannedDependencies.extra = []; },
    ([, strip]) => { strip.extra = true; },
    ([, strip]) => { strip.overriddenNoopDependencies = { pkg: false }; },
    ([, strip]) => { strip.deletePaths = strip.deletePaths.filter((p) => p !== ".vscode"); },
    ([, , stubs]) => { stubs.protectedStubs = stubs.protectedStubs.filter((p) => p !== "AGENTS.md"); },
    ([, , stubs]) => { stubs.themeOverrides[0].reason = "  "; },
    ([, , stubs]) => { delete stubs.themeOverrides[0].scope; },
    ([, , stubs]) => { stubs.themeOverrides = []; },
  ]) {
    const inputs = structuredClone(metadata);
    change(inputs);
    NodeAssert.throws(() => validateMetadata(...inputs), /Repository audit/);
  }
});

NodeTest.test("paths are relative to the source root", () => {
  NodeAssert.equal(localPath("packages/ui/"), "packages/ui");
  for (const file of ["", "/", "/tmp/other", "../other", "x/y/../../other", "D:\\tmp\\other", "x//file", ".git/config"]) {
    NodeAssert.throws(() => localPath(file), /Repository audit/);
  }
});

NodeTest.test("detects unlisted workflows, hidden editor config and nested instructions", () => {
  const valid = ["AGENTS.md", ".github/workflows/ci.yml"];
  validateFiles(valid, metadata[1]);
  for (const file of [".github/workflows/other.yaml", "src/.vscode/settings.json", "deep/path/AGENTS.md"]) {
    NodeAssert.throws(() => validateFiles([...valid, file], metadata[1]), /Repository audit/);
  }
});

const checkout = [
  "      - name: Checkout",
  "        uses: actions/checkout@" + "a".repeat(40),
  "        with:",
  "          persist-credentials: false",
];
const workflow = [
  "jobs:",
  "  verify:",
  "    runs-on: ${{ matrix.os }}",
  "    strategy:",
  "      matrix:",
  "        os: [ubuntu-24.04, macos-15]",
  "    steps:",
  ...checkout,
].join("\n");

NodeTest.test("checks each job, action pin and checkout separately", () => {
  validateWorkflow(workflow, "ci.yml");
  for (const input of [
    workflow.replace("ubuntu-24.04", "ubuntu-latest"),
    workflow.replace("a".repeat(40), "main"),
    workflow.replace("false", "true"),
    workflow + "\n" + checkout.slice(0, 2).join("\n"),
    workflow + "\n      - uses: actions/setup-node@v4",
    workflow + "\n  additional:\n    runs-on: macos-latest",
  ]) {
    NodeAssert.throws(() => validateWorkflow(input, "ci.yml"), /Repository audit/);
  }
});

NodeTest.test("check must run the full build and both verification recipes", () => {
  const recipes = Object.fromEntries(
    Object.values(metadata[0].commands).map((cmd) => [cmd.split(" ")[1], { parameters: [] }]),
  );
  recipes["sync-upstream"].parameters = [{ name: "ref", default: null }];
  recipes.check.dependencies = ["build", "audit-privacy", "test-egress"].map((recipe) => ({ recipe }));
  const dump = { recipes, aliases: {}, modules: {} };
  validateRecipes(dump);
  NodeAssert.throws(() => validateRecipes({ ...dump, aliases: { quick: {} } }), /Repository audit/);
  recipes.check.dependencies.pop();
  NodeAssert.throws(() => validateRecipes(dump), /Repository audit/);
});

NodeTest.test("development resolutions cannot enter the runtime dependency tree", () => {
  const pkg = "@example/tracker";
  const lock = {
    lockfileVersion: "9.0",
    importers: { ".": { dependencies: { widget: { version: "1.0.0" } } } },
    packages: { "widget@1.0.0": {}, [pkg + "@2.0.0"]: {} },
    snapshots: { "widget@1.0.0": {}, [pkg + "@2.0.0"]: {} },
  };
  const check = () => checkLock(lock, new Set([pkg]), new Set([pkg]), ["."]);
  NodeAssert.equal(check(), 1);
  NodeAssert.throws(() => checkLock(lock, new Set([pkg]), new Set(), ["."]), /invalid resolution/);
  lock.snapshots["widget@1.0.0"].optionalDependencies = { alias: pkg + "@2.0.0" };
  NodeAssert.throws(check, /runtime dependency/);
  delete lock.snapshots["widget@1.0.0"];
  NodeAssert.throws(check, /missing lock snapshot/);
  lock.importers = {};
  NodeAssert.throws(check, /empty importers/);
});

NodeTest.test("explicit actions match a complete quoted URL and the owning file", () => {
  const url = "https://metrics.example.invalid/usage";
  const actions = [{ path: "src/usage.ts", url }];
  const code = JSON.stringify(url);
  NodeAssert.equal(maskActions(code, "src/usage.ts", actions), '""');
  NodeAssert.equal(maskActions(code, "src/other.ts", actions), code);
  const extra = JSON.stringify(url + "/other");
  NodeAssert.equal(maskActions(extra, "src/usage.ts", actions), extra);
});


NodeTest.test("terminal color checks preserve the optional palette and inspect the active one", () => {
  const path = "src/ThreadTerminalDrawer.tsx";
  const code = [
    'const TERMINAL_PALETTES = { light: ["#ff0000"]',
    "};",
    'const MONOCHROME_TERMINAL_PALETTES = { light: ["#0000ff"] };',
    'if (isMonochromeTheme()) { return { palette: MONOCHROME_TERMINAL_PALETTES["light"] }; }',
  ].join("\n");
  const checked = defaultColors(path, code);
  NodeAssert.ok(!checked.includes("#ff0000"));
  NodeAssert.ok(checked.includes("#0000ff"));
  NodeAssert.throws(() => defaultColors(path, code.replace("isMonochromeTheme()", "false")));
  NodeAssert.throws(() => defaultColors("src/ThemeWireframe.tsx", "data-theme-preview", ""));
});

NodeTest.test("compiled install actions stay scoped to the expected chunk and template", () => {
  const url = "https://downloads.example.invalid/manifests";
  const actions = [{ path: "src/antigravityCliRelease.ts", url }];
  const code = "\x60" + url + "/\x24{platform}.json\x60";
  const file = "dist/server-123.mjs";
  NodeAssert.ok(!maskActions(code, file, actions, true).includes(url));
  NodeAssert.equal(maskActions(code, "dist/other.mjs", actions, true), code);
  const other = code.replace(".json", ".zip");
  NodeAssert.equal(maskActions(other, file, actions, true), other);
});

NodeTest.test("a recording overlay may retain its alternate palette only on the inactive branch", () => {
  const path = "src/recordingCompositor.ts";
  const color = '"rgb(1,2,3)"';
  const fallback = "this.theme.monochrome ? this.theme.primary : " + color;
  NodeAssert.ok(!defaultColors(path, fallback).includes(color));
  const active = "this.theme.monochrome ? " + color + " : this.theme.primary";
  NodeAssert.ok(defaultColors(path, active).includes(color));
});

NodeTest.test("SPDX Tier-3 evaluator blocks strong copyleft, source-available, and Commons-Clause while respecting OR and BSL-1.0", () => {
  // Permissive, Boost BSL-1.0, LGPL, and permissive-OR dual licenses pass.
  for (const ok of [
    "MIT",
    "Apache-2.0",
    "BSL-1.0",
    "LGPL-2.1-or-later",
    "(MIT OR GPL-3.0-or-later)",
    "(MPL-2.0 OR Apache-2.0)",
    "(Apache-2.0 AND OFL-1.1)",
  ]) {
    NodeAssert.equal(evaluateSpdxTier3(ok).status, "ok", `expected ok for ${ok}`);
  }
  // Tier-3 tokens are hard-blocked (including AND with MIT, OR of two Tier-3 licenses, and Commons-Clause).
  for (const blocked of [
    "GPL-3.0-only",
    "GPL-2.0-or-later",
    "AGPL-3.0-only",
    "SSPL-1.0",
    "BSL-1.1",
    "BUSL-1.1",
    "FSL-1.1-MIT",
    "CC-BY-NC-4.0",
    "PolyForm-Noncommercial-1.0.0",
    "UNLICENSED",
    "Apache-2.0 WITH Commons-Clause",
    "(MIT AND GPL-3.0-only)",
    "(GPL-2.0-only OR AGPL-3.0-only)",
  ]) {
    NodeAssert.equal(evaluateSpdxTier3(blocked).status, "hard-tier3", `expected hard-tier3 for ${blocked}`);
  }
  // Malformed SPDX expressions (trailing OR/AND, unexpected EOF, empty/unbalanced parens) MUST fail closed.
  for (const malformed of [
    "GPL-3.0-only OR",
    "MIT OR",
    "(GPL-3.0-only OR )",
    "(GPL-3.0-only OR)",
    "GPL-3.0-only OR ()",
    "OR MIT",
    "MIT AND",
    "(MIT",
    "MIT )",
    "()",
    "MIT (GPL-3.0-only)",
    "MIT OR OR Apache-2.0",
  ]) {
    NodeAssert.equal(
      evaluateSpdxTier3(malformed).status,
      "hard-tier3",
      `expected fail-closed hard-tier3 for malformed expression: ${malformed}`,
    );
  }
  NodeAssert.equal(evaluateSpdxTier3("SEE LICENSE IN README.md").status, "source-only-exception");
});

NodeTest.test("installed package license audit rejects Tier-3 and unapproved custom licenses", () => {
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t8gnull-lic-audit-"));
  try {
    const gplDir = NodePath.join(tmp, "node_modules", ".pnpm", "evil@1.0.0", "node_modules", "evil");
    const customDir = NodePath.join(tmp, "node_modules", ".pnpm", "sdk@1.0.0", "node_modules", "@vendor", "sdk");
    const dualDir = NodePath.join(tmp, "node_modules", ".pnpm", "dual@1.0.0", "node_modules", "dual");
    NodeFS.mkdirSync(gplDir, { recursive: true });
    NodeFS.mkdirSync(customDir, { recursive: true });
    NodeFS.mkdirSync(dualDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(gplDir, "package.json"), JSON.stringify({ name: "evil", version: "1.0.0", license: "GPL-3.0-only" }));
    NodeFS.writeFileSync(NodePath.join(customDir, "package.json"), JSON.stringify({ name: "@vendor/sdk", version: "1.0.0", license: "SEE LICENSE IN README.md" }));
    NodeFS.writeFileSync(NodePath.join(dualDir, "package.json"), JSON.stringify({ name: "dual", version: "1.0.0", license: "(MIT OR GPL-3.0-or-later)" }));

    // Without allowlist, both evil (hard Tier-3) and @vendor/sdk (unapproved custom) fail; dual passes.
    const unapproved = auditInstalledPackageLicenses(tmp, { allowedSourceOnlyExternalDeps: [] }, []);
    NodeAssert.equal(unapproved.violations.length, 2);
    // Even if evil is added to allowedSourceOnlyExternalDeps, hard Tier-3 is NEVER exempted; @vendor/sdk is exempted.
    const approved = auditInstalledPackageLicenses(
      tmp,
      { allowedSourceOnlyExternalDeps: [{ package: "@vendor/sdk" }, { package: "evil" }] },
      [],
    );
    NodeAssert.equal(approved.violations.length, 1);
    NodeAssert.match(approved.violations[0].detail, /evil@1\.0\.0/);
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
});

NodeTest.test("Group-1 OAuth client IDs are unconditionally rejected and embedded IDs require strip-manifest allowlist", () => {
  const googleClientId = "123456789012-abcdefghijklmnopqrstuvwxyz123456.apps.googleusercontent.com";
  const githubClientId = "Iv1.0123456789abcdef";
  const embeddedId = "oaiapp_exampleclient123";

  NodeAssert.equal(auditOAuthClientIds(`const id = "${googleClientId}";`, [googleClientId]).length, 1);
  NodeAssert.equal(auditOAuthClientIds(`const id = "${githubClientId}";`, [githubClientId]).length, 1);
  NodeAssert.equal(auditOAuthClientIds(`const ua = "GitHubCopilotChat/1.0";`, []).length, 1);
  NodeAssert.equal(auditOAuthClientIds(`const id = "${embeddedId}";`, []).length, 1);
  NodeAssert.equal(auditOAuthClientIds(`const id = "${embeddedId}";`, [embeddedId]).length, 0);

  // validateMetadata rejects Group-1 OAuth IDs in allowedOAuthClientIds and hard Tier-3 in allowedSourceOnlyExternalDeps.
  const badOAuth = structuredClone(metadata);
  badOAuth[1].allowedOAuthClientIds = [googleClientId];
  NodeAssert.throws(() => validateMetadata(...badOAuth), /Group-1/);

  const badTier3 = structuredClone(metadata);
  badTier3[1].allowedSourceOnlyExternalDeps[0].license = "GPL-3.0-only";
  NodeAssert.throws(() => validateMetadata(...badTier3), /Tier-3/);
});
