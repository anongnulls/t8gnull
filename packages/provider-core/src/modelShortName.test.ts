import { describe, expect, it } from "vite-plus/test";

import { modelShortName } from "./modelShortName.ts";

describe("modelShortName", () => {
  it("treats closed parentheticals as word separators and keeps unmatched opening parentheses", () => {
    // Only variant words remain when each closed annotation separates its neighbors.
    expect(modelShortName("Grok Pro(beta)Mini(fast)Preview", [])).toBeUndefined();
    expect(modelShortName("Grok Pro(beta", [])).toBe("Pro(beta");
  });

  it("preserves a long unmatched suffix within the suite time limit", () => {
    const name = `Pro${"(".repeat(4096)}`;
    expect(modelShortName(`Grok ${name}`, [])).toBe(name);
  });

  it.each([
    ["Claude Opus 5.5", ["Claude "], "Opus 5.5"],
    ["GPT-6.1-Sol", ["GPT-"], "6.1 Sol"],
    ["Grok 4 Pro", [], undefined],
    ["GPT-5.5", ["GPT-"], undefined],
  ] as const)("gives %s on families %j the short name %s", (name, families, expected) => {
    expect(modelShortName(name, families)).toBe(expected);
  });
});
