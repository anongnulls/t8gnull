import { expect, it, vi } from "vite-plus/test";

const { startAppServices } = vi.hoisted(() => ({
  startAppServices: vi.fn(() => ({
    load: async () => {},
    routesById: {},
    state: { location: { pathname: "/" } },
    getMatchedRoutes: () => ({ matchedRoutes: [] }),
  })),
}));
vi.mock("./appInit", () => ({ startAppServices }));
vi.mock("./AppRoot", () => ({ AppRoot: () => null }));
vi.mock("./i18n/runtime", () => ({ whenLocaleReady: async () => {} }));
vi.mock("react-dom/client", () => ({ default: { createRoot: () => ({ render: () => {} }) } }));

// Boots the entry in a fresh page that shares the tab's sessionStorage, as a reload does.
async function bootThenFailLazyChunk(sessionStorage: Map<string, string>) {
  vi.resetModules();
  const reload = vi.fn().mockName("location.reload");
  const page = Object.assign(new EventTarget(), {
    sessionStorage: {
      getItem: (key: string) => sessionStorage.get(key) ?? null,
      setItem: (key: string, value: string) => sessionStorage.set(key, value),
      removeItem: (key: string) => sessionStorage.delete(key),
    },
    location: { reload },
  });
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { getElementById: () => ({}) }));
  try {
    const { boot } = await import("./bootstrap");
    await boot;
    page.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
    return reload;
  } finally {
    vi.unstubAllGlobals();
  }
}

it("reloads only once when a lazy chunk fails after every boot", async () => {
  const sessionStorage = new Map<string, string>();

  expect(await bootThenFailLazyChunk(sessionStorage)).toHaveBeenCalledTimes(1);
  expect(await bootThenFailLazyChunk(sessionStorage)).not.toHaveBeenCalled();
});

it.each(["ready", "failed"])(
  "gates desktop services on endpoint readiness (%s)",
  async (outcome) => {
    vi.resetModules();
    startAppServices.mockClear();
    const ready = Promise.withResolvers<void>();
    const waitForLocalEnvironment = vi.fn(() => ready.promise);
    const page = Object.assign(new EventTarget(), {
      desktopBridge: { waitForLocalEnvironment },
    });
    vi.stubGlobal("window", page);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { getElementById: () => ({}) }));
    try {
      const { startup } = await import("./main");
      expect(waitForLocalEnvironment).toHaveBeenCalledOnce();
      expect(startAppServices).not.toHaveBeenCalled();
      if (outcome === "failed") {
        ready.reject(new Error("Desktop bridge unavailable"));
        await expect(startup).rejects.toThrow("Desktop bridge unavailable");
        expect(startAppServices).not.toHaveBeenCalled();
      } else {
        ready.resolve();
        await startup;
        expect(startAppServices).toHaveBeenCalledOnce();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
