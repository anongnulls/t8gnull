// @effect-diagnostics nodeBuiltinImport:off globalDate:off
/** Dual-partition preview security, 3-tier scoped cookie grants, CDP filter, and download confinement. */

import * as NodePath from "node:path";

import { BRAND } from "@t3tools/shared/brand";
import { parse as parsePublicSuffix } from "tldts";

import {
  getEffectivePrivacyPolicy,
  normalizeScopedCookieDomainWithPsl,
  readPrivacyState,
} from "@t3tools/shared/security/privacyPolicy";

export type CookieGrantTier = "single-thread" | "thread-tree" | "standing-domain";

export interface ScopedCookieGrant {
  readonly id: string;
  readonly tier: CookieGrantTier;
  readonly domains: ReadonlyArray<string>;
  readonly threadId?: string;
  readonly threadTreeId?: string;
  readonly createdAt: string;
}

export interface BrowserImportSecurityState {
  readonly compileTimeDisabled: boolean;
  readonly optInEnabled: boolean;
  readonly allowedDomains: ReadonlyArray<string>;
}

declare const __T8GNULL_DISABLE_BROWSER_IMPORT__: boolean | undefined;

export function isBrowserImportDisabledByBuildOrEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  if (
    typeof __T8GNULL_DISABLE_BROWSER_IMPORT__ === "boolean" &&
    __T8GNULL_DISABLE_BROWSER_IMPORT__
  ) {
    return true;
  }
  return env.T8GNULL_DISABLE_BROWSER_IMPORT === "1";
}

/**
 * Validates and normalizes an explicit target domain for domain-scoped BrowserImport
 * or Cookie Grants using the Public Suffix List (tldts). Strictly refuses wildcards,
 * IPs, empty strings, single-label TLDs, and multi-label Public Suffixes (co.uk, github.io, etc.).
 */
export function normalizeScopedCookieDomain(rawDomain: string): string | null {
  return normalizeScopedCookieDomainWithPsl(rawDomain, parsePublicSuffix);
}

export function cookieMatchesScopedDomains(
  cookieDomain: string,
  allowedDomains: ReadonlyArray<string>,
): boolean {
  const normalizedCookie = cookieDomain.trim().toLowerCase().replace(/^\.+/, "");
  if (!normalizedCookie) return false;
  for (const rawAllowed of allowedDomains) {
    const allowed = normalizeScopedCookieDomain(rawAllowed);
    if (!allowed) continue;
    if (normalizedCookie === allowed || normalizedCookie.endsWith(`.${allowed}`)) {
      return true;
    }
  }
  return false;
}

export function getUserPreviewPartition(): string {
  return BRAND.previewUserPartition;
}

export function getAgentPreviewPartition(threadId: string): string {
  const safeId = threadId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${BRAND.previewAgentPartitionPrefix}${safeId}`;
}

export function isUserPreviewPartition(partition: string): boolean {
  return partition === BRAND.previewUserPartition || partition.startsWith("persist:");
}

export function assertAgentCannotAttachToUserPartition(partition: string): void {
  if (isUserPreviewPartition(partition)) {
    throw new Error(
      `t8gnull security policy: agent CDP/MCP automation cannot attach to persistent user partition "${partition}".`,
    );
  }
}

/**
 * Hard-confines all preview downloads to `<baseDir>/preview-downloads/<tabId>/`.
 * Ignores any CDP `Browser.setDownloadBehavior` `downloadPath` supplied by an agent.
 */
export function confinedPreviewDownloadDir(appDataDir: string, tabId: string): string {
  const safeTab = tabId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "tab";
  const baseName = NodePath.basename(appDataDir).toLowerCase();
  if (baseName === BRAND.name.toLowerCase() || baseName === BRAND.dataDirName.toLowerCase()) {
    return NodePath.join(appDataDir, "preview-downloads", safeTab);
  }
  return NodePath.join(appDataDir, BRAND.name, "preview-downloads", safeTab);
}

/**
 * Strict CDP security policy blocking credential theft, host filesystem exfiltration,
 * traffic interception, and local file / internal chrome / app scheme navigation.
 */
/** Strict explicit CDP method allowlist for Playwright / Preview automation. */
export const ALLOWED_CDP_METHODS: ReadonlySet<string> = new Set<string>([
  // Browser & Target session control (handled strictly in browserCommand; blocked on page sessions)
  "Browser.getVersion",
  "Browser.grantPermissions",
  "Browser.resetPermissions",
  "Browser.cancelDownload",
  "Target.getTargetInfo",
  "Target.getBrowserContexts",
  "Target.getTargets",
  "Target.attachToBrowserTarget",
  "Target.attachToTarget",
  "Target.detachFromTarget",
  "Target.setAutoAttach",
  "Target.setDiscoverTargets",

  // Page lifecycle, navigation, layout, and screenshots
  "Page.enable",
  "Page.disable",
  "Page.navigate",
  "Page.reload",
  "Page.stopLoading",
  "Page.navigateToHistoryEntry",
  "Page.getNavigationHistory",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.captureScreenshot",
  "Page.printToPDF",
  "Page.bringToFront",
  "Page.setLifecycleEventsEnabled",
  "Page.setBypassCSP",
  "Page.setInterceptFileChooserDialog",
  "Page.handleJavaScriptDialog",
  "Page.addScriptToEvaluateOnNewDocument",
  "Page.removeScriptToEvaluateOnNewDocument",
  "Page.createIsolatedWorld",
  "Page.startScreencast",
  "Page.stopScreencast",
  "Page.screencastFrameAck",
  "Page.setFontSizes",
  "Page.getResourceTree",
  "Page.setAdBlockingEnabled",
  "Page.setDocumentContent",

  // DOM inspection & safe manipulation (explicitly excludes DOM.setFileInputFiles)
  "DOM.enable",
  "DOM.disable",
  "DOM.getDocument",
  "DOM.describeNode",
  "DOM.requestNode",
  "DOM.resolveNode",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "DOM.getBoxModel",
  "DOM.getContentQuads",
  "DOM.getFrameOwner",
  "DOM.scrollIntoViewIfNeeded",
  "DOM.focus",
  "DOM.getOuterHTML",
  "DOM.getAttributes",
  "DOM.getNodeForLocation",
  "DOM.pushNodesByBackendIdsToFrontend",
  "DOM.getFlattenedDocument",
  "DOM.requestChildNodes",
  "DOM.setNodeValue",
  "DOM.setAttributeValue",
  "DOM.removeAttribute",
  "DOM.removeNode",
  "DOM.markUndoableState",
  "DOM.getFrameOwner",

  // DOMSnapshot, CSS & Accessibility
  "DOMSnapshot.enable",
  "DOMSnapshot.disable",
  "DOMSnapshot.captureSnapshot",
  "CSS.enable",
  "CSS.disable",
  "CSS.getComputedStyleForNode",
  "CSS.getMatchedStylesForNode",
  "CSS.getInlineStylesForNode",
  "CSS.forcePseudoState",
  "CSS.setEffectivePropertyValueForNode",
  "Accessibility.enable",
  "Accessibility.disable",
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "Accessibility.queryAXTree",
  "Accessibility.getRootAXNode",
  "Accessibility.getAXNodeAndAncestors",
  "Accessibility.getChildAXNodes",

  // Runtime execution within the isolated agent tab
  "Runtime.enable",
  "Runtime.disable",
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Runtime.getProperties",
  "Runtime.releaseObject",
  "Runtime.releaseObjectGroup",
  "Runtime.runIfWaitingForDebugger",
  "Runtime.addBinding",
  "Runtime.removeBinding",
  "Runtime.terminateExecution",
  "Runtime.awaitPromise",
  "Runtime.compileScript",
  "Runtime.runScript",
  "Runtime.discardConsoleEntries",

  // User input simulation
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.dispatchTouchEvent",
  "Input.insertText",
  "Input.imeSetComposition",
  "Input.setIgnoreInputEvents",
  "Input.emulateTouchFromMouseEvent",
  "Input.synthesizeScrollGesture",
  "Input.synthesizeTapGesture",
  "Input.synthesizePinchGesture",

  // Device & media emulation
  "Emulation.setDeviceMetricsOverride",
  "Emulation.clearDeviceMetricsOverride",
  "Emulation.setEmulatedMedia",
  "Emulation.setEmulatedVisionDeficiency",
  "Emulation.setFocusEmulationEnabled",
  "Emulation.setTouchEmulationEnabled",
  "Emulation.setDefaultBackgroundColorOverride",
  "Emulation.setUserAgentOverride",
  "Emulation.setTimezoneOverride",
  "Emulation.setLocaleOverride",
  "Emulation.setGeolocationOverride",
  "Emulation.clearGeolocationOverride",
  "Emulation.setScriptExecutionDisabled",
  "Emulation.setPageScaleFactor",
  "Emulation.resetPageScaleFactor",
  "Emulation.setScrollbarsHidden",
  "Emulation.setDocumentCookieDisabled",
  "Emulation.setCPUThrottlingRate",
  "Emulation.setHardwareConcurrencyOverride",
  "Emulation.setReducedMotion",
  "Emulation.setAutoDarkModeOverride",
  "Emulation.setEmitTouchEventsForMouse",

  // Network observation (strictly excludes cookie read/write methods)
  "Network.enable",
  "Network.disable",
  "Network.setExtraHTTPHeaders",
  "Network.setCacheDisabled",
  "Network.emulateNetworkConditions",
  "Network.setBypassServiceWorker",
  "Network.setUserAgentOverride",
  "Network.setBlockedURLs",
  "Network.getResponseBody",

  // Diagnostics / Playwright plumbing
  "Log.enable",
  "Log.disable",
  "Log.clear",
  "Inspector.enable",
  "Inspector.disable",
  "Overlay.enable",
  "Overlay.disable",
  "Overlay.highlightNode",
  "Overlay.hideHighlight",
  "Overlay.setInspectMode",
  "Overlay.setShowViewportSizeOnResize",
  "Debugger.enable",
  "Debugger.disable",
  "Debugger.setSkipAllPauses",
  "Debugger.setAsyncCallStackDepth",
  "Debugger.resume",
  "Performance.enable",
  "Performance.disable",
  "Performance.getMetrics",
  "ServiceWorker.enable",
  "ServiceWorker.disable",
  "Animation.enable",
  "Animation.disable",
  "Animation.setPlaybackRate",
  "Media.enable",
  "Media.disable",
]);

export function checkCdpCommandAllowed(
  method: string,
  params?: Readonly<Record<string, unknown>>,
): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
  if (!ALLOWED_CDP_METHODS.has(method)) {
    return {
      allowed: false,
      reason: `CDP method "${method}" is not in the t8gnull CDP allowlist.`,
    };
  }
  if (method === "Page.navigate") {
    const rawUrl = typeof params?.url === "string" ? params.url.trim() : "";
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return {
        allowed: false,
        reason: `CDP navigation URL "${rawUrl}" is invalid; only http: and https: are allowed.`,
      };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        allowed: false,
        reason: `CDP navigation to "${parsed.protocol}" is blocked by t8gnull security policy (only http: and https: are allowed).`,
      };
    }
  }
  return { allowed: true };
}

/**
 * In-memory & revocable 3-tier scoped cookie grant manager (single-thread / thread-tree / standing-domain).
 * Inspectable and 1-click revocable from Settings -> Privacy & Security -> Cookie Grants.
 */
export class ScopedCookieGrantStore {
  private readonly grants = new Map<string, ScopedCookieGrant>();
  private browserImportOptIn = false;

  isBrowserImportEnabled(): boolean {
    if (isBrowserImportDisabledByBuildOrEnv()) return false;
    return this.browserImportOptIn || getEffectivePrivacyPolicy().browserImportOptIn;
  }

  setBrowserImportEnabled(enabled: boolean): void {
    if (isBrowserImportDisabledByBuildOrEnv()) {
      this.browserImportOptIn = false;
      return;
    }
    this.browserImportOptIn = enabled;
  }

  grant(input: {
    readonly id: string;
    readonly tier: CookieGrantTier;
    readonly domains: ReadonlyArray<string>;
    readonly threadId?: string;
    readonly threadTreeId?: string;
  }): ScopedCookieGrant {
    const normalizedDomains: string[] = [];
    for (const d of input.domains) {
      const clean = normalizeScopedCookieDomain(d);
      if (!clean) {
        throw new Error(
          `Invalid or wildcard cookie grant domain "${d}". Exact domains only (e.g. "example.com").`,
        );
      }
      if (!normalizedDomains.includes(clean)) normalizedDomains.push(clean);
    }
    if (normalizedDomains.length === 0) {
      throw new Error("At least one explicit target domain is required for a cookie grant.");
    }
    if (input.tier === "single-thread" && !input.threadId) {
      throw new Error("single-thread cookie grant requires threadId.");
    }
    if (input.tier === "thread-tree" && !input.threadTreeId) {
      throw new Error("thread-tree cookie grant requires threadTreeId.");
    }

    const record: ScopedCookieGrant = {
      id: input.id,
      tier: input.tier,
      domains: normalizedDomains,
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      ...(input.threadTreeId !== undefined ? { threadTreeId: input.threadTreeId } : {}),
      createdAt: new Date().toISOString(),
    };
    this.grants.set(record.id, record);
    return record;
  }

  listGrants(): ReadonlyArray<ScopedCookieGrant> {
    return [...this.grants.values()];
  }

  revoke(grantId: string): boolean {
    return this.grants.delete(grantId);
  }

  revokeThread(threadId: string): number {
    let removed = 0;
    for (const [id, g] of this.grants.entries()) {
      if (g.tier === "single-thread" && g.threadId === threadId) {
        this.grants.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  revokeThreadTree(threadTreeId: string): number {
    let removed = 0;
    for (const [id, g] of this.grants.entries()) {
      if (g.tier === "thread-tree" && g.threadTreeId === threadTreeId) {
        this.grants.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  revokeAll(): void {
    this.grants.clear();
  }

  /**
   * Resolves all domains explicitly granted to an agent thread for cookie copying
   * into its ephemeral `temp:t8gnull-preview-agent-<threadId>` partition.
   * Combines in-memory grants with persisted `privacy-policy.json` grants when `includePersisted` is true.
   */
  resolveAllowedDomainsForAgent(input: {
    readonly threadId: string;
    readonly threadTreeId?: string;
    readonly includePersisted?: boolean;
    readonly baseDir?: string;
  }): ReadonlyArray<string> {
    const allowed = new Set<string>();
    const allGrants: ScopedCookieGrant[] = [...this.grants.values()];
    if (input.includePersisted) {
      for (const persisted of readPrivacyState(input.baseDir).cookieGrants) {
        if (!this.grants.has(persisted.id)) {
          allGrants.push(persisted);
        }
      }
    }
    for (const g of allGrants) {
      const applies =
        g.tier === "standing-domain" ||
        (g.tier === "single-thread" && g.threadId === input.threadId) ||
        (g.tier === "thread-tree" &&
          input.threadTreeId !== undefined &&
          g.threadTreeId === input.threadTreeId);
      if (applies) {
        for (const rawDomain of g.domains) {
          const clean = normalizeScopedCookieDomain(rawDomain);
          if (clean) allowed.add(clean);
        }
      }
    }
    return [...allowed];
  }
}

export const globalCookieGrantStore = new ScopedCookieGrantStore();

export interface ElectronCookieLike {
  readonly name: string;
  readonly value: string;
  readonly domain?: string;
  readonly path?: string;
  readonly secure?: boolean;
  readonly httpOnly?: boolean;
  readonly expirationDate?: number;
  readonly sameSite?: "unspecified" | "no_restriction" | "lax" | "strict";
}

export interface CookieSessionLike {
  readonly cookies: {
    readonly get: (filter: Record<string, unknown>) => Promise<ReadonlyArray<ElectronCookieLike>>;
    readonly set: (details: {
      url: string;
      name?: string;
      value?: string;
      domain?: string;
      path?: string;
      secure?: boolean;
      httpOnly?: boolean;
      expirationDate?: number;
      sameSite?: "unspecified" | "no_restriction" | "lax" | "strict";
    }) => Promise<void>;
    readonly remove?: (url: string, name: string) => Promise<void>;
    readonly flushStore?: () => Promise<void>;
  };
  readonly clearStorageData?: (options?: Record<string, unknown>) => Promise<void>;
}

/**
 * Surgically copies ONLY explicitly granted domain cookies from the User Preview session into
 * an ephemeral Agent Preview session for a specific thread (single-thread / thread-tree / standing-domain).
 * Never copies ungranted domains and never touches the source jar if no grant matches.
 */
export async function copyScopedCookiesToAgentSession(input: {
  readonly sourceSession: CookieSessionLike;
  readonly targetSession: CookieSessionLike;
  readonly threadId: string;
  readonly threadTreeId?: string;
  readonly grantStore?: ScopedCookieGrantStore;
  readonly includePersisted?: boolean;
  readonly baseDir?: string;
}): Promise<{
  readonly copied: number;
  readonly skipped: number;
  readonly allowedDomains: ReadonlyArray<string>;
}> {
  const store = input.grantStore ?? globalCookieGrantStore;
  const allowedDomains = store.resolveAllowedDomainsForAgent({
    threadId: input.threadId,
    ...(input.threadTreeId !== undefined ? { threadTreeId: input.threadTreeId } : {}),
    ...(input.includePersisted !== undefined ? { includePersisted: input.includePersisted } : {}),
    ...(input.baseDir !== undefined ? { baseDir: input.baseDir } : {}),
  });
  if (allowedDomains.length === 0) {
    return { copied: 0, skipped: 0, allowedDomains };
  }
  const sourceCookies = await input.sourceSession.cookies.get({});
  let copied = 0;
  let skipped = 0;
  for (const cookie of sourceCookies) {
    const rawDomain = cookie.domain ?? "";
    if (!rawDomain || !cookieMatchesScopedDomains(rawDomain, allowedDomains)) {
      skipped += 1;
      continue;
    }
    const cleanHost = rawDomain.replace(/^\.+/, "");
    const protocol = cookie.secure ? "https" : "http";
    const cookiePath = cookie.path?.startsWith("/") ? cookie.path : "/";
    const url = `${protocol}://${cleanHost}${cookiePath}`;
    await input.targetSession.cookies.set({
      url,
      name: cookie.name,
      value: cookie.value,
      ...(rawDomain.startsWith(".") ? { domain: rawDomain } : {}),
      path: cookiePath,
      ...(cookie.secure !== undefined ? { secure: cookie.secure } : {}),
      ...(cookie.httpOnly !== undefined ? { httpOnly: cookie.httpOnly } : {}),
      ...(cookie.expirationDate !== undefined ? { expirationDate: cookie.expirationDate } : {}),
      ...(cookie.sameSite !== undefined ? { sameSite: cookie.sameSite } : {}),
    });
    copied += 1;
  }
  return { copied, skipped, allowedDomains };
}

/** Wipes cookies/storage from all provided Preview sessions and revokes all active scoped grants. */
export async function wipePreviewSessions(
  sessions: ReadonlyArray<CookieSessionLike>,
  grantStore: ScopedCookieGrantStore = globalCookieGrantStore,
): Promise<void> {
  grantStore.revokeAll();
  for (const sess of sessions) {
    if (typeof sess.clearStorageData === "function") {
      await sess.clearStorageData({
        storages: ["cookies", "localstorage", "indexdb", "serviceworkers", "cachestorage"],
      });
    }
    if (typeof sess.cookies.flushStore === "function") {
      await sess.cookies.flushStore();
    }
  }
}

/** Zeroes sensitive key buffers immediately after decrypting browser cookies. */
export function wipeSensitiveBuffers(
  buffers: ReadonlyArray<Buffer | Uint8Array | undefined>,
): void {
  for (const buf of buffers) {
    if (buf) buf.fill(0);
  }
}
