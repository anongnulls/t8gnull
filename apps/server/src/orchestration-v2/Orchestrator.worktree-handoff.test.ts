import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const databaseLayer = SqlitePersistence.layerMemory;
const layer = Layer.mergeAll(
  NodeServices.layer,
  ProjectStore.layer.pipe(Layer.provide(databaseLayer)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "worktree-binding" },
    ProviderAdapterRegistry.layerFromAdapters([
      {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("unexpected provider startup"),
      },
    ]),
    { databaseLayer, runEffectWorker: false },
  ),
);
const projectId = ProjectId.make("project:binding");
const threadId = ThreadId.make("thread:binding");
const createThread = Effect.gen(function* () {
  const orchestrator = yield* OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("command:create"),
    threadId,
    projectId,
    title: "Worktree binding",
    modelSelection: { instanceId, model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  return orchestrator;
});

const ready = { submodulesDeferred: false } as const;
const deferred = { submodulesDeferred: true, setup: "withheld" } as const;
const binding = {
  type: "thread.metadata.update",
  commandId: CommandId.make("command:binding"),
  threadId,
  expectedWorktreePath: null,
  worktreePath: "/worktrees/binding",
  worktreeHandoffContinuation: "not-requested",
} as const;
const continuation = { messageId: MessageId.make("message:continue"), text: "Continue" };

it.effect.each([
  { name: "missing compare-and-set", update: { expectedWorktreePath: undefined } },
  { name: "non-null expected path", update: { expectedWorktreePath: "/old" } },
  { name: "empty path", update: { worktreePath: "" } },
  { name: "blank path", update: { worktreePath: "   " } },
  { name: "cleared path", update: { worktreePath: null } },
  { name: "scheduled without message", update: { worktreeHandoffContinuation: "scheduled" } },
  { name: "unrequested message", update: { continuation } },
  {
    name: "discarded message",
    update: { continuation, worktreeHandoffContinuation: "skipped-submodules" },
  },
  {
    name: "preparation without outcome",
    update: { worktreeHandoffContinuation: undefined, worktreeHandoffPreparation: ready },
  },
  {
    name: "scheduled despite deferral",
    update: {
      continuation,
      worktreeHandoffContinuation: "scheduled",
      worktreeHandoffPreparation: deferred,
    },
  },
  {
    name: "discarded despite readiness",
    update: {
      worktreeHandoffContinuation: "skipped-submodules",
      worktreeHandoffPreparation: ready,
    },
  },
] as const)("thread.metadata.update rejects $name", ({ update }) =>
  Effect.gen(function* () {
    const orchestrator = yield* createThread;
    const failure = yield* orchestrator.dispatch({ ...binding, ...update }).pipe(Effect.flip);
    expect(failure).toMatchObject({
      _tag: "OrchestratorDispatchError",
      cause: "The handoff outcome must match the new worktree binding and continuation.",
    });
    const records = yield* orchestrator.getThreadRecords(threadId, ["messages", "runs"]);
    expect(records.thread.worktreePath).toBeNull();
    expect(records.messages).toHaveLength(0);
    expect(records.runs).toHaveLength(0);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  { outcome: "scheduled", preparation: ready },
  { outcome: "skipped-submodules", preparation: deferred },
  { outcome: "not-requested", preparation: deferred },
  { outcome: "not-requested", preparation: ready },
  // Existing senders can omit the preparation record.
  { outcome: "scheduled", preparation: undefined },
  { outcome: "skipped-submodules", preparation: undefined },
  { outcome: "not-requested", preparation: undefined },
] as const)(
  "thread.metadata.update accepts $outcome with $preparation",
  ({ outcome, preparation }) =>
    Effect.gen(function* () {
      const orchestrator = yield* createThread;
      yield* orchestrator.dispatch({
        ...binding,
        worktreeHandoffContinuation: outcome,
        worktreeHandoffPreparation: preparation,
        ...(outcome === "scheduled" ? { continuation } : {}),
      });
      const records = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      expect(records.thread.worktreeHandoffContinuation).toBe(outcome);
      expect(records.thread.worktreeHandoffPreparation).toEqual(preparation);
      expect(records.messages).toHaveLength(outcome === "scheduled" ? 1 : 0);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["thread.workspace.move", "thread.project.adopt-folder"] as const)(
  "%s clears both historical decisions when the workspace changes",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* createThread;
      const projects = yield* ProjectStore.ProjectStoreV2;
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped();
      const target = ProjectId.make("project:destination");
      const at = "2026-03-24T00:00:00.000Z";
      yield* projects.apply({
        sequence: 1,
        eventId: EventId.make("event:project"),
        aggregateKind: "project",
        aggregateId: target,
        occurredAt: at,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: target,
          title: "Destination",
          workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: at,
          updatedAt: at,
        },
      });
      yield* orchestrator.dispatch({
        ...binding,
        worktreePath: workspaceRoot,
        worktreeHandoffPreparation: deferred,
      });
      const before = yield* orchestrator.getThreadRecords(threadId, []);
      expect(before.thread.worktreeHandoffPreparation).toEqual(deferred);
      expect(before.thread.worktreeHandoffContinuation).toBe("not-requested");
      const move = { threadId, projectId: target, commandId: CommandId.make("command:move") };
      yield* orchestrator.dispatch(
        type === "thread.workspace.move"
          ? {
              ...move,
              type,
              worktreePath: null,
              expectedWorktreePath: workspaceRoot,
              expectedProjectId: projectId,
            }
          : { ...move, type },
      );
      const after = yield* orchestrator.getThreadRecords(threadId, []);
      expect(after.thread.projectId).toBe(target);
      expect(after.thread.worktreePath).toBeNull();
      expect(after.thread.worktreeHandoffContinuation).toBeUndefined();
      expect(after.thread.worktreeHandoffPreparation).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(layer)),
);
