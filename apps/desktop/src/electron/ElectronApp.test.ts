import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Electron from "electron";
import { beforeEach, vi } from "vite-plus/test";

const {
  getSystemLocaleMock,
  getUserDefaultMock,
  whenReadyMock,
  configureHostResolverMock,
  setSpellCheckerEnabledMock,
  setSpellCheckerDictionaryDownloadURLMock,
  onBeforeRequestMock,
  setProxyMock,
} = vi.hoisted(() => ({
  getSystemLocaleMock: vi.fn(() => "en-GB"),
  getUserDefaultMock: vi.fn((_key: string) => false),
  whenReadyMock: vi.fn(async () => {}),
  configureHostResolverMock: vi.fn(async () => {}),
  setSpellCheckerEnabledMock: vi.fn(),
  setSpellCheckerDictionaryDownloadURLMock: vi.fn(),
  onBeforeRequestMock: vi.fn(),
  setProxyMock: vi.fn(async () => {}),
}));

vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    getSystemLocale: getSystemLocaleMock,
    whenReady: whenReadyMock,
    configureHostResolver: configureHostResolverMock,
  },
  session: {
    defaultSession: {
      setSpellCheckerEnabled: setSpellCheckerEnabledMock,
      setSpellCheckerDictionaryDownloadURL: setSpellCheckerDictionaryDownloadURLMock,
      webRequest: {
        onBeforeRequest: onBeforeRequestMock,
      },
      setProxy: setProxyMock,
    },
  },
  systemPreferences: {
    getUserDefault: getUserDefaultMock,
  },
}));

import * as ElectronApp from "./ElectronApp.ts";
import { applyZeroEgressChromiumSwitches } from "../security/electronLockdown.ts";

describe("ElectronApp", () => {
  beforeEach(() => {
    getSystemLocaleMock.mockReset();
    getUserDefaultMock.mockReset();
    whenReadyMock.mockReset().mockResolvedValue(undefined);
    configureHostResolverMock.mockReset().mockResolvedValue(undefined);
    setSpellCheckerEnabledMock.mockReset();
    setSpellCheckerDictionaryDownloadURLMock.mockReset();
    onBeforeRequestMock.mockReset();
    setProxyMock.mockReset().mockResolvedValue(undefined);
  });

  it("keeps the macOS region override and hour cycle in the locale tag", () => {
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_GB"), "en-GB");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-US@rg=nlzzzz", "h12"), "en-NL-u-hc-h12");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_US@rg=nlzzzz"), "en-NL");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-GB", "h23"), "en-GB-u-hc-h23");
  });

  it("does not call configureHostResolver pre-ready in applyZeroEgressChromiumSwitches", () => {
    const appendSwitch = vi.fn();
    const fakeApp = {
      commandLine: {
        appendSwitch,
        hasSwitch: () => false,
        getSwitchValue: () => "",
      },
      configureHostResolver: configureHostResolverMock,
    } as unknown as Parameters<typeof applyZeroEgressChromiumSwitches>[0];

    applyZeroEgressChromiumSwitches(fakeApp);

    assert.strictEqual(configureHostResolverMock.mock.calls.length, 0);
    assert.isTrue(appendSwitch.mock.calls.length > 0);
  });

  it.effect(
    "calls configureHostResolver({ secureDnsMode: 'off' }) post-ready alongside lockdownDefaultSession",
    () =>
      Effect.gen(function* () {
        const order: string[] = [];
        whenReadyMock.mockImplementation(async () => {
          order.push("whenReady");
        });
        configureHostResolverMock.mockImplementation(async () => {
          order.push("configureHostResolver");
        });
        setProxyMock.mockImplementation(async () => {
          order.push("lockdownDefaultSession.setProxy");
        });

        const app = yield* ElectronApp.ElectronApp;
        yield* app.whenReady;

        assert.deepStrictEqual(configureHostResolverMock.mock.calls, [[{ secureDnsMode: "off" }]]);
        assert.deepStrictEqual(order, [
          "whenReady",
          "configureHostResolver",
          "lockdownDefaultSession.setProxy",
        ]);
      }).pipe(Effect.provide(ElectronApp.layer)),
  );

  it.effect("fails startup when the host resolver policy cannot be installed", () =>
    Effect.gen(function* () {
      configureHostResolverMock.mockRejectedValue(new Error("host-resolver-unavailable"));
      const app = yield* ElectronApp.ElectronApp;
      const error = yield* Effect.flip(app.whenReady);
      assert.instanceOf(error, ElectronApp.ElectronAppWhenReadyError);
      assert.equal(setProxyMock.mock.calls.length, 0);
    }).pipe(Effect.provide(ElectronApp.layer)),
  );

  it.effect("fails startup when the default session is missing", () =>
    Effect.gen(function* () {
      const session = Electron.session;
      const saved = session.defaultSession;
      try {
        Object.assign(session, { defaultSession: undefined });
        const app = yield* ElectronApp.ElectronApp;
        const error = yield* Effect.flip(app.whenReady);
        assert.instanceOf(error, ElectronApp.ElectronAppWhenReadyError);
      } finally {
        Object.assign(session, { defaultSession: saved });
      }
    }).pipe(Effect.provide(ElectronApp.layer)),
  );
});
