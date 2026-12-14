/** Electron 44 zero-egress lockdown: Chromium switches, defaultSession wall, and onBeforeRequest mux. */

import type * as Electron from "electron";
import { isAllowedLoopbackHost } from "@t3tools/shared/security/egressFirewall";

export const ZERO_EGRESS_CHROMIUM_SWITCHES: ReadonlyArray<
  readonly [string] | readonly [string, string]
> = [
  ["disable-background-networking"],
  ["disable-component-update"],
  ["disable-domain-reliability"],
  ["disable-sync"],
  ["disable-client-side-phishing-detection"],
  ["disable-default-apps"],
  ["metrics-recording-only"],
  ["no-pings"],
  ["no-default-browser-check"],
  ["force-webrtc-ip-handling-policy", "disable_non_proxied_udp"],
  ["disable-quic"],
  ["dns-prefetch-disable"],
  ["disable-breakpad"],
  ["disable-crash-reporter"],
];

export const ZERO_EGRESS_DISABLED_FEATURES: ReadonlyArray<string> = [
  "DnsOverHttps",
  "AsyncDns",
  "NetworkTimeServiceQuerying",
  "SafeBrowsingEnhancedProtection",
  "PrivacySandboxSettings4",
  "OptimizationGuideModelDownloading",
  "DialMediaRouteProvider",
  "GlobalMediaControls",
  "InterestFeedContentSuggestions",
  "AutofillServerCommunication",
  "MediaRouter",
  "OptimizationHints",
  "Translate",
];

const ALLOWED_DEFAULT_SESSION_PROTOCOLS = new Set([
  "t8gnull:",
  "t8gnull-dev:",
  "data:",
  "blob:",
  "devtools:",
  "chrome-extension:",
]);

export function isAllowedDefaultSessionUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (ALLOWED_DEFAULT_SESSION_PROTOCOLS.has(parsed.protocol)) {
      return true;
    }
    if (
      parsed.protocol === "http:" ||
      parsed.protocol === "https:" ||
      parsed.protocol === "ws:" ||
      parsed.protocol === "wss:"
    ) {
      return isAllowedLoopbackHost(parsed.hostname);
    }
    return false;
  } catch {
    return false;
  }
}

export function buildMergedDisableFeatures(
  ...featureLists: ReadonlyArray<string | null | undefined>
): string {
  const merged = new Set<string>(ZERO_EGRESS_DISABLED_FEATURES);
  for (const list of featureLists) {
    if (!list) continue;
    for (const item of list.split(",")) {
      const trimmed = item.trim();
      if (trimmed) merged.add(trimmed);
    }
  }
  return [...merged].join(",");
}

export function applyZeroEgressChromiumSwitches(
  app: Electron.App,
  extraDisableFeatures?: string | null,
): void {
  for (const entry of ZERO_EGRESS_CHROMIUM_SWITCHES) {
    if (entry.length === 2) {
      app.commandLine.appendSwitch(entry[0], entry[1]);
    } else {
      app.commandLine.appendSwitch(entry[0]);
    }
  }

  const existing = app.commandLine.hasSwitch("disable-features")
    ? app.commandLine.getSwitchValue("disable-features")
    : undefined;
  const merged = buildMergedDisableFeatures(existing, extraDisableFeatures);
  app.commandLine.appendSwitch("disable-features", merged);
}

/**
 * Disables Chromium Secure DNS (DoH) after `app.whenReady()`.
 * Electron rejects `configureHostResolver` if invoked before the app is ready.
 */
export async function disableSecureDnsHostResolver(
  app: Pick<Electron.App, "configureHostResolver">,
): Promise<void> {
  if (typeof app.configureHostResolver !== "function") {
    return;
  }
  await app.configureHostResolver({ secureDnsMode: "off" });
}

export type BeforeRequestHandler = (
  details: Electron.OnBeforeRequestListenerDetails,
) => Electron.CallbackResponse | undefined;

const sessionFilters = new WeakMap<Electron.Session, Map<string, BeforeRequestHandler>>();

/**
 * Composed single-slot `onBeforeRequest` multiplexer per Electron Session.
 * Prevents any subsystem (e.g. LoopbackTunnel) from clobbering security filters.
 */
export function registerBeforeRequestFilter(
  session: Electron.Session,
  id: string,
  handler: BeforeRequestHandler,
): () => void {
  let filters = sessionFilters.get(session);
  if (!filters) {
    filters = new Map<string, BeforeRequestHandler>();
    sessionFilters.set(session, filters);
    session.webRequest.onBeforeRequest((details, callback) => {
      const current = sessionFilters.get(session);
      if (current) {
        for (const fn of current.values()) {
          const result = fn(details);
          if (result !== undefined) {
            callback(result);
            return;
          }
        }
      }
      callback({});
    });
  }
  filters.set(id, handler);
  return () => {
    filters?.delete(id);
  };
}

export function disableSpellCheckerOnSession(session: Electron.Session): void {
  try {
    session.setSpellCheckerEnabled(false);
    session.setSpellCheckerDictionaryDownloadURL("http://127.0.0.1:1/");
  } catch {
    // Ignore if unavailable in test mocks.
  }
}

export async function lockdownDefaultSession(defaultSession: Electron.Session): Promise<void> {
  disableSpellCheckerOnSession(defaultSession);

  // Wall 1: composed webRequest blocking every non-loopback / non-app-scheme URL
  registerBeforeRequestFilter(defaultSession, "t8gnull-zero-egress-default", (details) => {
    if (!isAllowedDefaultSessionUrl(details.url)) {
      return { cancel: true };
    }
    return undefined;
  });

  // Wall 2: dead sinkhole proxy catching requests that bypass webRequest (SW, preconnect, WS, internal fetches)
  await defaultSession.setProxy({
    mode: "fixed_servers",
    proxyRules: "127.0.0.1:1",
    proxyBypassRules: "127.0.0.1,::1,localhost",
  });
}
