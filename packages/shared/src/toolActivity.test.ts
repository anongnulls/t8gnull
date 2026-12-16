import { describe, expect, it } from "vite-plus/test";

import {
  classifyToolActivity,
  deriveToolActivityPresentation,
  mergeToolActivityData,
  webPageDestination,
} from "./toolActivity.ts";

describe("toolActivity", () => {
  it("removes only a trailing exit code marker from tool output", () => {
    const title = "Build";
    const output = "First <exited with exit code 1>\nRetry succeeded";
    expect(
      deriveToolActivityPresentation({
        title,
        detail: `${output}\n  <exited with exit code 12>  `,
      }),
    ).toEqual({ summary: title, detail: output });
    expect(deriveToolActivityPresentation({ title, detail: "<exited with exit code 0>" })).toEqual({
      summary: title,
    });
  });

  it.each(["complete", "completed", "started"])(
    "suppresses repeated titles with a %s suffix regardless of whitespace",
    (suffix) => {
      const title = "Build project";
      for (const detail of [`${title} ${suffix}`, `  Build\tproject  \n${suffix}  `]) {
        expect(deriveToolActivityPresentation({ title, detail })).toEqual({ summary: title });
      }
      const detail = `${title} ${suffix} with warnings`;
      expect(deriveToolActivityPresentation({ title, detail })).toEqual({ summary: title, detail });
    },
  );

  it("extracts only the requested web host and ignores non-web targets", () => {
    expect(webPageDestination("https://Docs.Example.org:8080/a?query=test#fragment")).toEqual({
      requestedHost: "docs.example.org",
    });
    for (const value of [undefined, "relative", "file:///tmp/x", "mailto:docs@example.org"]) {
      expect(webPageDestination(value)).toEqual({});
    }
  });

  it("classifies from kind and toolName without sniffing titles", () => {
    expect(classifyToolActivity({ data: { kind: "read" } })).toBe("read");
    expect(classifyToolActivity({ data: { toolName: "Grep" } })).toBe("search");
    expect(classifyToolActivity({ data: { toolName: "Read" } })).toBe("read");
    for (const toolName of ["github.read_file", "mongodb.find", "mcp__github__read_file"]) {
      expect(classifyToolActivity({ data: { toolName } })).toBe("other");
    }
    expect(classifyToolActivity({ title: "Find", data: {} })).toBe("other");
  });

  it("keeps the previous rawInput when a later update is empty and replaces it otherwise", () => {
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: {}, kind: "read" }),
    ).toEqual({
      rawInput: { path: "src/a.ts" },
      kind: "read",
    });
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: { startLine: 4 } }),
    ).toEqual({ rawInput: { startLine: 4 } });
  });
});
