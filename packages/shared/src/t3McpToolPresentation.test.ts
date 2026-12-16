import { describe, expect, it } from "vite-plus/test";

import {
  T3_MCP_TOOL_NAMES,
  resolveT3McpSummaryAction,
  resolveT3McpToolId,
  resolveT3McpToolPresentation,
} from "./t3McpToolPresentation.ts";

describe("resolveT3McpToolId", () => {
  it.each(["\n", "\r", "\u2028", "\u2029"])(
    "rejects %j in a label even when the last line ends with a known tool",
    (separator) => {
      expect(resolveT3McpToolId(`0-local-thread${separator}other_t3_queue`)).toBeNull();
      expect(resolveT3McpToolId(`t3-code ·${separator}t3_queue`)).toBeNull();
    },
  );

  it.each(["t3-code. t3_queue", "t3code:\tt3_queue", "t3_code/ t3_queue"])(
    "rejects whitespace after the namespace separator in %j",
    (label) => expect(resolveT3McpToolId(label)).toBeNull(),
  );

  it("requires a tool after the MCP server alias and returns its unqualified name", () => {
    expect(resolveT3McpToolId("mcp__t3-code__")).toBeNull();
    expect(resolveT3McpToolId("mcp__t3-code__t3_queue")).toBe("t3_queue");
    expect(resolveT3McpToolId("t3-code · t3_queue")).toBe("t3_queue");
  });
});

describe("resolveT3McpToolPresentation", () => {
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const presentation = resolveT3McpToolPresentation(tool);
      for (const prefix of [
        "mcp__0-local__",
        "mcp__0_local__",
        "mcp__0-local-direct__",
        "mcp__0_local_direct__",
        "0-local-direct.",
        "0-local:",
        "mcp_0-local_",
        "0-local · ",
        "0-local-c26f2f1fb6fbbcc2_",
        "mcp__t3-code__",
        "mcp__t3_code__",
        "mcp__t3code__",
        "T3-code.",
        "t3code.",
        "t3-code-direct.",
        "mcp__t3_code_direct__",
        "t3_code/",
        "t3code:",
        "mcp_t3-code_",
        "T3 Code ",
        "t3-code · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveT3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__t3-code__t3_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("t3_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("t3_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("t3_thread_configure", {})).toBe("thread-configuration");
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
