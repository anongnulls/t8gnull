import { describe, expect, it } from "vite-plus/test";
import type { BrowserImportSource } from "@t3tools/contracts";

import {
  formatInitialAllowedDomains,
  initialTargetSelection,
  refreshedSourceProfileDirectory,
} from "./browserImportWizard.logic";

const source = (over: Partial<BrowserImportSource> = {}): BrowserImportSource => ({
  id: "helium",
  name: "Helium",
  profiles: [{ directory: "Default", name: "You" }],
  ...over,
});

describe("refreshedSourceProfileDirectory", () => {
  const refreshed = source({
    profiles: [
      { directory: "Default", name: "Personal" },
      { directory: "Profile 2", name: "Work" },
    ],
  });

  it("preserves a selected non-first profile after the browser quits", () => {
    expect(refreshedSourceProfileDirectory("Profile 2", refreshed)).toBe("Profile 2");
  });
});

describe("initialTargetSelection", () => {
  it("defaults to the Default profile when no custom profiles exist", () => {
    const onlyDefault = [{ id: "default", name: "Default" }];
    expect(initialTargetSelection(true, onlyDefault)).toEqual({
      kind: "existing",
      profileId: "default",
    });
    expect(initialTargetSelection(true, onlyDefault, false)).toEqual({
      kind: "existing",
      profileId: "default",
    });
  });

  it("keeps New profile as default when custom profiles already exist", () => {
    const withCustom = [
      { id: "default", name: "Default" },
      { id: "profile-work", name: "Work" },
    ];
    expect(initialTargetSelection(true, withCustom, true)).toEqual({ kind: "new" });
    expect(initialTargetSelection(false, withCustom, true)).toEqual({
      kind: "existing",
      profileId: "default",
    });
  });
});

describe("formatInitialAllowedDomains", () => {
  it("normalizes, deduplicates, and filters wildcards from grant domains", () => {
    expect(
      formatInitialAllowedDomains(["x.com", " .X.com ", "*.invalid.example", "app.example.com"]),
    ).toBe("x.com, app.example.com");
    expect(formatInitialAllowedDomains([])).toBe("");
    expect(formatInitialAllowedDomains(undefined)).toBe("");
  });
});
