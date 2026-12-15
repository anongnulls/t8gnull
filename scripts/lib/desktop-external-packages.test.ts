import { assert, it, vi } from "@effect/vitest";

import {
  isBrowserImportDisabledByBuildEnv,
  selectDesktopRuntimeExternalDependencies,
} from "./desktop-external-packages.ts";

it("stages the native keyring only for explicit browser import builds", () => {
  const dependencies = { "@napi-rs/keyring": "1.3.0", "@crowecawcaw/xa11y": "0.13.0" };
  try {
    for (const value of [undefined, "1", "", "false"]) {
      vi.stubEnv("T8GNULL_DISABLE_BROWSER_IMPORT", value);
      assert.isTrue(isBrowserImportDisabledByBuildEnv());
      assert.deepStrictEqual(selectDesktopRuntimeExternalDependencies(dependencies), {
        "@crowecawcaw/xa11y": "0.13.0",
      });
    }
    vi.stubEnv("T8GNULL_DISABLE_BROWSER_IMPORT", "0");
    assert.isFalse(isBrowserImportDisabledByBuildEnv());
    assert.deepStrictEqual(selectDesktopRuntimeExternalDependencies(dependencies), dependencies);
  } finally {
    vi.unstubAllEnvs();
  }
});
