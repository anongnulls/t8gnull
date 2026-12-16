import { expect, it } from "vite-plus/test";

import { suggestMcpServerName } from "./agentTools.ts";

it("trims trailing hyphens before applying the 48-character server name limit", () => {
  const prefix = "a".repeat(47);
  // A separator at the limit is removed only if it ends the untruncated slug.
  expect(suggestMcpServerName(prefix + "---", new Set())).toBe(prefix);
  expect(suggestMcpServerName(prefix + "-b---", new Set())).toBe(prefix + "-");
  expect(suggestMcpServerName(prefix + "-b---", new Set([prefix + "-"]))).toBe(
    "a".repeat(46) + "-2",
  );
});
