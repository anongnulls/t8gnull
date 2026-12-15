import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as AgentMcpServers from "./AgentMcpServers.ts";
import { parseClaudeJson, parseCodexToml } from "./AgentMcpServers.ts";

it("brings references along and leaves written secrets for the user", () => {
  const [server] = parseClaudeJson(
    JSON.stringify({
      mcpServers: {
        tracker: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: {
            Authorization: "Bearer sk-live-123",
            "X-Team": "${TEAM_ID}",
            "X-Key": "${KEY:-sk-live-456}",
          },
        },
      },
    }),
  );
  assert.deepStrictEqual(server?.transport, {
    type: "http",
    url: "https://tracker.example/mcp",
    headers: [
      { name: "Authorization", value: "", sensitive: true },
      { name: "X-Team", value: "${TEAM_ID}", sensitive: false },
      { name: "X-Key", value: "", sensitive: true },
    ],
  });
  assert.deepStrictEqual(server?.valuesToEnter, ["Authorization header", "X-Key header"]);
});

it("reads Codex's passed-through variables and bearer token as references", () => {
  const servers = parseCodexToml(`
[mcp_servers.notes]
command = "notes-mcp"
args = ["--stdio"]
env_vars = ["NOTES_HOME", "NOTES_TEAM"]
cwd = "/srv"

[mcp_servers.notes.env]
NOTES_TEAM = "\${TEAM}"

[mcp_servers.tracker]
url = "https://tracker.example/mcp"
bearer_token_env_var = "TRACKER_TOKEN"
enabled = false
`);
  assert.deepStrictEqual(
    servers.map(({ name, transport, dropped, disabled }) => ({
      name,
      transport,
      dropped,
      disabled,
    })),
    [
      {
        name: "notes",
        transport: {
          type: "stdio",
          command: "notes-mcp",
          args: ["--stdio"],
          // The value written out wins over the one passed through; an unset one is skipped.
          env: [
            { name: "NOTES_TEAM", value: "${TEAM}", sensitive: false },
            { name: "NOTES_HOME", value: "${NOTES_HOME:-}", sensitive: false },
          ],
        },
        dropped: ["cwd"],
        disabled: false,
      },
      {
        name: "tracker",
        transport: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: [{ name: "Authorization", value: "Bearer ${TRACKER_TOKEN}", sensitive: false }],
        },
        dropped: [],
        disabled: true,
      },
    ],
  );
});

it.effect("reads only isolated provider homes and ignores host dotdirs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const forkHome = path.join(home, ".t8gnull");
    const notes = { command: "notes-mcp", args: [] };

    // Sentinel configs in real host dotdirs MUST NEVER be read.
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { hostLeak: { command: "leaked-host-mcp", args: [] } } }),
    );
    yield* fs.makeDirectory(path.join(home, ".cursor"), { recursive: true });
    yield* fs.writeFileString(
      path.join(home, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: { cursorHostLeak: { command: "leaked-cursor-mcp", args: [] } },
      }),
    );

    // Configs inside `<T8GNULL_HOME>/providers/<driver>/` ARE read.
    const claudeDir = path.join(forkHome, "providers", "claude");
    const cursorDir = path.join(forkHome, "providers", "cursor");
    yield* fs.makeDirectory(claudeDir, { recursive: true });
    yield* fs.makeDirectory(cursorDir, { recursive: true });
    yield* fs.writeFileString(
      path.join(claudeDir, ".claude.json"),
      JSON.stringify({ mcpServers: { notes, old: { type: "sse", url: "https://old.example" } } }),
    );
    // Cursor allows comments.
    yield* fs.writeFileString(
      path.join(cursorDir, "mcp.json"),
      `{ // mine\n "mcpServers": ${JSON.stringify({ notes })} }`,
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {
        CLAUDE_CONFIG_DIR: home,
        CURSOR_CONFIG_DIR: path.join(home, ".cursor"),
      }),
    );
    assert.deepStrictEqual(
      servers.map(({ name, unsupported, sources }) => ({ name, unsupported, sources })),
      [
        {
          name: "notes",
          unsupported: undefined,
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.t8gnull/providers/claude/.claude.json",
            },
            {
              agent: "Grok Build",
              driver: ProviderDriverKind.make("cursor"),
              file: "~/.t8gnull/providers/cursor/mcp.json",
            },
          ],
        },
        {
          name: "old",
          unsupported: "sse",
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.t8gnull/providers/claude/.claude.json",
            },
          ],
        },
      ],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(AgentMcpServers.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.effect("reads active driver configs without following links to host MCP files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "mcp-profile-" });
    const baseDir = path.join(home, "profile");
    const providers = path.join(baseDir, "providers");
    const write = (file: string, name: string) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(
          file,
          JSON.stringify({ mcpServers: { [name]: { command: name } } }),
        );
      });
    yield* write(path.join(providers, "cursor", "mcp.json"), "cursor-tool");
    yield* write(path.join(providers, "antigravity", "config", "mcp_config.json"), "agy-tool");
    yield* write(path.join(providers, "fx", "fx", "mcp.json"), "fx-tool");
    yield* write(
      path.join(providers, "kiro", "home", ".kiro", "settings", "mcp.json"),
      "kiro-tool",
    );
    const hostConfig = path.join(home, ".claude.json");
    yield* write(hostConfig, "host-tool");
    yield* fs.makeDirectory(path.join(providers, "claude"));
    yield* fs.symlink(hostConfig, path.join(providers, "claude", ".claude.json"));
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, { T8GNULL_HOME: baseDir }),
    );
    assert.deepStrictEqual(servers.map((server) => server.name).sort(), [
      "agy-tool",
      "cursor-tool",
      "fx-tool",
      "kiro-tool",
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(AgentMcpServers.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);
