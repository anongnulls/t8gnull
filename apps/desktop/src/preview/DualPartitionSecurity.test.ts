// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { writePrivacyState } from "@t3tools/shared/security/privacyPolicy";

import {
  type CookieSessionLike,
  type ElectronCookieLike,
  ScopedCookieGrantStore,
  assertAgentCannotAttachToUserPartition,
  checkCdpCommandAllowed,
  confinedPreviewDownloadDir,
  cookieMatchesScopedDomains,
  copyScopedCookiesToAgentSession,
  getAgentPreviewPartition,
  getUserPreviewPartition,
  isUserPreviewPartition,
  normalizeScopedCookieDomain,
  wipePreviewSessions,
  wipeSensitiveBuffers,
} from "./DualPartitionSecurity.ts";

function createFakeCookieSession(initial: ReadonlyArray<ElectronCookieLike> = []) {
  const stored: Array<ElectronCookieLike & { url?: string }> = [...initial];
  let clearedCount = 0;
  let flushedCount = 0;
  const session: CookieSessionLike = {
    cookies: {
      get: async () => [...stored],
      set: async (details) => {
        stored.push({
          name: details.name ?? "",
          value: details.value ?? "",
          ...(details.domain !== undefined ? { domain: details.domain } : {}),
          ...(details.path !== undefined ? { path: details.path } : {}),
          ...(details.secure !== undefined ? { secure: details.secure } : {}),
          ...(details.httpOnly !== undefined ? { httpOnly: details.httpOnly } : {}),
          url: details.url,
        });
      },
      flushStore: async () => {
        flushedCount += 1;
      },
    },
    clearStorageData: async () => {
      stored.length = 0;
      clearedCount += 1;
    },
  };
  return {
    session,
    stored,
    getClearedCount: () => clearedCount,
    getFlushedCount: () => flushedCount,
  };
}

describe("t8gnull DualPartitionSecurity", () => {
  it("separates persistent user partition from ephemeral per-thread agent partitions", () => {
    const userPart = getUserPreviewPartition();
    const agentPart = getAgentPreviewPartition("thread-abc");

    expect(userPart).toBe("persist:t8gnull-preview-user");
    expect(agentPart).toBe("temp:t8gnull-preview-agent-thread-abc");
    expect(isUserPreviewPartition(userPart)).toBe(true);
    expect(isUserPreviewPartition(agentPart)).toBe(false);

    expect(() => assertAgentCannotAttachToUserPartition(userPart)).toThrow();
    expect(() => assertAgentCannotAttachToUserPartition("persist:anything")).toThrow();
    expect(() => assertAgentCannotAttachToUserPartition(agentPart)).not.toThrow();
  });

  it("rejects wildcard cookie domains and enforces exact/subdomain matching", () => {
    expect(normalizeScopedCookieDomain("*")).toBeNull();
    expect(normalizeScopedCookieDomain("*.example.com")).toBeNull();
    expect(normalizeScopedCookieDomain("")).toBeNull();
    expect(normalizeScopedCookieDomain("https://Example.COM/path")).toBe("example.com");

    expect(cookieMatchesScopedDomains(".example.com", ["example.com"])).toBe(true);
    expect(cookieMatchesScopedDomains("app.example.com", ["example.com"])).toBe(true);
    expect(cookieMatchesScopedDomains("evil-example.com", ["example.com"])).toBe(false);
    expect(cookieMatchesScopedDomains("other.org", ["example.com"])).toBe(false);
  });

  it("enforces BrowserImport default OFF and 3-tier revocable cookie grants", () => {
    const store = new ScopedCookieGrantStore();
    expect(store.isBrowserImportEnabled()).toBe(false);

    expect(() => store.grant({ id: "bad", tier: "standing-domain", domains: ["*"] })).toThrow();
    expect(() =>
      store.grant({ id: "bad2", tier: "single-thread", domains: ["example.com"] }),
    ).toThrow();

    store.grant({
      id: "g1",
      tier: "single-thread",
      domains: ["example.com"],
      threadId: "t1",
    });
    store.grant({
      id: "g2",
      tier: "thread-tree",
      domains: ["docs.example.com"],
      threadTreeId: "tree-1",
    });
    store.grant({
      id: "g3",
      tier: "standing-domain",
      domains: ["api.local"],
    });

    expect(store.listGrants()).toHaveLength(3);
    expect(store.revokeThread("t1")).toBe(1);
    expect(store.revokeThreadTree("tree-1")).toBe(1);
    expect(store.revoke("g3")).toBe(true);
    expect(store.listGrants()).toHaveLength(0);
  });

  it("blocks dangerous CDP commands, unknown methods, and non-http(s) navigations via strict allowlist", () => {
    expect(checkCdpCommandAllowed("Page.navigate", { url: "file:///etc/passwd" }).allowed).toBe(
      false,
    );
    expect(
      checkCdpCommandAllowed("Page.navigate", { url: "data:text/html,<script>alert(1)</script>" })
        .allowed,
    ).toBe(false);
    expect(checkCdpCommandAllowed("Page.navigate", { url: "chrome://settings" }).allowed).toBe(
      false,
    );
    expect(
      checkCdpCommandAllowed("Page.navigate", { url: "devtools://devtools/bundled" }).allowed,
    ).toBe(false);
    expect(checkCdpCommandAllowed("Page.navigate", { url: "javascript:alert(1)" }).allowed).toBe(
      false,
    );
    expect(checkCdpCommandAllowed("Page.navigate", { url: "http://127.0.0.1:3000" }).allowed).toBe(
      true,
    );
    expect(
      checkCdpCommandAllowed("Page.navigate", { url: "https://example.com/app" }).allowed,
    ).toBe(true);
    expect(checkCdpCommandAllowed("Browser.setDownloadBehavior").allowed).toBe(false);
    expect(checkCdpCommandAllowed("Network.getCookies").allowed).toBe(false);
    expect(checkCdpCommandAllowed("Storage.getCookies").allowed).toBe(false);
    expect(checkCdpCommandAllowed("Target.createTarget").allowed).toBe(false);
    expect(checkCdpCommandAllowed("Target.createBrowserContext").allowed).toBe(false);
    expect(checkCdpCommandAllowed("UnknownDomain.arbitraryMethod").allowed).toBe(false);
    expect(checkCdpCommandAllowed("DOM.setFileInputFiles").allowed).toBe(false);
    expect(checkCdpCommandAllowed("DOM.getDocument").allowed).toBe(true);
  });

  it("rejects multi-label Public Suffixes (co.uk, com.au, github.io, vercel.app, gov.uk) in cookie grants", () => {
    for (const suffix of [
      "co.uk",
      "com.au",
      "github.io",
      "vercel.app",
      "gov.uk",
      "netlify.app",
      "s3.amazonaws.com",
      "...example.com",
    ]) {
      expect(normalizeScopedCookieDomain(suffix)).toBeNull();
    }
    expect(normalizeScopedCookieDomain("app.github.io")).toBe("app.github.io");
    expect(normalizeScopedCookieDomain("example.co.uk")).toBe("example.co.uk");
    expect(normalizeScopedCookieDomain("example.com.")).toBe("example.com");
    expect(normalizeScopedCookieDomain("example.xn--p1ai")).toBe("example.xn--p1ai");
  });

  it("assigns distinct non-persistent per-thread agent partitions and blocks user partition attachment", () => {
    const partA = getAgentPreviewPartition("thread-alpha");
    const partB = getAgentPreviewPartition("thread-beta");
    expect(partA).not.toBe(partB);
    expect(partA.startsWith("temp:")).toBe(true);
    expect(partB.startsWith("temp:")).toBe(true);
    expect(() => assertAgentCannotAttachToUserPartition(partA)).not.toThrow();
    expect(() =>
      assertAgentCannotAttachToUserPartition("persist:t8gnull-preview-user"),
    ).toThrow();
  });

  it("confines preview downloads against path traversal and wipes sensitive buffers", () => {
    const dir = confinedPreviewDownloadDir("/tmp/t8gnull-base", "../../etc/passwd");
    expect(
      dir.startsWith(NodePath.join("/tmp/t8gnull-base", "t8gnull", "preview-downloads")),
    ).toBe(true);
    expect(dir.includes("..")).toBe(false);

    const secret = Buffer.from("top-secret-key-material");
    wipeSensitiveBuffers([secret, undefined]);
    expect(secret.every((b) => b === 0)).toBe(true);
  });

  it("Tier 1 (single-thread): copies only granted domain cookies to that exact thread and never to subagents/siblings", async () => {
    const store = new ScopedCookieGrantStore();
    store.grant({
      id: "t1-grant",
      tier: "single-thread",
      domains: ["app.example.com"],
      threadId: "thread-root",
    });

    const userJar = createFakeCookieSession([
      { name: "session", value: "app-tok", domain: ".app.example.com", path: "/", secure: true },
      { name: "bank", value: "secret-bank", domain: "bank.example.org", path: "/", secure: true },
    ]);
    const targetRoot = createFakeCookieSession();
    const targetSubagent = createFakeCookieSession();

    const rootRes = await copyScopedCookiesToAgentSession({
      sourceSession: userJar.session,
      targetSession: targetRoot.session,
      threadId: "thread-root",
      threadTreeId: "tree-1",
      grantStore: store,
    });
    expect(rootRes.copied).toBe(1);
    expect(rootRes.skipped).toBe(1);
    expect(targetRoot.stored.map((c) => c.name)).toEqual(["session"]);

    const subRes = await copyScopedCookiesToAgentSession({
      sourceSession: userJar.session,
      targetSession: targetSubagent.session,
      threadId: "thread-child",
      threadTreeId: "tree-1",
      grantStore: store,
    });
    expect(subRes.copied).toBe(0);
    expect(targetSubagent.stored).toHaveLength(0);
  });

  it("Tier 2 (thread-tree): shares granted domain cookies with root + subagents in same tree, isolated from other threads", async () => {
    const store = new ScopedCookieGrantStore();
    store.grant({
      id: "tree-grant",
      tier: "thread-tree",
      domains: ["staging.internal.dev"],
      threadTreeId: "tree-alpha",
    });

    const userJar = createFakeCookieSession([
      { name: "auth", value: "stg-tok", domain: "staging.internal.dev", path: "/", secure: true },
      { name: "other", value: "nope", domain: "prod.internal.dev", path: "/", secure: true },
    ]);
    const childInTree = createFakeCookieSession();
    const unrelatedThread = createFakeCookieSession();

    const childRes = await copyScopedCookiesToAgentSession({
      sourceSession: userJar.session,
      targetSession: childInTree.session,
      threadId: "subagent-42",
      threadTreeId: "tree-alpha",
      grantStore: store,
    });
    expect(childRes.copied).toBe(1);
    expect(childInTree.stored.map((c) => c.name)).toEqual(["auth"]);

    const unrelatedRes = await copyScopedCookiesToAgentSession({
      sourceSession: userJar.session,
      targetSession: unrelatedThread.session,
      threadId: "other-thread",
      threadTreeId: "tree-beta",
      grantStore: store,
    });
    expect(unrelatedRes.copied).toBe(0);
    expect(unrelatedThread.stored).toHaveLength(0);

    // Revoking tree immediately blocks subsequent copies.
    expect(store.revokeThreadTree("tree-alpha")).toBe(1);
    const afterRevoke = createFakeCookieSession();
    const revokedRes = await copyScopedCookiesToAgentSession({
      sourceSession: userJar.session,
      targetSession: afterRevoke.session,
      threadId: "subagent-43",
      threadTreeId: "tree-alpha",
      grantStore: store,
    });
    expect(revokedRes.copied).toBe(0);
  });

  it("Tier 3 (standing-domain) + persisted privacy-policy + wipePreviewSessions", async () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t8gnull-grants-"));
    try {
      writePrivacyState(
        {
          cookieGrants: [
            {
              id: "standing-1",
              tier: "standing-domain",
              domains: ["docs.example.com"],
              createdAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        },
        tmpDir,
      );

      const userJar = createFakeCookieSession([
        { name: "docs_sid", value: "ok", domain: "docs.example.com", path: "/", secure: true },
        { name: "evil_sid", value: "no", domain: "evil-docs.example.com", path: "/", secure: true },
      ]);
      const anyAgent = createFakeCookieSession();
      const store = new ScopedCookieGrantStore();

      const res = await copyScopedCookiesToAgentSession({
        sourceSession: userJar.session,
        targetSession: anyAgent.session,
        threadId: "any-thread",
        grantStore: store,
        includePersisted: true,
        baseDir: tmpDir,
      });
      expect(res.copied).toBe(1);
      expect(anyAgent.stored.map((c) => c.name)).toEqual(["docs_sid"]);

      store.grant({ id: "mem-1", tier: "standing-domain", domains: ["api.example.com"] });
      await wipePreviewSessions([userJar.session, anyAgent.session], store);
      expect(store.listGrants()).toHaveLength(0);
      expect(userJar.stored).toHaveLength(0);
      expect(anyAgent.stored).toHaveLength(0);
      expect(userJar.getClearedCount()).toBe(1);
      expect(anyAgent.getFlushedCount()).toBe(1);
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
