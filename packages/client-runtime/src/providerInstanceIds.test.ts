import { describe, expect, it } from "vite-plus/test";

import { deriveAvailableInstanceId, deriveInstanceId } from "./providerInstanceIds.ts";

describe("deriveInstanceId", () => {
  it("trims both edge separators and keeps the normalized internal separators", () => {
    expect(deriveInstanceId("driver", "_First_Second_Third_")).toBe("driver_first_second_third");
    expect(deriveInstanceId("driver", "___First___Second---Third___")).toBe(
      "driver_first_second_third",
    );
    expect(deriveInstanceId("driver", "___")).toBe("");
  });
});

describe("deriveAvailableInstanceId", () => {
  it("derives a collision-free instance id without exceeding the slug limit", () => {
    const derive = (label: string) => `acpRegistry_${label}`;
    const existing = new Set(["acpRegistry_gemini", "acpRegistry_gemini_2"]);

    expect(deriveAvailableInstanceId(derive, "gemini", existing)).toBe("acpRegistry_gemini_3");

    const longBase = `acpRegistry_${"a".repeat(48)}`;
    expect(deriveAvailableInstanceId(() => longBase, "ignored", new Set([longBase]))).toHaveLength(
      62,
    );
  });
});
