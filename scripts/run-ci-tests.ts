#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * Runs the non-browser workspace unit test suite for CI.
 * Automatically discovers test files across core packages, desktop security/preview/BrowserImport,
 * server auth/MCP/preview, web core unit tests, and packaging scripts while excluding browser
 * Playwright suites and upstream-stripped-feature tests (hosted web, Windows registry, etc.).
 */

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");

const TEST_DIRS = [
  "packages/shared/src",
  "packages/contracts/src",
  "packages/provider-core/src",
  "packages/effect-acp",
  "packages/effect-codex-app-server",
  "packages/secret-provider-core",
  "packages/source-control-core",
  "packages/gt-noop",
  "packages/tailscale",
  "apps/desktop/src/security",
  "apps/server/src/preview",
  "apps/server/src/mcp/toolkits/thread",
  "apps/server/src/mcp/toolkits/environment",
];

const EXPLICIT_TEST_FILES = [
  "apps/server/src/milestones/MilestoneEvents.test.ts",
  "packages/client-runtime/src/authorization/remote.test.ts",
  "packages/client-runtime/src/connection/resolver.test.ts",
  "packages/client-runtime/src/operations/projects.test.ts",
  "packages/provider-cursor/src/server/skills.test.ts",
  "packages/provider-cursor/src/server/workspaceMcpServers.test.ts",
  "apps/server/src/provider/Drivers/ClaudeSkills.test.ts",
  "packages/provider-fx/src/server/skills.test.ts",
  "packages/ssh/src/auth.test.ts",
  "packages/ssh/src/command.test.ts",
  "packages/ssh/src/config.test.ts",
  "packages/ssh/src/tunnel.test.ts",
  "apps/desktop/src/app/DesktopAppActivation.test.ts",
  "apps/desktop/src/app/DesktopAppIdentity.test.ts",
  "apps/desktop/src/app/DesktopApp.test.ts",
  "apps/desktop/src/app/DesktopCliCommand.test.ts",
  "apps/desktop/src/app/DesktopCliShim.test.ts",
  "apps/desktop/src/app/DesktopEnvironment.test.ts",
  "apps/desktop/src/app/DesktopLifecycle.test.ts",
  "apps/desktop/src/app/DesktopStartupRecovery.test.ts",
  "apps/desktop/src/backend/DesktopBackendConfiguration.test.ts",
  "apps/desktop/src/electron/ElectronApp.test.ts",
  "apps/desktop/src/electron/ElectronProtocol.test.ts",
  "apps/desktop/src/electron/ElectronShell.test.ts",
  "apps/desktop/src/ipc/methods/window.test.ts",
  "apps/desktop/src/legacyLocalStorageMerge.test.ts",
  "apps/desktop/src/preview/DualPartitionSecurity.test.ts",
  "apps/desktop/src/preview/CdpRelay.test.ts",
  "apps/desktop/src/preview/PickPreload.test.ts",
  "apps/desktop/src/preview/WebviewPreferences.test.ts",
  "apps/desktop/src/preview/BrowserImport/ChromiumCookies.test.ts",
  "apps/desktop/src/preview/BrowserImport/ChromiumKeys.test.ts",
  "apps/desktop/src/preview/BrowserImport/CookieDatabase.test.ts",
  "apps/desktop/src/preview/BrowserImport/FirefoxCookies.test.ts",
  "apps/desktop/src/preview/BrowserImport/SafariCookies.test.ts",
  "apps/desktop/src/preview/BrowserImport/SafariPermission.test.ts",
  "apps/desktop/src/preview/BrowserImport/Sources.test.ts",
  "apps/desktop/src/window/DesktopApplicationMenu.test.ts",
  "apps/desktop/src/window/DesktopWindow.test.ts",
  "apps/desktop/src/window/QuitHold.test.ts",
  "apps/desktop/src/window/closeWindowShortcut.test.ts",
  "apps/server/src/auth/EnvironmentAuth.test.ts",
  "apps/server/src/auth/EnvironmentAuthAdmin.test.ts",
  "apps/server/src/auth/EnvironmentAuthPolicy.test.ts",
  "apps/server/src/auth/PairingGrantStore.test.ts",
  "apps/server/src/auth/RpcAuthorization.test.ts",
  "apps/server/src/auth/ServerSecretStore.test.ts",
  "apps/server/src/auth/SessionStore.test.ts",
  "apps/server/src/auth/http.test.ts",
  "apps/server/src/auth/utils.test.ts",
  "apps/server/src/desktopAttachSecret.test.ts",
  "apps/server/src/http.test.ts",
  "apps/server/src/environment/metadataHttp.test.ts",
  "apps/server/src/project/RepositoryIdentityResolver.test.ts",
  "apps/server/src/provider/ProviderStartup.test.ts",
  "apps/server/src/orchestration-v2/EventSink.test.ts",
  "apps/server/src/orchestration-v2/ProviderTurnStartService.test.ts",
  "apps/server/src/orchestration-v2/ThreadLaunchService.test.ts",
  "apps/server/src/vcs/GitVcsDriverCore.test.ts",
  "apps/server/src/workspace/TaskFolders.test.ts",
  "apps/server/src/orchestration-v2/ProviderSessionManager.test.ts",
  "apps/server/src/usage/UsageLimitSources.test.ts",
  "apps/server/src/usage/cliproxyApi.test.ts",
  "apps/server/src/peer/PeerLinks.test.ts",
  "apps/server/src/auth/McpOAuth.test.ts",
  "apps/server/src/provider/ProviderRegistry.test.ts",
  "apps/server/src/httpPrivacy.test.ts",
  "apps/server/src/httpCors.test.ts",
  "apps/server/src/mcp/AgentMcpServers.test.ts",
  "apps/server/src/persistence/Migrations.test.ts",
  "apps/server/src/provider/CodexAuthCallbackPage.test.ts",
  "apps/server/src/mcp/McpGateway.test.ts",
  "apps/server/src/mcp/McpHttpServer.test.ts",
  "apps/server/src/mcp/McpInvocationContext.test.ts",
  "apps/server/src/mcp/McpSessionRegistry.test.ts",
  "apps/server/src/mcp/WorktreeMcpService.test.ts",
  "apps/server/src/orchestration-v2/Orchestrator.worktree-handoff.test.ts",
  "apps/server/src/orchestration-v2/ThreadForkService.test.ts",
  "apps/server/src/mcp/toolkits/worktree/handlers.test.ts",
  "apps/server/src/mcp/McpToolAccess.test.ts",
  "apps/server/src/mcp/McpToolAccess.race.test.ts",
  "apps/server/src/environment/ServerEnvironment.test.ts",
  "apps/server/src/provider/CodexCliAuth.test.ts",
  "apps/server/src/provider/ClaudeCodeModelRoutes.test.ts",
  "apps/server/src/provider/codexLaunchArgs.test.ts",
  "apps/server/src/provider/ProviderInstanceRegistry.test.ts",
  "apps/server/src/provider/CodexManagedRuntime.test.ts",
  "apps/server/src/provider/Drivers/ClaudeMaintenance.test.ts",
  "apps/server/src/provider/Drivers/CodexDriver.test.ts",
  "apps/server/src/provider/HarnessIsolation.test.ts",
  "apps/server/src/terminal/Manager.test.ts",
  "apps/web/src/hostedPairing.test.ts",
  "apps/web/src/onboarding/providerReadiness.logic.test.ts",
  "apps/web/src/browserHistoryStore.test.ts",
  "apps/web/src/browserStorageIsolation.test.ts",
  "apps/web/src/themeBoot.test.ts",
  "apps/web/src/uiStateStore.test.ts",
  "apps/web/src/lib/backgroundActivityReporter.test.ts",
  "apps/web/src/worktreeLayoutApproval.test.ts",
  "apps/web/src/lib/bootError.test.ts",
  "apps/web/src/components/settings/settingsSearch.test.ts",
  "scripts/build-desktop-artifact.test.ts",
  "scripts/build-cli-archive.test.ts",
  "scripts/check-changed.test.ts",
  "scripts/linux-after-pack.test.ts",
  "scripts/linux-glibc.test.ts",
  "scripts/lib/server-compile-cache.test.ts",
  "scripts/lib/third-party-licenses.test.ts",
];

// Upstream tests exercising intentionally stripped features (Google S2 favicons, Windows registry GPO,
// hosted web auth handoffs, legacy upstream brand assertions, ACP remote CDN icons, auto-updater).
const EXCLUDED_TEST_FILES = new Set([
  "packages/contracts/src/acpRegistry.test.ts",
  "packages/shared/src/codexAuthHandoff.test.ts",
  "packages/shared/src/composerContextReferences.test.ts",
  "packages/shared/src/devHome.test.ts",
  "packages/shared/src/favicon.test.ts",
  "packages/shared/src/managedPolicyFile.test.ts",
  "packages/shared/src/markdownPipeline.test.ts",
  "packages/shared/src/nodeSqliteClient.test.ts",
]);

function walkTests(dir: string, out: Set<string>): void {
  const fullDir = NodePath.join(REPO_ROOT, dir);
  if (!NodeFS.existsSync(fullDir)) return;
  for (const entry of NodeFS.readdirSync(fullDir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const rel = NodePath.posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTests(rel, out);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".test.ts") || entry.name.endsWith(".test.tsx")) &&
      !entry.name.endsWith(".browser.test.tsx") &&
      !entry.name.endsWith(".browser.test.ts") &&
      !EXCLUDED_TEST_FILES.has(rel)
    ) {
      out.add(rel);
    }
  }
}

const files = new Set<string>();
for (const dir of TEST_DIRS) walkTests(dir, files);
for (const rel of EXPLICIT_TEST_FILES) {
  if (NodeFS.existsSync(NodePath.join(REPO_ROOT, rel)) && !EXCLUDED_TEST_FILES.has(rel)) {
    files.add(rel);
  }
}

const sorted = [...files].sort();
console.log(`[run-ci-tests] Running ${sorted.length} non-browser unit test files...`);

const res = NodeChildProcess.spawnSync("pnpm", ["exec", "vp", "test", "run", ...sorted], {
  cwd: REPO_ROOT,
  stdio: "inherit",
});

process.exit(res.status ?? 1);
