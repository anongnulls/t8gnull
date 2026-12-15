import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { closeWindowIfUnhandled } from "./closeWindowShortcut.ts";

describe("macOS close fallback", () => {
  it("only closes after an unclaimed, trusted Cmd+W", () => {
    vi.useFakeTimers();
    try {
      const close = vi.fn();
      const press = {
        key: "w",
        isComposing: false,
        repeat: false,
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
        metaKey: true,
        isTrusted: true,
        defaultPrevented: false,
      };
      const handled = { ...press };
      closeWindowIfUnhandled(handled, close);
      // A later renderer listener claims a tab or terminal close.
      handled.defaultPrevented = true;
      for (const extra of [
        { isTrusted: false },
        { ctrlKey: true },
        { metaKey: false },
        { altKey: true },
        { shiftKey: true },
        { repeat: true },
        { key: "q" },
        { isComposing: true },
      ]) {
        closeWindowIfUnhandled({ ...press, ...extra }, close);
      }
      vi.runAllTimers();
      assert.equal(close.mock.calls.length, 0);
      closeWindowIfUnhandled(press, close);
      assert.equal(close.mock.calls.length, 0);
      vi.runAllTimers();
      assert.equal(close.mock.calls.length, 1);
    } finally {
      vi.useRealTimers();
    }
  });
});
