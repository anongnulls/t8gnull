import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  ContextHandoffId,
  ContextTransferId,
  GitCommandError,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  TaskFolderError,
  ThreadId,
  ProjectId,
  WORKSPACE_MISSING_ERROR_CODE,
  missingWorkspaceMessage,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId,
} from "../workspace/TaskFolders.testkit.ts";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import {
  layerThreadWorktreeRestore,
  WorktreeSetupHandoffError,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { layerNoTaskFolders, layerRealGit } from "./ProviderTurnStartService.testkit.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import { withInlineContext } from "./ContextHandoffDelivery.ts";
import * as EventSink from "./EventSink.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);

const managedWorktreesDir = "/tmp/provider-turn-start-worktrees";
// fs.realpath applies `..` and `.` before following symlinks.
const normalize = (target: string) => {
  const parts: Array<string> = [];
  for (const part of target.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }
  return `/${parts.join("/")}`;
};
const layerWorktreeLocation = (worktreesDir = managedWorktreesDir) =>
  Layer.mergeAll(
    Path.layer,
    NodeCrypto.layer,
    Layer.mock(ServerConfig.ServerConfig)({
      worktreesDir,
      stateDir: "/tmp/provider-turn-start-state",
    } as ServerConfig.ServerConfig["Service"]),
    ServerSettings.layerTest(),
  );

function startWithMissingWorktree(
  worktreePath: string,
  realPaths: Record<string, string> = {
    [managedWorktreesDir]: managedWorktreesDir,
    [`${managedWorktreesDir}/project`]: `${managedWorktreesDir}/project`,
  },
  createWorktreeFailure?: GitCommandError,
) {
  const threadId = ThreadId.make("thread_provider_turn_start_projection_failure");
  const runId = RunId.make("run_provider_turn_start_projection_failure");
  const attemptId = RunAttemptId.make("attempt_provider_turn_start_projection_failure");
  const rootNodeId = NodeId.make("node_provider_turn_start_projection_failure");
  const providerThreadId = ProviderThreadId.make(
    "provider_thread_provider_turn_start_projection_failure",
  );
  const providerSessionId = ProviderSessionId.make(
    "provider_session_provider_turn_start_projection_failure",
  );
  const messageId = MessageId.make("message_provider_turn_start_projection_failure");
  const checkpointScopeId = CheckpointScopeId.make(
    "checkpoint_scope_provider_turn_start_projection_failure",
  );
  const projection = {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project_provider_turn_start_projection_failure"),
      branch: "feature/restore",
      worktreePath,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    },
    runs: [
      {
        id: runId,
        status: "starting",
        rootNodeId,
        activeAttemptId: attemptId,
        providerThreadId,
        userMessageId: messageId,
        ordinal: 2,
      },
    ],
    nodes: [{ id: rootNodeId, checkpointScopeId }],
    attempts: [{ id: attemptId }],
    providerThreads: [{ id: providerThreadId, providerSessionId }],
    messages: [{ id: messageId, text: "Continue", attachments: [] }],
    providerTurns: [],
    checkpointScopes: [{ id: checkpointScopeId }],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
  let projectionReadCount = 0;
  const writeIfRunCurrent = vi.fn(() =>
    Effect.succeed({ committed: true, storedEvents: [] } as never),
  );
  const startRootRun = vi.fn(() => Effect.void);
  const pruneWorktrees = vi.fn(() => Effect.void);
  let worktreeExists = false;
  const createWorktree = vi.fn(() =>
    createWorktreeFailure === undefined
      ? Effect.sync(() => {
          worktreeExists = true;
          return {} as never;
        })
      : Effect.fail(createWorktreeFailure),
  );
  const listLocalBranchNames = vi.fn(() => Effect.succeed(["feature/restore"]));
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" }),
        }),
        Layer.mock(ThreadWorktreeRestore)({
          markSetupPending: () => Effect.void,
          pendingSetup: () => Effect.undefined,
          setupDone: () => Effect.void,
          runSetupOnce: (_worktreePath, setup) => setup,
        }),
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
        Layer.mock(EventSink.EventSinkV2)({ writeIfRunCurrent }),
        IdAllocator.layer,
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
        FileSystem.layerNoop({
          exists: () => Effect.succeed(worktreeExists),
          realPath: (target: string) => {
            const resolved = realPaths[normalize(target)];
            return resolved === undefined
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "realPath",
                    pathOrDescriptor: target,
                  }),
                )
              : Effect.succeed(resolved);
          },
        }),
        layerWorktreeLocation(),
        layerNoTaskFolders,
        Layer.mock(GitWorkflow.GitWorkflowService)({
          pruneWorktrees,
          createWorktree,
          listLocalBranchNames,
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({ workspaceRoot: "/tmp/provider-turn-start-project" } as never),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getWorktreeSetupOrigins: () => Effect.succeed([{ worktreePath, handoff: false }]),
          getForkSourceRunIds: () => Effect.succeed(projection.runs.map((run) => run.id)),
          getThreadRecords: () => {
            projectionReadCount += 1;
            return Effect.succeed(projection);
          },
          getTurnStartContext: () => {
            projectionReadCount += 1;
            return Effect.succeed({
              ...projection,
              routableSubagents: (projection.subagents ?? [])
                .filter(
                  (subagent) =>
                    subagent.origin === "provider_native" && subagent.status === "completed",
                )
                .map(({ childThreadId, providerThreadId }) => ({
                  childThreadId,
                  providerThreadId,
                })),
              hasConversation: projection.messages.some(
                (m) =>
                  m.role === "user" &&
                  (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
              ),
            });
          },
          getInheritedBackgroundTurnItems: () => {
            projectionReadCount += 1;
            return Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({
                threadId,
                cause: "simulated inherited-background projection failure",
              }),
            );
          },
          getThread: () => Effect.succeed(projection.thread),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({ startRootRun }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({}),
      ),
    ),
  );

  const start = Effect.gen(function* () {
    return yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2)
      .start({ threadId, runId, willRetry: true })
      .pipe(Effect.flip);
  }).pipe(Effect.provide(layer), Effect.runPromise);
  const startOnce = Effect.gen(function* () {
    return yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
  }).pipe(Effect.provide(layer), Effect.runPromiseExit);
  return {
    start,
    startOnce,
    pruneWorktrees,
    createWorktree,
    writeIfRunCurrent,
    startRootRun,
    projectionReads: () => projectionReadCount,
  };
}

it.each([
  {
    label: "<managed>/<repo>/<branch>",
    worktreePath: `${managedWorktreesDir}/project/feature-restore`,
    recreated: true,
  },
  {
    label: "the real path of a symlinked managed folder",
    worktreePath: "/real-worktrees/project/feature-restore",
    realPaths: { [managedWorktreesDir]: "/real-worktrees", "/real-worktrees": "/real-worktrees" },
    recreated: true,
  },
  {
    label: "a path outside the managed folder",
    worktreePath: "/tmp/provider-turn-start-project/.git/hooks",
    recreated: false,
  },
  {
    label: "a symlink inside the managed folder that leads out",
    worktreePath: `${managedWorktreesDir}/project/hooks`,
    realPaths: {
      [managedWorktreesDir]: managedWorktreesDir,
      [`${managedWorktreesDir}/project`]: "/tmp/provider-turn-start-project/.git",
    },
    recreated: false,
  },
  {
    label: "a folder nested below a worktree",
    worktreePath: `${managedWorktreesDir}/project/feature-restore/link/hooks`,
    recreated: false,
  },
  {
    label: "'..' out of the managed folder",
    worktreePath: `${managedWorktreesDir}/project/../../outside`,
    recreated: false,
  },
  { label: "a relative path", worktreePath: "project/feature-restore", recreated: false },
])("recreates a missing worktree only at the managed location: $label", async (input) => {
  const harness = startWithMissingWorktree(input.worktreePath, input.realPaths);
  await harness.start;
  expect(harness.createWorktree).toHaveBeenCalledTimes(input.recreated ? 1 : 0);
});

const registrationStat = (ino = 1n) =>
  Effect.succeed({
    dev: 1n,
    ino: Option.some(ino),
    birthtime: Option.none(),
    type: "Directory",
  });

const restoreLeaseExists = vi.fn(() => Effect.succeed(false));
const restoreLeaseCreateWorktree = vi.fn<
  GitWorkflow.GitWorkflowService["Service"]["createWorktree"]
>((input, options) =>
  Effect.gen(function* () {
    const checkout = input.path!;
    const admin = checkout + ".admin";
    restoreLeaseFiles.set(checkout + "/.git", "gitdir: " + admin + "\n");
    restoreLeaseFiles.set(admin + "/HEAD", "ref: refs/heads/feature/restore\n");
    restoreLeaseFiles.set(admin + "/index", "");
    yield* options?.progress?.onWorktreeClaimed?.(checkout) ?? Effect.void;
    return {} as never;
  }),
);
const restoreLeaseFiles = new Map<string, string>();
// Each build is a server start over the same disk.
const layerRestoreLeaseTest = () =>
  layerThreadWorktreeRestore.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoTaskFolders,
        Layer.succeed(FileSystem.FileSystem, {
          stat: () => registrationStat(),
          exists: (target: string) =>
            restoreLeaseFiles.has(target) ? Effect.succeed(true) : restoreLeaseExists(),
          realPath: (target: string) => Effect.succeed(normalize(target)),
          makeDirectory: () => Effect.void,
          writeFileString: (target: string, value: string) =>
            Effect.sync(() => restoreLeaseFiles.set(target, value)),
          readFileString: (target: string) => Effect.succeed(restoreLeaseFiles.get(target)!),
          rename: (from: string, to: string) =>
            Effect.sync(() => {
              restoreLeaseFiles.set(to, restoreLeaseFiles.get(from)!);
              restoreLeaseFiles.delete(from);
            }),
          remove: (target: string) =>
            restoreLeaseFiles.delete(target)
              ? Effect.void
              : Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "remove",
                    pathOrDescriptor: target,
                  }),
                ),
        } as never),
        layerWorktreeLocation(),
        Layer.mock(GitWorkflow.GitWorkflowService)({
          pruneWorktrees: () => Effect.void,
          createWorktree: restoreLeaseCreateWorktree,
          listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({ workspaceRoot: "/tmp/provider-turn-start-project" } as never),
        }),
      ),
    ),
  );

effectIt.effect("restores a missing worktree before a send only under the workspace lease", () =>
  Effect.gen(function* () {
    const worktreePath = `${managedWorktreesDir}/project/feature-restore`;
    const projectId = ProjectId.make("project_send_restore_lease");
    const { restore } = yield* ThreadWorktreeRestore;
    yield* withWorkspaceLease(
      worktreePath,
      Effect.gen(function* () {
        const restoring = yield* restore({
          id: ThreadId.make("thread_send_restore_lease"),
          projectId,
          worktreePath,
          branch: "feature/restore",
        }).pipe(Effect.forkChild({ startImmediately: true }));
        expect(restoreLeaseExists).not.toHaveBeenCalled();
        return restoring;
      }),
    ).pipe(Effect.flatMap(Fiber.join));
    expect(restoreLeaseCreateWorktree).toHaveBeenCalledTimes(1);
    // Turn start finds the checkout present and runs setup from this hand-over, after a restart
    // too, until setup succeeds.
    const { pendingSetup, setupDone } = yield* ThreadWorktreeRestore.pipe(
      Effect.provide(layerRestoreLeaseTest()),
    );
    expect(yield* pendingSetup({ projectId, worktreePath })).toMatchObject({ worktreePath });
    expect(yield* pendingSetup({ projectId, worktreePath })).toMatchObject({ worktreePath });
    yield* setupDone(worktreePath);
    expect(yield* pendingSetup({ projectId, worktreePath })).toBeUndefined();
  }).pipe(Effect.provide(layerRestoreLeaseTest())),
);

effectIt.effect.each([
  "unbound setup",
  "verified recovery",
  "wrong branch",
  "changed branch",
  "changed task branch",
  "removed task member",
  "replacement during handoff",
  "missing claim identity",
  "missing claim and server",
  "pruned at restore",
  "legacy Git marker",
  "legacy Git marker unavailable",
  "legacy task marker",
  "legacy task marker unavailable",
  "legacy task markers on two members",
  "legacy task registration",
  "legacy single task registration",
  "both markers fail",
  "replacement after both fail",
  "renamed after both fail",
  "renamed after server failure",
  "setup handoff",
  "failed identity",
  "failed resume handoff",
  "retry partial",
  "retry task partial",
  "interrupted retry",
  "interrupted task retry",
  "active setup",
  "failed rename",
  "no server marker",
  "replacement after write failure",
] as const)("persists verified recovery across restart: %s", (scenario) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "thread-restore-" });
    const worktreesDir = path.join(base, "worktrees");
    const worktreePath = path.join(worktreesDir, "repo", "feature");
    const projectId = ProjectId.make("project_restore");
    const thread = {
      id: ThreadId.make("thread_restore"),
      projectId,
      worktreePath,
      branch: "feature",
    };
    const bothFail =
      scenario === "both markers fail" ||
      scenario === "replacement after both fail" ||
      scenario === "renamed after both fail";
    const task =
      scenario.startsWith("legacy task") ||
      scenario.startsWith("legacy single task") ||
      scenario === "pruned at restore" ||
      scenario === "changed task branch" ||
      scenario === "removed task member" ||
      scenario === "verified recovery" ||
      scenario === "retry task partial" ||
      scenario === "interrupted task retry";
    const child = task ? path.join(worktreePath, "child") : worktreePath;
    const admin = path.join(base, ".git", "worktrees", "feature");
    const repo = (name: string) => ({
      name,
      worktreePath: path.join(worktreePath, name),
      repositoryPath: path.join(base, name),
    });
    let repositories = [repo("child")];
    if (scenario === "pruned at restore") repositories.push(repo("ignored"));
    let failLookup = false;
    let failIdentity = false;
    let failServer = false;
    let failRetry = false;
    let failRetirement = false;
    const failure = (method: string) =>
      Effect.fail(
        PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method }),
      );
    const restoreLayer = layerThreadWorktreeRestore.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (target, contents, options) =>
              bothFail && target === path.join(admin, "t3-submodules-pending")
                ? failure("writeFileString")
                : fs.writeFileString(target, contents, options),
            makeDirectory: (target, options) =>
              failServer && target === path.join(base, "pending-worktree-setup")
                ? failure("makeDirectory")
                : fs.makeDirectory(target, options),
            remove: (target, options) =>
              failRetirement && path.basename(target).startsWith("registration-")
                ? failure("remove")
                : fs.remove(target, options),
            rename: (from, to) =>
              (failRetry || scenario === "failed rename") &&
              from.startsWith(path.join(base, "pending-worktree-setup"))
                ? failure("rename")
                : fs.rename(from, to),
            stat: (target) =>
              failIdentity && target === worktreePath
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "stat",
                    }),
                  )
                : fs.stat(target),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ServerConfig.ServerConfig)({
            stateDir: base,
            worktreesDir,
          } as ServerConfig.ServerConfig["Service"]),
          Layer.mock(TaskFolders.TaskFolders)({
            find: () =>
              failLookup
                ? Effect.fail(
                    new TaskFolderError({ operation: "read", detail: "temporarily unavailable" }),
                  )
                : Effect.succeed(
                    task
                      ? {
                          root: worktreePath,
                          projectId,
                          anchor: base,
                          projectPath: worktreePath,
                          projectRoot: base,
                          projectIsWorktree: false,
                          repositories,
                        }
                      : null,
                  ),
            restore: () =>
              Effect.sync(() => {
                if (scenario === "pruned at restore") repositories = [repo("child")];
              }),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedSome({ workspaceRoot: base } as never),
          }),
          Layer.mock(GitWorkflow.GitWorkflowService)({
            pruneWorktrees: () => Effect.void,
            listLocalBranchNames: () => Effect.succeed(["feature"]),
            createWorktree: (_input, options) =>
              Effect.gen(function* () {
                if (options?.resumeRegistration) {
                  if (scenario !== "wrong branch")
                    yield* options.progress?.onRegistrationVerified?.(child) ?? Effect.void;
                  if (scenario === "failed resume handoff") {
                    yield* fs.writeFileString(path.join(admin, "index"), "").pipe(Effect.orDie);
                    return {} as never;
                  }
                  return yield* new GitCommandError({
                    operation: "resume",
                    command: "checkout",
                    cwd: child,
                    detail: "incomplete",
                  });
                }
                yield* fs.makeDirectory(worktreePath, { recursive: true }).pipe(Effect.orDie);
                yield* fs.makeDirectory(admin, { recursive: true }).pipe(Effect.orDie);
                yield* fs
                  .writeFileString(path.join(worktreePath, ".git"), "gitdir: " + admin + "\n")
                  .pipe(Effect.orDie);
                yield* fs
                  .writeFileString(path.join(admin, "HEAD"), "ref: refs/heads/feature\n")
                  .pipe(Effect.orDie);
                yield* fs.writeFileString(path.join(admin, "index"), "").pipe(Effect.orDie);
                failIdentity =
                  scenario === "missing claim identity" || scenario === "missing claim and server";
                yield* options?.progress?.onWorktreeClaimed?.(worktreePath) ?? Effect.void;
                if (scenario === "replacement during handoff" || failIdentity) {
                  yield* fs.rename(worktreePath, worktreePath + ".old").pipe(Effect.orDie);
                  yield* fs.makeDirectory(worktreePath).pipe(Effect.orDie);
                  yield* fs
                    .writeFileString(path.join(worktreePath, ".git"), "gitdir: " + admin + "\n")
                    .pipe(Effect.orDie);
                }
                failServer =
                  scenario === "missing claim and server" ||
                  bothFail ||
                  scenario === "renamed after server failure" ||
                  scenario === "no server marker" ||
                  scenario === "replacement after write failure";
                failLookup = scenario === "setup handoff";
                failIdentity = scenario === "failed identity";
                return {} as never;
              }),
          }),
        ),
      ),
    );
    const rebuild = () => ThreadWorktreeRestore.pipe(Effect.provide(restoreLayer));
    const first = yield* rebuild();
    if (
      scenario === "replacement during handoff" ||
      scenario === "missing claim identity" ||
      scenario === "missing claim and server"
    ) {
      const result = yield* first.restore(thread).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      if (failServer) {
        expect((yield* first.pendingSetup(thread).pipe(Effect.flip)).marker).toBeUndefined();
        failServer = false;
        expect((yield* first.pendingSetup(thread).pipe(Effect.flip)).marker).toBeDefined();
      }
      const restarted = yield* rebuild();
      const manual = yield* restarted.pendingSetup(thread).pipe(Effect.flip);
      expect(manual.message).toContain("manually");
      yield* fs.remove(manual.marker!);
      yield* restarted.restore(thread);
      expect(yield* restarted.pendingSetup(thread)).toBeUndefined();
      return;
    }
    if (bothFail || scenario === "renamed after server failure") {
      const error = yield* first.restore(thread).pipe(Effect.flip);
      expect(error._tag).toBe("WorktreeSetupHandoffError");
      expect(yield* fs.exists(path.join(admin, "t3-submodules-pending"))).toBe(!bothFail);
      expect(yield* fs.exists(path.join(base, "pending-worktree-setup"))).toBe(false);
      if (bothFail) {
        expect((yield* first.pendingSetup(thread).pipe(Effect.flip)).marker).toBeUndefined();
      }
      failServer = false;
      if (scenario === "replacement after both fail") {
        yield* fs.rename(worktreePath, worktreePath + ".old");
        yield* fs.makeDirectory(worktreePath);
        yield* fs.writeFileString(path.join(worktreePath, ".git"), "gitdir: " + admin + "\n");
        yield* first.restore(thread);
        expect(yield* first.pendingSetup(thread)).toBeUndefined();
        return;
      }
      if (scenario === "renamed after both fail" || scenario === "renamed after server failure") {
        yield* fs.writeFileString(path.join(admin, "HEAD"), "ref: refs/heads/renamed\n");
        const service = bothFail ? first : yield* rebuild();
        const manual = yield* service
          .restore(thread)
          .pipe(Effect.andThen(service.pendingSetup(thread)), Effect.flip);
        if (manual._tag !== "WorktreeSetupHandoffError") throw manual;
        expect(manual.message).toContain("manually");
        yield* fs.remove(manual.marker!);
        for (const restored of [service, yield* rebuild()]) {
          yield* restored.restore(thread);
          expect(yield* restored.pendingSetup(thread)).toBeUndefined();
        }
        return;
      }
      yield* first.restore(thread);
      expect(yield* first.pendingSetup(thread)).toMatchObject({ worktreePath });
      const restarted = yield* rebuild();
      expect(yield* restarted.pendingSetup(thread)).toMatchObject({ worktreePath });
      yield* restarted.setupDone(worktreePath);
      yield* first.restore(thread);
      expect(yield* first.pendingSetup(thread)).toBeUndefined();
      return;
    }
    if (
      scenario === "setup handoff" ||
      scenario === "failed identity" ||
      scenario === "failed rename" ||
      scenario === "no server marker" ||
      scenario === "replacement after write failure"
    ) {
      const outcome = yield* first.restore(thread).pipe(Effect.result);
      failLookup = false;
      failIdentity = false;
      failServer = false;
      const restarted = yield* rebuild();
      if (scenario === "failed identity" || scenario === "failed rename") {
        expect(outcome._tag).toBe("Failure");
        const pending = path.join(admin, "t3-submodules-pending");
        // A crash between the two marker writes can leave both on disk.
        if (scenario === "failed rename") yield* fs.writeFileString(pending, "");
        const error = yield* restarted.pendingSetup(thread).pipe(Effect.flip);
        expect(error.message).toContain("manually");
        expect(yield* fs.exists(pending)).toBe(false);
        yield* fs.remove(error.marker!);
        let setupCount = 0;
        for (const service of [first, restarted, yield* rebuild()]) {
          yield* service.restore(thread);
          expect(yield* service.pendingSetup(thread)).toBeUndefined();
          yield* service.runSetupOnce(
            worktreePath,
            Effect.sync(() => setupCount++),
          );
        }
        expect(setupCount).toBe(0);
        return;
      }
      if (scenario === "no server marker" || scenario === "replacement after write failure") {
        expect(outcome._tag).toBe("Failure");
        const pending = path.join(admin, "t3-submodules-pending");
        expect(yield* fs.exists(pending)).toBe(true);
        if (scenario === "replacement after write failure") {
          yield* fs.rename(worktreePath, worktreePath + ".old");
          yield* fs.makeDirectory(worktreePath);
          yield* fs.writeFileString(path.join(worktreePath, ".git"), "gitdir: " + admin + "\n");
          const manual = yield* restarted.restore(thread).pipe(Effect.flip);
          expect(manual.message).toContain("manually");
          expect((yield* restarted.pendingSetup(thread).pipe(Effect.flip)).marker).toBeDefined();
          return;
        }
        yield* restarted.restore(thread);
        expect(yield* restarted.pendingSetup(thread)).toMatchObject({ worktreePath });
        yield* restarted.setupDone(worktreePath);
        const again = yield* rebuild();
        yield* again.restore(thread);
        expect(yield* again.pendingSetup(thread)).toBeUndefined();
        return;
      }
      expect(yield* restarted.pendingSetup(thread)).toMatchObject({ worktreePath });
      failLookup = true;
      expect((yield* restarted.pendingSetup(thread).pipe(Effect.flip)).message).toContain("retry");
      failLookup = false;
      expect(yield* restarted.pendingSetup(thread)).toMatchObject({ worktreePath });
      return;
    }
    yield* fs.makeDirectory(child, { recursive: true });
    if (scenario === "unbound setup") {
      const digest = yield* Digest.Digest;
      const legacyKey = Hex.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(worktreePath)),
      );
      const folder = path.join(base, "pending-worktree-setup");
      const marker = path.join(folder, legacyKey);
      yield* fs.makeDirectory(folder);
      yield* fs.writeFileString(marker, "");
      const error = yield* first.pendingSetup(thread).pipe(Effect.flip);
      expect(error.message).toContain(marker);
      expect(error.message).toContain("manually");
      expect(yield* fs.exists(marker)).toBe(true);
      yield* fs.remove(marker);
      expect(yield* first.pendingSetup(thread)).toBeUndefined();
      return;
    }
    yield* fs.makeDirectory(admin, { recursive: true });
    yield* fs.writeFileString(path.join(child, ".git"), `gitdir: ${admin}\n`);
    const branch = (value: string) =>
      fs.writeFileString(path.join(admin, "HEAD"), `ref: refs/heads/${value}\n`);
    yield* branch(scenario === "wrong branch" ? "other" : "feature");
    if (
      scenario === "legacy Git marker" ||
      scenario === "legacy Git marker unavailable" ||
      scenario.startsWith("legacy task marker")
    ) {
      const pending = path.join(admin, "t3-submodules-pending");
      yield* fs.writeFileString(path.join(admin, "index"), "");
      yield* fs.writeFileString(pending, "");
      const second = path.join(admin + "-second", "t3-submodules-pending");
      if (scenario === "legacy task markers on two members") {
        const member = repo("second");
        repositories.push(member);
        yield* fs.makeDirectory(member.worktreePath);
        yield* fs.makeDirectory(admin + "-second");
        yield* fs.writeFileString(
          path.join(member.worktreePath, ".git"),
          "gitdir: " + admin + "-second\n",
        );
        yield* fs.writeFileString(
          path.join(admin + "-second", "HEAD"),
          "ref: refs/heads/feature\n",
        );
        yield* fs.writeFileString(path.join(admin + "-second", "index"), "");
        yield* fs.writeFileString(second, "legacy");
      }
      if (
        scenario === "legacy Git marker unavailable" ||
        scenario === "legacy task marker unavailable"
      ) {
        failServer = true;
        const error = yield* first.restore(thread).pipe(Effect.flip);
        expect(error.message).toContain("retry");
        expect(yield* fs.exists(pending)).toBe(true);
        failServer = false;
      }
      const restarted = yield* rebuild();
      const outcome = yield* restarted.restore(thread).pipe(Effect.flip);
      expect(outcome.message).toContain("manually");
      expect(yield* fs.exists(pending)).toBe(false);
      expect(yield* fs.exists(second)).toBe(false);
      yield* restarted.runSetupOnce(worktreePath, Effect.die("unexpected setup")).pipe(Effect.flip);
      const manual = yield* (yield* rebuild()).pendingSetup(thread).pipe(Effect.flip);
      expect(manual.marker).toBeDefined();
      yield* fs.remove(manual.marker!);
      yield* restarted.restore(thread);
      expect(yield* restarted.pendingSetup(thread)).toBeUndefined();
      return;
    }
    if (
      scenario === "legacy task registration" ||
      scenario === "legacy single task registration" ||
      scenario === "changed task branch" ||
      scenario === "removed task member" ||
      scenario === "interrupted task retry"
    ) {
      // Model records persisted by older task repair before the upgrade.
      const digest = yield* Digest.Digest;
      const hash = (value: string) =>
        digest.digest(Digest.sha256, new TextEncoder().encode(value)).pipe(Effect.map(Hex.encode));
      const identity = Effect.fnUntraced(function* (target: string) {
        const stat = yield* fs.stat(target);
        return [
          target,
          stat.dev.toString(),
          Option.getOrNull(stat.ino)?.toString(),
          Option.getOrNull(stat.birthtime)?.getTime(),
        ].join("\0");
      });
      const primary = yield* hash(yield* identity(worktreePath));
      const member = yield* hash(
        [
          yield* identity(child),
          yield* identity(path.join(child, ".git")),
          yield* identity(admin),
          yield* fs.readFileString(path.join(admin, "HEAD")),
        ].join("\0"),
      );
      const folder = path.join(base, "pending-worktree-setup");
      yield* fs.makeDirectory(folder);
      yield* fs.writeFileString(
        path.join(folder, "registration-" + primary),
        scenario === "legacy single task registration" ? primary : [primary, member].join("\n"),
      );
    }
    if (scenario === "retry task partial") {
      for (const service of [first, yield* rebuild()]) {
        const error = yield* service.restore(thread).pipe(Effect.flip);
        expect(error._tag).toBe("WorktreeRecreateError");
        expect(yield* fs.exists(path.join(base, "pending-worktree-setup"))).toBe(false);
      }
      yield* fs.writeFileString(path.join(admin, "index"), "");
      const resumed = yield* rebuild();
      expect(yield* resumed.pendingSetup(thread)).toBeUndefined();
      yield* resumed.runSetupOnce(worktreePath, Effect.die("unexpected setup"));
      return;
    }
    if (scenario === "pruned at restore") {
      yield* fs.makeDirectory(path.join(repo("ignored").worktreePath, ".git"), { recursive: true });
    }
    if (
      scenario === "retry partial" ||
      scenario === "interrupted retry" ||
      scenario === "interrupted task retry" ||
      scenario === "active setup"
    ) {
      const firstError = yield* first.restore(thread).pipe(Effect.flip);
      expect(firstError._tag).toBe("WorktreeRecreateError");
      const folder = path.join(base, "pending-worktree-setup");
      const files = yield* fs.readDirectory(folder);
      expect(files).toHaveLength(1);
      const automatic = path.join(folder, files[0]!);
      const digest = yield* Digest.Digest;
      const barrier = path.join(
        folder,
        Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(worktreePath))),
      );
      const index = path.join(admin, "index");
      let setups = 0;
      if (scenario === "retry partial") {
        failRetry = true;
        const secondError = yield* first.restore(thread).pipe(Effect.flip);
        failRetry = false;
        expect(secondError._tag).toBe("WorktreeRecreateError");
        expect(yield* fs.readDirectory(folder)).toEqual(files);
        yield* fs.writeFileString(index, "");
        for (const service of [yield* rebuild(), yield* rebuild()]) {
          yield* service.runSetupOnce(
            worktreePath,
            Effect.gen(function* () {
              setups++;
              yield* service.setupDone(worktreePath);
            }),
          );
        }
        expect(setups).toBe(1);
        return;
      }
      yield* fs.writeFileString(index, "");
      if (scenario === "active setup") {
        yield* first.runSetupOnce(
          worktreePath,
          Effect.gen(function* () {
            yield* fs.writeFileString(barrier, "");
            const error = yield* first.markSetupPending(worktreePath, null).pipe(Effect.flip);
            expect(error.marker).toBeUndefined();
            expect(error.message).not.toContain("manually");
            expect(yield* fs.exists(automatic)).toBe(true);
            yield* first.setupDone(worktreePath);
          }),
        );
        return;
      }
      // A prior interrupted handoff already handed the operator a manual marker.
      yield* fs.writeFileString(barrier, task ? "" : yield* fs.readFileString(automatic));
      const restarted = yield* rebuild();
      failRetirement = true;
      const retry = yield* restarted.pendingSetup(thread).pipe(Effect.flip);
      expect(retry.marker).toBeUndefined();
      expect(retry.message).not.toContain("manually");
      failRetirement = false;
      const error = yield* restarted.pendingSetup(thread).pipe(Effect.flip);
      expect(error.marker).toBe(barrier);
      expect(yield* fs.exists(automatic)).toBe(false);
      yield* fs.remove(error.marker!);
      const after = yield* rebuild();
      yield* after.restore(thread);
      expect(yield* after.pendingSetup(thread)).toBeUndefined();
      yield* after.runSetupOnce(
        worktreePath,
        Effect.sync(() => setups++),
      );
      expect(setups).toBe(0);
      return;
    }
    if (scenario === "failed resume handoff") {
      failServer = true;
      yield* first.restore(thread).pipe(Effect.flip);
      expect(yield* fs.exists(path.join(admin, "index"))).toBe(false);
      failServer = false;
      const restarted = yield* rebuild();
      yield* restarted.restore(thread);
      expect(yield* restarted.pendingSetup(thread)).toMatchObject({ worktreePath });
      return;
    }
    yield* first.restore(thread).pipe(Effect.flip);
    yield* fs.writeFileString(path.join(admin, "index"), "");
    if (scenario === "changed branch" || scenario === "changed task branch") yield* branch("other");
    if (scenario === "removed task member") repositories.pop();
    const next = yield* rebuild();
    if (
      scenario === "changed branch" ||
      scenario === "changed task branch" ||
      scenario === "legacy task registration" ||
      scenario === "legacy single task registration" ||
      scenario === "removed task member"
    ) {
      const manual = yield* next.pendingSetup(thread).pipe(Effect.flip);
      expect(manual.message).toContain("manually");
      // Undoing a rename cannot reauthorize setup after manual handoff.
      yield* branch("feature");
      yield* next.runSetupOnce(worktreePath, Effect.die("unexpected setup")).pipe(Effect.flip);
      yield* fs.remove(manual.marker!);
      expect(yield* (yield* rebuild()).pendingSetup(thread)).toBeUndefined();
      return;
    }
    if (!task) {
      expect(yield* next.pendingSetup(thread)).toBeUndefined();
      return;
    }
    expect(yield* next.pendingSetup(thread)).toBeUndefined();
    repositories.push(repo("added"));
    yield* fs.makeDirectory(repo("added").worktreePath);
    expect(yield* next.pendingSetup(thread)).toBeUndefined();
    yield* fs.rename(child, child + ".saved");
    yield* fs.makeDirectory(child);
    expect(yield* next.pendingSetup(thread)).toBeUndefined();
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect(
  "blocks an unfinished registration and hands pending submodules to the operator",
  () =>
    Effect.gen(function* () {
      const worktreePath = `${managedWorktreesDir}/project/feature-restore`;
      const thread = {
        id: ThreadId.make("thread_interrupted_restore"),
        projectId: ProjectId.make("project_interrupted_restore"),
        worktreePath,
        branch: "feature/restore",
      };
      const admin = "/tmp/provider-turn-start-project/.git/worktrees/feature-restore";
      const files = new Set([worktreePath, worktreePath + "/.git"]);
      const contents = new Map<string, string>();
      let registration = 1n;
      const rebuild = () =>
        ThreadWorktreeRestore.pipe(
          Effect.provide(
            layerThreadWorktreeRestore.pipe(
              Layer.provide(
                Layer.mergeAll(
                  layerNoTaskFolders,
                  layerWorktreeLocation(),
                  Layer.succeed(FileSystem.FileSystem, {
                    stat: () => registrationStat(registration),
                    exists: (target: string) => Effect.succeed(files.has(target)),
                    realPath: (target: string) => Effect.succeed(normalize(target)),
                    readDirectory: () => Effect.succeed([".git", "user.txt"]),
                    readFileString: (target: string) =>
                      Effect.succeed(contents.get(target) ?? `gitdir: ${admin}\n`),
                    makeDirectory: () => Effect.void,
                    writeFileString: (target: string, value: string) =>
                      Effect.sync(() => {
                        contents.set(target, value);
                        files.add(target);
                      }),
                    remove: (target: string) => Effect.sync(() => files.delete(target)),
                    rename: (from: string, to: string) =>
                      Effect.sync(() => {
                        expect(files.delete(from)).toBe(true);
                        if (contents.has(from)) contents.set(to, contents.get(from)!);
                        files.add(to);
                      }),
                  } as never),
                  Layer.mock(GitWorkflow.GitWorkflowService)({
                    createWorktree: (_input, options) =>
                      Effect.gen(function* () {
                        yield* (
                          options?.progress?.onRegistrationVerified?.(worktreePath) ?? Effect.void
                        );
                        return yield* new GitCommandError({
                          operation: "resume",
                          command: "checkout",
                          cwd: worktreePath,
                          detail: "partial checkout",
                        });
                      }),
                  }),
                  Layer.mock(ProjectService.ProjectService)({
                    getById: () =>
                      Effect.succeedSome({
                        workspaceRoot: "/tmp/provider-turn-start-project",
                      } as never),
                  }),
                ),
              ),
            ),
          ),
        );
      const first = yield* rebuild();
      expect((yield* first.restore(thread).pipe(Effect.flip)).message).toContain("incomplete");
      // Manual recovery after an interrupted checkout must still hand off setup.
      files.add(admin + "/index");
      // Reusing the same Git paths for another checkout must not transfer its setup.
      registration = 2n;
      const replacement = yield* rebuild();
      yield* replacement.restore(thread);
      expect(yield* replacement.pendingSetup(thread)).toBeUndefined();
      registration = 1n;
      const resumed = yield* rebuild();
      yield* resumed.restore(thread);
      expect(yield* resumed.pendingSetup(thread)).toMatchObject({ worktreePath });
      // Completion of the old setup cannot clear a new registration's marker.
      yield* resumed.runSetupOnce(
        worktreePath,
        Effect.gen(function* () {
          registration = 2n;
          files.delete(admin + "/index");
          yield* resumed.restore(thread).pipe(Effect.flip);
          files.add(admin + "/index");
          yield* resumed.setupDone(worktreePath);
        }),
      );
      expect(yield* resumed.pendingSetup(thread)).toMatchObject({ worktreePath });
      yield* resumed.setupDone(worktreePath);
      registration = 1n;
      expect(yield* resumed.pendingSetup(thread)).toBeUndefined();
      // An old, unbound submodule reminder cannot authorize another setup.
      files.add(admin + "/t3-submodules-pending");
      const legacy = yield* resumed.restore(thread).pipe(Effect.flip);
      expect(legacy.message).toContain("manually");
      expect(files.has(admin + "/t3-submodules-manual")).toBe(true);
      const blocker = yield* resumed.pendingSetup(thread).pipe(Effect.flip);
      files.delete(blocker.marker!);
      yield* resumed.restore(thread);
      expect(yield* resumed.pendingSetup(thread)).toBeUndefined();
    }),
);

effectIt.effect("requires manual review after a failed recreate without a claim", () => {
  const worktreePath = `${managedWorktreesDir}/project/feature-restore`;
  let checkedOut = false;
  const pendingSetupMarkers = new Map<string, string>();
  const createWorktree = vi.fn(() => {
    checkedOut = true;
    return Effect.fail(
      new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git worktree add",
        cwd: "/tmp/provider-turn-start-project",
        detail: "git worktree add failed: the post-checkout hook failed",
      }),
    );
  });
  return Effect.gen(function* () {
    const { restore, pendingSetup } = yield* ThreadWorktreeRestore;
    const projectId = ProjectId.make("project_failed_hook_restore");
    const retry = {
      id: ThreadId.make("thread_failed_hook_restore"),
      projectId,
      worktreePath,
      branch: "feature/restore",
    };
    const failed = yield* restore(retry).pipe(Effect.flip);
    expect(failed._tag).toBe("WorktreeRecreateError");
    // A failed checkout never supplied a claim. Only the operator can verify it.
    const manual = yield* pendingSetup({ projectId, worktreePath }).pipe(Effect.flip);
    expect(manual.marker).toBeDefined();
    pendingSetupMarkers.delete(manual.marker!);
    expect(createWorktree).toHaveBeenCalledTimes(1);
    yield* restore(retry);
    expect(yield* pendingSetup({ projectId, worktreePath })).toBeUndefined();
  }).pipe(
    Effect.provide(
      layerThreadWorktreeRestore.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerNoTaskFolders,
            Layer.succeed(FileSystem.FileSystem, {
              stat: () => registrationStat(),
              exists: (target: string) =>
                Effect.sync(() =>
                  target.startsWith(worktreePath) ? checkedOut : pendingSetupMarkers.has(target),
                ),
              realPath: (target: string) => Effect.succeed(normalize(target)),
              readFileString: (target: string) =>
                pendingSetupMarkers.has(target)
                  ? Effect.succeed(pendingSetupMarkers.get(target)!)
                  : Effect.fail(
                      PlatformError.systemError({
                        _tag: "NotFound",
                        module: "FileSystem",
                        method: "readFileString",
                        pathOrDescriptor: target,
                      }),
                    ),
              makeDirectory: () => Effect.void,
              writeFileString: (target: string, value: string) =>
                Effect.sync(() => pendingSetupMarkers.set(target, value)),
              rename: (from: string, to: string) =>
                Effect.sync(() => {
                  pendingSetupMarkers.set(to, pendingSetupMarkers.get(from)!);
                  pendingSetupMarkers.delete(from);
                }),
              remove: (target: string) => Effect.sync(() => pendingSetupMarkers.delete(target)),
            } as never),
            layerWorktreeLocation(),
            Layer.mock(GitWorkflow.GitWorkflowService)({
              pruneWorktrees: () => Effect.void,
              createWorktree,
              listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  workspaceRoot: "/tmp/provider-turn-start-project",
                } as never),
            }),
          ),
        ),
      ),
    ),
  );
});

it.each([
  { label: "directly in the scratch root", folder: "/tmp/t3-home/scratch/notes", recreated: true },
  {
    label: "in another project",
    folder: "/tmp/elsewhere/notes",
    workspaceRoot: "/tmp/elsewhere",
    recreated: false,
  },
])("recreates a pruned No project folder only $label", async (input) => {
  const makeDirectory = vi.fn(() => Effect.void);
  await Effect.gen(function* () {
    const { restore } = yield* ThreadWorktreeRestore;
    yield* restore({
      id: ThreadId.make("thread_scratch_restore"),
      projectId: ProjectId.make("project_scratch_restore"),
      worktreePath: input.folder,
      branch: null,
    });
  }).pipe(
    Effect.provide(
      layerThreadWorktreeRestore.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerNoTaskFolders,
            Layer.succeed(FileSystem.FileSystem, {
              exists: () => Effect.succeed(false),
              realPath: (target: string) => Effect.succeed(target),
              makeDirectory,
            } as never),
            Path.layer,
            NodeCrypto.layer,
            Layer.mock(ServerConfig.ServerConfig)({
              baseDir: "/tmp/t3-home",
              worktreesDir: managedWorktreesDir,
            } as ServerConfig.ServerConfig["Service"]),
            ServerSettings.layerTest(),
            Layer.mock(GitWorkflow.GitWorkflowService)({}),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  workspaceRoot: input.workspaceRoot ?? "/tmp/t3-home/scratch",
                } as never),
            }),
          ),
        ),
      ),
    ),
    Effect.runPromise,
  );
  expect(makeDirectory).toHaveBeenCalledTimes(input.recreated ? 1 : 0);
});

function makeLocalCommandHarness(input: {
  readonly text: string;
  readonly manualContinuation?: boolean;
  readonly nativeResumeUnsupported?: boolean;
  readonly steeringRestart?: boolean;
  readonly nativeGoals?: boolean;
  readonly canForkWhileSourceRunning?: boolean;
  readonly exposesNativeTurnId?: boolean;
  readonly goalDriver?: "opencode" | "antigravity";
  readonly worktreePath?: string;
  readonly worktreesDir?: string;
  readonly workspaceRoot?: string;
  readonly gitWorkflow?: GitWorkflow.GitWorkflowService["Service"];
  readonly fileSystem?: FileSystem.FileSystem;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly recreatedBeforeDispatch?: boolean;
  readonly submodulesDeferred?: boolean;
  readonly setupOrigins?: ProjectionStore.ProjectionStoreV2Shape["getWorktreeSetupOrigins"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly previousNativeSession?: boolean;
  readonly previousMessages?: ReadonlyArray<string>;
  readonly createdBy?: "agent" | "system";
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly logoutFailure?: string;
  readonly openFailure?: unknown;
  readonly ensureThreadFailure?: unknown;
  readonly historyReadFailureAfterFallback?: unknown;
  readonly resumeFailure?: ProviderAdapter.ProviderAdapterV2Error;
  readonly interruptOpen?: boolean;
  readonly interruptRunBeforeOpenFailure?: boolean;
  readonly writeFailure?: unknown;
  readonly failReadsAfterRunning?: boolean;
  readonly missingProviderSession?: boolean;
  readonly recoveryReadFailure?: string;
  readonly previousTurn?: {
    readonly runStatus: "failed" | "completed" | "interrupted";
    readonly turnStatus: "running" | "completed" | "interrupted";
    readonly differentThread?: boolean;
    readonly liveSession?: boolean;
    readonly interruptFailure?: boolean;
    readonly interruptCurrentRun?: boolean;
    /** Puts the running turn on an attempt a steering restart superseded. */
    readonly supersededTurn?: boolean;
  };
  /**
   * A side chat whose context targets this run, an earlier run that failed or was cancelled before
   * the provider, or an earlier run that delivered it. `nativeForkFrom` plans a native fork of the
   * parent. `switchedProvider` puts the earlier run and its context on another provider thread.
   */
  readonly sideChat?: {
    readonly contextRun: "current" | "failed" | "cancelled" | "delivered";
    readonly unsentResume?: boolean;
    readonly repeatedResume?: boolean;
    readonly acceptedResume?: boolean;
    readonly restartedResume?: boolean;
    readonly nativeForkFrom?: "idle" | "busy";
    readonly sourceBoundary?: "native" | "synthetic";
    readonly sourceRolledBack?: boolean;
    readonly switchedProvider?: boolean;
    readonly threadRuntimeMode?: OrchestrationV2ThreadProjection["thread"]["runtimeMode"];
  };
}) {
  const settledRuns: Array<string> = [];
  const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
  const threadId = ThreadId.make("thread-native-account-command");
  const runId = RunId.make("run-native-account-command");
  const rootNodeId = NodeId.make("root-native-account-command");
  const attemptId = RunAttemptId.make("attempt-native-account-command");
  const providerThreadId = ProviderThreadId.make("new-provider-thread");
  const providerSessionId = ProviderSessionId.make("new-provider-session");
  const oldProviderThreadId = ProviderThreadId.make("existing-native-provider-thread");
  const oldInstanceId = ProviderInstanceId.make("antigravity-personal");
  const newInstanceId = ProviderInstanceId.make("codex-personal");
  const checkpointScopeId = CheckpointScopeId.make("scope-native-account-command");
  const messageId = MessageId.make("message-native-account-command");
  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    ...(input.manualContinuation ? { manualContinuationOfRunId: RunId.make("stopped-run") } : {}),
    id: runId,
    threadId,
    ordinal: 2,
    providerInstanceId: newInstanceId,
    modelSelection: { instanceId: newInstanceId, model: "gpt-5.4" },
    providerThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: ProviderDriverKind.make(
      input.nativeGoals === undefined ? "codex" : (input.goalDriver ?? "opencode"),
    ),
    providerInstanceId: newInstanceId,
    providerSessionId: input.missingProviderSession === true ? null : providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: 2,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const message: OrchestrationV2ThreadProjection["messages"][number] = {
    id: messageId,
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: input.text,
    attachments: [],
    streaming: false,
    createdBy: input.createdBy ?? "user",
    creationSource: input.createdBy === undefined ? "web" : "mcp",
    ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
    createdAt: now,
    updatedAt: now,
  };
  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      activeProviderThreadId: providerThreadId,
      projectId: ProjectId.make("project-native-account-command"),
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: input.worktreePath === undefined ? null : "feature/restore",
      worktreePath: input.worktreePath ?? null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    } as OrchestrationV2ThreadProjection["thread"],
    runs: [
      ...(input.previousNativeSession
        ? [
            {
              ...run,
              id: RunId.make("previous-native-run"),
              ordinal: 1,
              status: "completed" as const,
              providerInstanceId: oldInstanceId,
              providerThreadId: oldProviderThreadId,
            },
          ]
        : []),
      run,
    ],
    attempts: [
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: newInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: input.steeringRestart ? "steering_restart" : "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [
      ...(input.previousNativeSession
        ? [
            {
              ...providerThread,
              id: oldProviderThreadId,
              providerInstanceId: oldInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              lastRunOrdinal: 1,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("antigravity"),
                nativeId: "existing-session",
                strength: "strong" as const,
              },
            },
          ]
        : []),
      providerThread,
    ],
    messages: [
      ...(input.previousMessages ?? []).map((text, index) => ({
        ...message,
        id: MessageId.make(`previous-message-${index}`),
        text,
      })),
      message,
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/native-account-command",
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };
  const parentThreadId = ThreadId.make("side-chat-parent");
  const parentRunId = RunId.make("side-chat-parent-run");
  const parentProviderThread = {
    ...providerThread,
    id: ProviderThreadId.make("side-chat-parent-provider-thread"),
    appThreadId: parentThreadId,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-parent-native",
      strength: "strong" as const,
    },
  };
  const parentProviderTurn = (ordinal: number, attemptRunId: RunId) => ({
    attempt: {
      ...projection.attempts[0]!,
      id: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      runId: attemptRunId,
      providerThreadId: parentProviderThread.id,
      status: "completed" as const,
    },
    turn: {
      id: ProviderTurnId.make(`side-chat-parent-turn-${ordinal}`),
      providerThreadId: parentProviderThread.id,
      nodeId: rootNodeId,
      runAttemptId: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      nativeTurnRef:
        ordinal === 1 && input.sideChat?.sourceBoundary === "synthetic"
          ? null
          : {
              driver: providerThread.driver,
              nativeId: `side-chat-parent-native-turn-${ordinal}`,
              strength: "strong" as const,
            },
      ordinal,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
    },
  });
  const parentRolledBackRunId = RunId.make("side-chat-parent-rolled-back-run");
  const parentTurns = [
    parentProviderTurn(1, parentRunId),
    parentProviderTurn(2, parentRolledBackRunId),
  ];
  const parentRecords = {
    ...projection,
    thread: { ...projection.thread, id: parentThreadId },
    runs: [
      {
        ...run,
        id: parentRunId,
        threadId: parentThreadId,
        ordinal: 1,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[0]!.attempt.id,
        status:
          input.sideChat?.sourceRolledBack === true
            ? ("rolled_back" as const)
            : ("completed" as const),
        completedAt: now,
      },
      {
        ...run,
        id: parentRolledBackRunId,
        threadId: parentThreadId,
        ordinal: 2,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[1]!.attempt.id,
        status: "rolled_back" as const,
        completedAt: now,
      },
      ...(input.sideChat?.nativeForkFrom === "busy"
        ? [
            {
              ...run,
              id: RunId.make("side-chat-parent-busy-run"),
              threadId: parentThreadId,
              ordinal: 3,
              providerThreadId: parentProviderThread.id,
              status: "running" as const,
            },
          ]
        : []),
    ],
    providerThreads: [parentProviderThread],
    attempts: parentTurns.map(({ attempt }) => attempt),
    providerTurns: parentTurns.map(({ turn }) => turn),
    turnItems: [],
  };
  if (input.sideChat !== undefined) {
    const earlierRunId = RunId.make("side-chat-earlier-run");
    projection = {
      ...projection,
      thread: {
        ...projection.thread,
        runtimeMode: input.sideChat.threadRuntimeMode ?? "full-access",
        lineage: {
          parentThreadId,
          relationshipToParent: "fork",
          rootThreadId: parentThreadId,
          sideChat: true,
        },
      },
      runs:
        input.sideChat.contextRun === "current"
          ? projection.runs
          : [
              {
                ...run,
                id: earlierRunId,
                ordinal: 1,
                userMessageId: MessageId.make("side-chat-earlier-message"),
                activeAttemptId: RunAttemptId.make("side-chat-earlier-attempt"),
                ...(input.sideChat.switchedProvider
                  ? { providerThreadId: oldProviderThreadId }
                  : {}),
                status:
                  input.sideChat.contextRun === "delivered"
                    ? "completed"
                    : input.sideChat.contextRun,
                completedAt: now,
              },
              run,
            ],
      contextTransfers:
        input.sideChat.nativeForkFrom === undefined
          ? []
          : [
              {
                id: ContextTransferId.make("side-chat-fork"),
                type: "fork",
                sourceThreadId: parentThreadId,
                targetThreadId: threadId,
                sourcePoint: { threadId: parentThreadId, runId: parentRunId },
                basePoint: null,
                sourceProviderInstanceId: newInstanceId,
                targetProviderInstanceId: newInstanceId,
                targetRunId: runId,
                status: "pending",
                resolution: null,
                createdBy: "user",
                error: null,
                createdAt: now,
                updatedAt: now,
                consumedAt: null,
              },
            ],
      contextHandoffs: [
        {
          id: ContextHandoffId.make("side-chat-context"),
          transferId: ContextTransferId.make("side-chat-fork"),
          threadId,
          targetRunId: input.sideChat.contextRun === "current" ? runId : earlierRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.sideChat.switchedProvider
            ? oldProviderThreadId
            : providerThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: "SIDE_CHAT_CONTEXT",
          createdByProviderInstanceId: null,
          createdAt: now,
          updatedAt: now,
          ...(input.sideChat.contextRun === "delivered"
            ? {
                delivery: {
                  nativeThreadId: "side-chat-native",
                  status: "inline" as const,
                  itemIds: [],
                },
              }
            : {}),
        },
      ],
    };
  }
  if (input.sideChat?.unsentResume) {
    const originalMessageId = MessageId.make("original-unsent-message");
    projection = {
      ...projection,
      runs: [
        {
          ...run,
          id: RunId.make("stopped-run"),
          manualContinuationOfRunId: undefined,
          userMessageId: originalMessageId,
          status: "interrupted",
          ordinal: 1,
        },
        ...projection.runs,
      ],
      messages: [
        { ...message, id: originalMessageId, text: "Original request" },
        ...projection.messages,
      ],
    };
  }
  if (input.sideChat?.repeatedResume) {
    const retry = RunId.make("stopped-resume");
    projection = {
      ...projection,
      runs: projection.runs
        .map((r) => (r.id === runId ? { ...r, manualContinuationOfRunId: retry } : r))
        .concat({
          ...run,
          id: retry,
          manualContinuationOfRunId: RunId.make("stopped-run"),
          status: "interrupted",
        }),
    };
  }
  if (input.sideChat?.acceptedResume) {
    const acceptedId = RunAttemptId.make("accepted-original");
    projection = {
      ...projection,
      attempts: [
        ...projection.attempts,
        {
          ...projection.attempts[0]!,
          id: acceptedId,
          runId: RunId.make("stopped-run"),
          providerThreadId: oldProviderThreadId,
          status: "interrupted",
        },
        ...(input.sideChat.restartedResume
          ? [
              {
                ...projection.attempts[0]!,
                id: RunAttemptId.make("unaccepted-replacement"),
                runId: RunId.make("stopped-run"),
                attemptOrdinal: 2,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
              },
            ]
          : []),
      ],
      providerTurns: [
        ...projection.providerTurns,
        {
          id: ProviderTurnId.make("accepted-original-turn"),
          runAttemptId: acceptedId,
          providerThreadId: oldProviderThreadId,
          nodeId: rootNodeId,
          ordinal: 1,
          nativeTurnRef: null,
          status: "interrupted",
          startedAt: now,
          completedAt: now,
        },
      ],
    };
  }
  if ("historyReadFailureAfterFallback" in input || "resumeFailure" in input) {
    const nativeThreadRef = {
      driver: providerThread.driver,
      nativeId: "native-resume-thread",
      strength: "strong" as const,
    };
    projection = {
      ...projection,
      providerThreads: projection.providerThreads.map((candidate) =>
        candidate.id === providerThreadId ? { ...candidate, nativeThreadRef } : candidate,
      ),
    };
  }
  const previousTurnId = ProviderTurnId.make("previous-provider-turn");
  if (input.previousTurn !== undefined) {
    const previousRunId = RunId.make("previous-failed-run");
    const previousAttemptId = RunAttemptId.make("previous-failed-attempt");
    const steeredAttemptId = RunAttemptId.make("previous-steered-attempt");
    const previousProviderThreadId = input.previousTurn.differentThread
      ? oldProviderThreadId
      : providerThreadId;
    projection = {
      ...projection,
      attempts: [
        {
          id: previousAttemptId,
          runId: previousRunId,
          attemptOrdinal: 1,
          rootNodeId: NodeId.make("previous-root"),
          providerInstanceId: newInstanceId,
          providerThreadId: previousProviderThreadId,
          providerTurnId: null,
          reason: "initial",
          status: input.previousTurn.supersededTurn === true ? "superseded" : "interrupted",
          startedAt: now,
          completedAt: now,
        },
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: steeredAttemptId,
                runId: previousRunId,
                attemptOrdinal: 2,
                rootNodeId: NodeId.make("previous-steered-root"),
                providerInstanceId: newInstanceId,
                providerThreadId: previousProviderThreadId,
                providerTurnId: null,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
                startedAt: null,
                completedAt: now,
              },
            ]
          : []),
        ...projection.attempts,
      ],
      runs: [
        {
          ...run,
          id: previousRunId,
          ordinal: 1,
          status: input.previousTurn.runStatus,
          rootNodeId:
            input.previousTurn.supersededTurn === true
              ? NodeId.make("previous-steered-root")
              : NodeId.make("previous-root"),
          activeAttemptId:
            input.previousTurn.supersededTurn === true ? steeredAttemptId : previousAttemptId,
          providerThreadId: previousProviderThreadId,
          completedAt: now,
        },
        run,
      ],
      providerThreads: [
        {
          ...providerThread,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "existing-native-conversation",
            strength: "strong",
          },
        },
      ],
      providerTurns: [
        // The steered attempt reached the provider once; only the earlier attempt's
        // turn is still running when the run was interrupted.
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: ProviderTurnId.make("previous-steered-turn"),
                providerThreadId: previousProviderThreadId,
                nodeId: NodeId.make("previous-steered-root"),
                runAttemptId: steeredAttemptId,
                ordinal: 0,
                nativeTurnRef: null,
                status: "interrupted" as const,
                startedAt: now,
                completedAt: now,
              },
            ]
          : []),
        {
          id: previousTurnId,
          providerThreadId: previousProviderThreadId,
          nodeId: NodeId.make("previous-root"),
          runAttemptId: previousAttemptId,
          ordinal: 1,
          nativeTurnRef: null,
          status: input.previousTurn.turnStatus,
          startedAt: now,
          completedAt: input.previousTurn.turnStatus === "running" ? null : now,
        },
      ],
    };
  }
  let providerBusy =
    (input.previousTurn?.runStatus === "failed" ||
      input.previousTurn?.runStatus === "interrupted") &&
    input.previousTurn.turnStatus === "running" &&
    !input.previousTurn.differentThread &&
    input.previousTurn.liveSession !== false;
  const interruptTurn = vi.fn((request: ProviderAdapter.ProviderAdapterV2InterruptInput) =>
    Effect.gen(function* () {
      expect(request.providerTurnId).toBe(previousTurnId);
      expect(request.providerThread.id).toBe(providerThreadId);
      if (input.previousTurn?.interruptFailure) {
        return yield* new ProviderAdapter.ProviderAdapterInterruptError({
          driver: providerThread.driver,
          providerThreadId,
          providerTurnId: request.providerTurnId,
          cause: "provider interrupt failed",
        });
      }
      providerBusy = false;
      if (input.previousTurn?.interruptCurrentRun) interruptRun();
    }),
  );
  const events: Array<OrchestrationV2DomainEvent> = [];
  const interruptRun = () => {
    projection = {
      ...projection,
      runs: projection.runs.map((candidate) =>
        candidate.id === runId
          ? { ...candidate, status: "interrupted", completedAt: now }
          : candidate,
      ),
    };
  };
  const ensureThread = vi.fn(() =>
    Effect.sync(() => {
      if (input.interruptRunBeforeOpenFailure === true) interruptRun();
    }).pipe(
      Effect.andThen(
        Effect.fail(
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: input.ensureThreadFailure,
          }),
        ),
      ),
    ),
  );
  const fallbackEnsureThread = vi.fn(() => Effect.succeed(providerThread));
  const providerSession = {
    id: providerSessionId,
    driver: providerThread.driver,
    providerInstanceId: newInstanceId,
    status: "ready",
    cwd: "/tmp/native-account-command",
    model: null,
    capabilities: {
      ...CodexProviderCapabilitiesV2,
      threads: {
        ...CodexProviderCapabilitiesV2.threads,
        canForkWhileSourceRunning:
          input.canForkWhileSourceRunning ??
          CodexProviderCapabilitiesV2.threads.canForkWhileSourceRunning,
      },
      turns: {
        ...CodexProviderCapabilitiesV2.turns,
        exposesNativeTurnId:
          input.exposesNativeTurnId ?? CodexProviderCapabilitiesV2.turns.exposesNativeTurnId,
        ...(input.nativeGoals === undefined ? {} : { supportsNativeGoals: input.nativeGoals }),
      },
    },
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
  const resumeFallbackSession = {
    driver: providerThread.driver,
    providerSession,
    resumeThread: () =>
      Effect.fail(
        input.resumeFailure ??
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: "native thread is gone",
          }),
      ),
    ensureThread: fallbackEnsureThread,
  };
  const startTurn = vi.fn((_turn: ProviderAdapter.ProviderAdapterV2TurnInput) => Effect.void);
  const sideChatThread = {
    ...providerThread,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-native",
      strength: "strong" as const,
    },
  };
  const forkThread = vi.fn<ProviderAdapter.ProviderAdapterV2SessionRuntime["forkThread"]>(() =>
    Effect.succeed(sideChatThread),
  );
  const sideChatSession = {
    driver: providerThread.driver,
    providerSession,
    ensureThread: () => Effect.succeed(sideChatThread),
    resumeThread: () => Effect.succeed(sideChatThread),
    forkThread,
    startTurn,
    resumeTurn: input.nativeResumeUnsupported
      ? undefined
      : (input: ProviderAdapter.ProviderAdapterV2ResumeTurnInput) =>
          startTurn(ProviderAdapter.resumeTurnInput(input)),
  };
  const open = vi.fn(() =>
    input.sideChat !== undefined
      ? Effect.succeed(sideChatSession as never)
      : input.interruptOpen === true
        ? Effect.interrupt
        : "historyReadFailureAfterFallback" in input || "resumeFailure" in input
          ? Effect.succeed(resumeFallbackSession as never)
          : "ensureThreadFailure" in input
            ? Effect.succeed({ driver: providerThread.driver, ensureThread } as never)
            : "openFailure" in input
              ? Effect.sync(() => {
                  if (input.interruptRunBeforeOpenFailure === true) interruptRun();
                }).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new ProviderSessionManager.ProviderSessionOpenError({
                        instanceId: newInstanceId,
                        providerSessionId,
                        cause: input.openFailure,
                      }),
                    ),
                  ),
                )
              : input.failReadsAfterRunning === true || input.previousTurn !== undefined
                ? Effect.succeed({
                    driver: providerThread.driver,
                    providerSession,
                    ensureThread: () => Effect.succeed(providerThread),
                    resumeThread: () => Effect.succeed(projection.providerThreads[0]),
                  } as never)
                : Effect.die("A local command must not open a native session."),
  );
  const startRootRun = vi.fn<
    (
      input: RunExecutionService.RunExecutionServiceV2StartRootRunInput,
    ) => Effect.Effect<void, RunExecutionService.RunExecutionServiceV2Error>
  >((runInput) =>
    input.sideChat !== undefined
      ? (runInput.resume
          ? runInput.session.resumeTurn!({
              ...runInput,
              messageId: runInput.message.messageId,
            } as never)
          : runInput.session.startTurn(runInput as never)
        ).pipe(Effect.orDie)
      : input.failReadsAfterRunning === true || input.previousTurn !== undefined
        ? Effect.suspend(() =>
            providerBusy ? Effect.die("The previous provider turn is still running.") : Effect.void,
          )
        : Effect.die("A local command must not start a native turn."),
  );
  const failReadIfRunning = Effect.suspend(() =>
    input.failReadsAfterRunning === true &&
    projection.runs.find((candidate) => candidate.id === runId)?.status === "running"
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "database unavailable" }),
        )
      : Effect.void,
  );
  const tryHandlePromptCommand = vi.fn(() =>
    input.logoutFailure === undefined
      ? Effect.succeed(true)
      : Effect.fail(
          new ProviderSetupError({
            instanceId: oldInstanceId,
            operation: "logout",
            detail: input.logoutFailure,
          }),
        ),
  );
  const writeIfRunCurrent = vi.fn<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>(
    ({ events: incoming, activeAttemptId, expectedStatus }) =>
      "writeFailure" in input
        ? Effect.fail(
            new EventSink.EventSinkWriteError({
              eventCount: incoming.length,
              cause: input.writeFailure,
            }),
          )
        : Effect.sync(() => {
            const current = projection.runs.find((candidate) => candidate.id === runId);
            const committed =
              current !== undefined &&
              current.activeAttemptId === activeAttemptId &&
              current.status === expectedStatus;
            if (committed) {
              for (const event of incoming) {
                expect(isDomainEvent(event)).toBe(true);
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
            }
            return { committed, storedEvents: [] };
          }),
  );
  const resolveRuntimePolicy = vi.fn(
    ({ thread }: Parameters<RuntimePolicy.RuntimePolicyV2Shape["resolve"]>[0]) =>
      Effect.succeed({
        cwd: thread.worktreePath ?? "/tmp/native-account-command",
        runtimeMode: thread.runtimeMode,
      } as never),
  );
  const updateWorktreeSubmodules = vi.fn<
    GitWorkflow.GitWorkflowService["Service"]["updateWorktreeSubmodules"]
  >(() => Effect.void);
  const createWorktree = vi.fn<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>(() =>
    Effect.succeed({} as never),
  );
  const getThreadRecords = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>((id) =>
    Effect.succeed(id === parentThreadId ? parentRecords : projection),
  );
  const prepareProviderHandoff = vi.fn<
    ContextHandoffService.ContextHandoffServiceV2["Service"]["prepareProviderHandoff"]
  >((handoff) =>
    input.sideChat?.nativeForkFrom === undefined
      ? Effect.die("history read must fail first")
      : Effect.succeed({
          ...handoff,
          id: ContextHandoffId.make("side-chat-fork-context"),
          createdByProviderInstanceId: handoff.toProviderInstanceId,
          status: "ready",
          summaryMessageId: null,
          summaryText: "PARENT_HISTORY",
          updatedAt: handoff.createdAt,
        }),
  );
  const getTurnStartContext = vi.fn(() =>
    Effect.succeed({
      ...projection,
      routableSubagents: (projection.subagents ?? [])
        .filter(
          (subagent) => subagent.origin === "provider_native" && subagent.status === "completed",
        )
        .map(({ childThreadId, providerThreadId }) => ({
          childThreadId,
          providerThreadId,
        })),
      hasConversation: projection.messages.some(
        (m) =>
          m.role === "user" &&
          (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
      ),
    }),
  );
  const getInheritedBackgroundTurnItems = vi.fn<
    ProjectionStore.ProjectionStoreV2Shape["getInheritedBackgroundTurnItems"]
  >((params) =>
    input.recoveryReadFailure !== undefined
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({
            threadId,
            cause: input.recoveryReadFailure,
          }),
        )
      : Effect.as(
          failReadIfRunning,
          RunExecutionService.selectInheritedBackgroundTurnItems({
            threadId: params.threadId,
            currentProviderThreadId: params.currentProviderThreadId,
            currentRunOrdinal: params.currentRunOrdinal,
            runs: projection.runs,
            turnItems: projection.turnItems,
          }),
        ),
  );
  const getThread = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThread"]>(() =>
    Effect.as(failReadIfRunning, projection.thread),
  );
  const getRun = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getRun"]>((_threadId, id) =>
    Effect.as(
      failReadIfRunning,
      projection.runs.find((candidate) => candidate.id === id),
    ),
  );
  const recreatedBeforeDispatch = { pending: input.recreatedBeforeDispatch === true };
  const markSetupPending = vi.fn<ThreadWorktreeRestore["Service"]["markSetupPending"]>(
    () => Effect.void,
  );
  const setupDone = vi.fn<ThreadWorktreeRestore["Service"]["setupDone"]>(() => Effect.void);
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
          prepareProviderHandoff,
        }),
        Layer.mock(EventSink.EventSinkV2)({
          writeIfRunCurrent,
          write: ({ events: incoming }) =>
            Effect.sync(() => {
              for (const event of incoming) {
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
              return [];
            }),
        }),
        IdAllocator.layer,
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: input.runSetup ?? (() => Effect.succeed({ status: "no-script" })),
        }),
        Layer.mock(ThreadWorktreeRestore)({
          markSetupPending,
          setupDone,
          runSetupOnce: (_worktreePath, setup) => setup,
          pendingSetup: () =>
            Effect.sync(() => {
              if (!recreatedBeforeDispatch.pending || input.worktreePath === undefined) return;
              recreatedBeforeDispatch.pending = false;
              return {
                project: {
                  workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
                } as never,
                worktreePath: input.worktreePath,
              };
            }),
        }),
        layerWorktreeLocation(input.worktreesDir),
        input.taskFolders ??
          (input.submodulesDeferred
            ? Layer.mock(TaskFolders.TaskFolders)({
                find: () => Effect.succeed(null),
                checkSubmodules: () => Effect.succeed(false),
              })
            : layerNoTaskFolders),
        input.fileSystem === undefined
          ? FileSystem.layerNoop({ exists: () => Effect.succeed(true) })
          : Layer.succeed(FileSystem.FileSystem, input.fileSystem),
        input.gitWorkflow === undefined
          ? Layer.mock(GitWorkflow.GitWorkflowService)({
              pruneWorktrees: () => Effect.void,
              listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
              createWorktree,
              updateWorktreeSubmodules,
            })
          : Layer.succeed(GitWorkflow.GitWorkflowService, input.gitWorkflow),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
            } as never),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getWorktreeSetupOrigins:
            input.setupOrigins ??
            (() => Effect.succeed([{ worktreePath: input.worktreePath!, handoff: false }])),
          getForkSourceRunIds: () => Effect.succeed(parentRecords.runs.map((run) => run.id)),
          getThreadRecords,
          getTurnStartContext,
          getTurnItem: () => Effect.succeed(null),
          getInheritedBackgroundTurnItems,
          getThread,
          getRun,
          getTurnStartHistory: () =>
            input.sideChat !== undefined || input.previousTurn !== undefined
              ? Effect.succeed([])
              : Effect.fail(
                  new ProjectionStore.ProjectionStoreReadError({
                    threadId,
                    cause: input.historyReadFailureAfterFallback,
                  }),
                ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open,
          get: () =>
            Effect.succeed(
              input.previousTurn?.liveSession === false
                ? Option.none()
                : Option.some({
                    driver: providerThread.driver,
                    providerSessionId,
                    interruptTurn,
                  } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
            ),
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({ tryHandlePromptCommand }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          startRootRun,
          forkBaseline: () => Effect.succeed(Effect.void),
        }),
        Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
          runStarted: () => Effect.void,
          turnCompleted: () => Effect.void,
          runSettled: (report) => Effect.sync(() => void settledRuns.push(report.status)),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: resolveRuntimePolicy,
        }),
      ),
    ),
  );
  return {
    layer,
    interruptRun,
    settledRuns,
    getThreadRecords,
    getTurnStartContext,
    getInheritedBackgroundTurnItems,
    getThread,
    getRun,
    setProjection: (next: OrchestrationV2ThreadProjection) => {
      projection = next;
    },
    resolveRuntimePolicy,
    createWorktree,
    updateWorktreeSubmodules,
    markSetupPending,
    setupDone,
    open,
    fallbackEnsureThread,
    writeIfRunCurrent,
    startRootRun,
    startTurn,
    forkThread,
    prepareProviderHandoff,
    interruptTurn,
    tryHandlePromptCommand,
    events,
    oldInstanceId,
    newInstanceId,
    attemptId,
    projection: () => projection,
    start: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
    }).pipe(Effect.provide(layer)),
    startWithRetry: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        willRetry: true,
      });
    }).pipe(Effect.provide(layer)),
  };
}

function layerStartEffectWorker(
  harness: ReturnType<typeof makeLocalCommandHarness>,
  control: Partial<ProviderTurnControlService.ProviderTurnControlServiceV2["Service"]> = {},
) {
  const executor = EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)(control),
        Layer.mock(RunFinalizationService.RunFinalizationService)({}),
        Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
        Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
        Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
        ServerSettings.layerTest(),
      ),
    ),
  );
  return EffectWorker.layerWithOptions({ maxAttempts: 2 }).pipe(
    Layer.provideMerge(
      Layer.merge(executor, EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    ),
  );
}

const enqueueStart = (
  projection: OrchestrationV2ThreadProjection,
  request?: EffectOutbox.OrchestrationEffectRequestV2,
) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const run = projection.runs.at(-1)!;
    yield* outbox.enqueue([
      {
        id: "effect:failed-start",
        commandId: CommandId.make("command:failed-start"),
        threadId: run.threadId,
        request: request ?? { type: "provider-turn.start", runId: run.id },
      },
    ]);
    return { storedEffect: outbox.get("effect:failed-start").pipe(Effect.map(Option.getOrThrow)) };
  });

effectIt.effect(
  "settles an exhausted start effect without claiming an external turn stopped",
  () => {
    const harness = makeLocalCommandHarness({ text: "Continue", missingProviderSession: true });
    const projection = harness.projection();
    const previousAttempt = {
      ...projection.attempts[0]!,
      id: RunAttemptId.make("superseded-attempt"),
      rootNodeId: NodeId.make("superseded-root"),
      status: "superseded" as const,
    };
    const externalTurn = {
      id: ProviderTurnId.make("still-running-provider-turn"),
      providerThreadId: projection.providerThreads[0]!.id,
      nodeId: previousAttempt.rootNodeId,
      runAttemptId: previousAttempt.id,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: projection.updatedAt,
      completedAt: null,
    };
    harness.setProjection({
      ...projection,
      attempts: [
        previousAttempt,
        { ...projection.attempts[0]!, attemptOrdinal: 2, reason: "steering_restart" },
      ],
      providerTurns: [externalTurn],
    });

    return Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { storedEffect } = yield* enqueueStart(harness.projection());
      expect(yield* worker.drain()).toBe(1);
      expect(yield* storedEffect).toMatchObject({ status: "pending", attemptCount: 1 });
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");
      expect(harness.events).toEqual([]);

      yield* TestClock.adjust("100 millis");
      expect(yield* worker.drain()).toBe(1);
      expect(yield* storedEffect).toMatchObject({ status: "succeeded", attemptCount: 2 });
      expect(harness.projection().runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
      expect(harness.projection().attempts.at(-1)).toMatchObject({
        status: "failed",
        startedAt: null,
      });
      expect(harness.projection().nodes[0]).toMatchObject({ status: "failed", startedAt: null });
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          status: "failed",
          title: "Turn failed to start",
          failure: {
            class: "unknown",
            message:
              "t8gnull could not start this turn. Send the message again; if it keeps failing, check the server logs.",
          },
        },
      ]);
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.projection().providerTurns).toEqual([externalTurn]);
    }).pipe(Effect.provide(layerStartEffectWorker(harness)));
  },
);

effectIt.effect(
  "recovers the local or newest pushed thread tip, else the current branch, remote default, or detached HEAD",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-recreate-repo-" });
      const workspaceRoot = path.join(root, "project");
      const originRoot = path.join(root, "origin.git");
      const publishRoot = path.join(root, "publish.git");
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "restore");
      yield* fileSystem.makeDirectory(workspaceRoot);
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver
          .execute({ operation: "test.worktreeRecovery", cwd, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      const branchConfig = (key: string) =>
        git(workspaceRoot, ["config", "--get", `branch.feature/restore.${key}`]).pipe(
          Effect.orElseSucceed(() => ""),
        );
      yield* git(root, ["init", "--bare", "-b", "main", originRoot]);
      yield* git(workspaceRoot, ["init", "-b", "main"]);
      yield* git(workspaceRoot, ["config", "user.name", "Test"]);
      yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
      yield* git(workspaceRoot, ["commit", "--allow-empty", "-m", "base"]);
      const baseTip = yield* git(workspaceRoot, ["rev-parse", "HEAD"]);
      yield* git(workspaceRoot, ["remote", "add", "origin", originRoot]);
      yield* git(workspaceRoot, ["push", "origin", "main"]);
      yield* git(workspaceRoot, ["remote", "set-head", "origin", "main"]);
      yield* git(workspaceRoot, ["worktree", "add", "-b", "feature/restore", worktreePath]);
      yield* fileSystem.writeFileString(path.join(worktreePath, "thread.txt"), "thread work");
      yield* git(worktreePath, ["add", "."]);
      yield* git(worktreePath, ["commit", "-m", "thread tip"]);
      const threadTip = yield* git(worktreePath, ["rev-parse", "HEAD"]);
      const newerTip = yield* git(workspaceRoot, [
        "commit-tree",
        `${threadTip}^{tree}`,
        "-p",
        threadTip,
        "-m",
        "newer thread tip",
      ]);
      yield* git(workspaceRoot, ["switch", "-c", "project-current"]);
      yield* fileSystem.writeFileString(
        path.join(workspaceRoot, "project.txt"),
        "new project code",
      );
      yield* git(workspaceRoot, ["add", "."]);
      yield* git(workspaceRoot, ["commit", "-m", "project tip"]);
      const projectTip = yield* git(workspaceRoot, ["rev-parse", "HEAD"]);
      expect(projectTip).not.toBe(threadTip);
      // Tags must neither hide the thread branch nor select a different recovery tip.
      yield* git(workspaceRoot, ["tag", "feature/restore", projectTip]);
      yield* git(workspaceRoot, ["tag", "project-current", threadTip]);
      yield* git(workspaceRoot, ["tag", "origin/feature/restore", threadTip]);

      const expectedTips = {
        interrupted: { tip: threadTip, file: "thread.txt", upstream: null, base: "" },
        retained: { tip: threadTip, file: "thread.txt", upstream: null, base: "" },
        // A failed removal can leave the folder behind with only dependencies inside.
        leftover: { tip: threadTip, file: "thread.txt", upstream: null, base: "" },
        deleted: { tip: projectTip, file: "project.txt", upstream: null, base: "project-current" },
        "pushed-push-remote": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/publish/feature/restore",
          base: "",
        },
        // Deleting the branch also deletes its pushRemote override.
        "pushed-branch-push-remote": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/publish/feature/restore",
          base: "",
        },
        "pushed-newer-primary": {
          tip: newerTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        pushed: {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        "pushed-detached": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        "pushed-sole-remote": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/upstream/feature/restore",
          base: "",
        },
        detached: { tip: baseTip, file: null, upstream: null, base: "main" },
        "detached-no-remote": { tip: projectTip, file: "project.txt", upstream: null, base: "" },
      } as const;
      // Reuse the workflow across turns so recovery cannot select a cached project branch.
      for (const scenario of Object.keys(expectedTips) as Array<keyof typeof expectedTips>) {
        const expected = expectedTips[scenario];
        if (scenario === "pushed-push-remote") {
          yield* git(root, ["init", "--bare", "-b", "main", publishRoot]);
          yield* git(workspaceRoot, ["remote", "add", "publish", publishRoot]);
          yield* git(workspaceRoot, ["config", "remote.pushDefault", "publish"]);
          yield* git(workspaceRoot, ["push", "publish", `${threadTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["push", "origin", `${baseTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "--all"]);
        }
        if (scenario === "pushed-branch-push-remote") {
          yield* git(workspaceRoot, ["config", "--unset", "remote.pushDefault"]);
          yield* git(workspaceRoot, ["config", "branch.feature/restore.pushRemote", "publish"]);
        }
        if (scenario === "pushed-newer-primary") {
          yield* git(workspaceRoot, ["config", "remote.pushDefault", "publish"]);
          yield* git(workspaceRoot, ["push", "origin", `${newerTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "origin"]);
        }
        if (scenario === "pushed") {
          yield* git(workspaceRoot, ["config", "--unset", "remote.pushDefault"]);
          yield* git(workspaceRoot, ["remote", "remove", "publish"]);
          yield* git(workspaceRoot, ["push", "origin", `+${threadTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "origin"]);
        }
        if (scenario === "pushed-detached") {
          yield* git(workspaceRoot, ["switch", "--detach"]);
          expect(yield* git(workspaceRoot, ["branch", "--show-current"])).toBe("");
        }
        if (scenario === "pushed-sole-remote") {
          yield* git(workspaceRoot, ["remote", "rename", "origin", "upstream"]);
        }
        if (scenario === "detached") {
          yield* git(workspaceRoot, ["remote", "rename", "upstream", "origin"]);
          yield* git(workspaceRoot, ["push", "origin", "--delete", "feature/restore"]);
        }
        if (scenario === "detached-no-remote") {
          yield* git(workspaceRoot, ["remote", "remove", "origin"]);
        }
        yield* fileSystem.remove(worktreePath, { recursive: true });
        if (scenario === "leftover") {
          yield* fileSystem.makeDirectory(path.join(worktreePath, "node_modules"), {
            recursive: true,
          });
        }
        if (scenario === "interrupted") {
          yield* git(workspaceRoot, ["worktree", "prune"]);
          yield* git(workspaceRoot, [
            "worktree",
            "add",
            "--no-checkout",
            "--lock",
            "--reason",
            "owner lock",
            "--",
            worktreePath,
            "feature/restore",
          ]);
          const resume = (refName: string) =>
            gitWorkflow.createWorktree(
              { cwd: workspaceRoot, path: worktreePath, refName },
              { resumeRegistration: true },
            );
          yield* resume("feature/restore").pipe(Effect.flip);
          expect(yield* git(workspaceRoot, ["worktree", "list", "--porcelain"])).toContain(
            "owner lock",
          );
          yield* git(workspaceRoot, ["worktree", "unlock", worktreePath]);
          yield* resume("project-current").pipe(Effect.flip);
          yield* git(workspaceRoot, [
            "worktree",
            "lock",
            "--reason",
            "t3-create-5d35f435-ae9a-4566-aeac-b8a155cf3075",
            "--",
            worktreePath,
          ]);
          expect(yield* fileSystem.readDirectory(worktreePath)).toEqual([".git"]);
        } else if (scenario !== "retained" && scenario !== "leftover") {
          yield* git(workspaceRoot, ["worktree", "prune"]);
          yield* git(workspaceRoot, ["branch", "-D", "feature/restore"]);
        }
        const harness = makeLocalCommandHarness({
          text: "Continue",
          workspaceRoot,
          worktreePath,
          worktreesDir,
          fileSystem,
          gitWorkflow,
          failReadsAfterRunning: true,
        });
        const open = harness.open.getMockImplementation()!;
        harness.open.mockImplementation(() =>
          Effect.gen(function* () {
            expect(yield* git(worktreePath, ["branch", "--show-current"])).toBe("feature/restore");
            expect(yield* git(worktreePath, ["rev-parse", "HEAD"])).toBe(expected.tip);
            for (const file of ["thread.txt", "project.txt"]) {
              expect(yield* fileSystem.exists(path.join(worktreePath, file))).toBe(
                file === expected.file,
              );
            }
            expect(yield* branchConfig("merge")).toBe(
              expected.upstream === null ? "" : "refs/heads/feature/restore",
            );
            if (expected.upstream !== null) {
              expect(
                yield* git(worktreePath, ["rev-parse", "--symbolic-full-name", "@{upstream}"]),
              ).toBe(expected.upstream);
            }
            expect(yield* branchConfig("t3-merge-base")).toBe(expected.base);
            return yield* open();
          }).pipe(Effect.orDie),
        );

        yield* harness.start;

        expect(harness.open).toHaveBeenCalledOnce();
        if (scenario === "interrupted") {
          expect(yield* git(workspaceRoot, ["worktree", "list", "--porcelain"])).not.toContain(
            "locked",
          );
        }
        expect(harness.startRootRun).toHaveBeenCalledWith(
          expect.objectContaining({
            runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
          }),
        );
        expect(harness.projection().runs.at(-1)?.status).toBe("running");
      }
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

effectIt.effect("leaves a managed worktree folder without .git that holds user files", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-leftover-" });
    const worktreePath = path.join(worktreesDir, "project", "restore");
    yield* fileSystem.makeDirectory(path.join(worktreePath, "node_modules"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(worktreePath, "notes.md"), "keep me");
    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreePath,
      worktreesDir,
      fileSystem,
      failReadsAfterRunning: true,
    });
    yield* harness.start;
    expect(harness.createWorktree).not.toHaveBeenCalled();
    expect(yield* fileSystem.readFileString(path.join(worktreePath, "notes.md"))).toBe("keep me");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const mockClaimedCheckout =
  (
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    worktreePath: string,
  ): GitWorkflow.GitWorkflowService["Service"]["createWorktree"] =>
  (_input, options) =>
    Effect.gen(function* () {
      const admin = worktreePath + ".admin";
      yield* fileSystem.makeDirectory(worktreePath, { recursive: true });
      yield* fileSystem.makeDirectory(admin);
      yield* fileSystem.writeFileString(path.join(worktreePath, ".git"), "gitdir: " + admin + "\n");
      yield* fileSystem.writeFileString(path.join(admin, "HEAD"), "ref: refs/heads/restore\n");
      yield* fileSystem.writeFileString(path.join(admin, "index"), "");
      yield* options?.progress?.onWorktreeClaimed?.(worktreePath) ?? Effect.void;
      return {} as never;
    }).pipe(Effect.orDie);

effectIt.effect.each<{ async: boolean; exitCode: number | null; clearFails?: boolean }>([
  { async: false, exitCode: 0 },
  { async: false, exitCode: 1 },
  { async: true, exitCode: 0 },
])("restored setup respects async=$async, exitCode=$exitCode, clearFails=$clearFails", (input) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-setup-" });
    const worktreePath = path.join(worktreesDir, "project", "restore");
    const setupStarted = yield* Deferred.make<void>();
    const setupDone = yield* Deferred.make<ProjectSetupScriptRunner.ProjectSetupScriptCompletion>();
    const completionObserved = yield* Deferred.make<void>();
    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreesDir,
      worktreePath,
      fileSystem,
      failReadsAfterRunning: true,
      runSetup: () =>
        withWorkspaceLease(worktreePath, Deferred.succeed(setupStarted, undefined)).pipe(
          Effect.as({
            status: "started",
            scriptId: "setup",
            scriptName: "Setup",
            scriptCommand: "setup",
            terminalId: "setup-test",
            cwd: worktreePath,
            async: input.async,
            completion: Deferred.await(setupDone).pipe(
              Effect.tap(() => Deferred.succeed(completionObserved, undefined)),
            ),
          }),
        ),
    });
    harness.createWorktree.mockImplementation(mockClaimedCheckout(fileSystem, path, worktreePath));
    // A marker left behind would rerun setup on the retried start instead of opening the provider.
    if (input.clearFails === true)
      harness.setupDone.mockImplementation(() =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "remove",
          }),
        ),
      );

    const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(setupStarted);
    if (input.async) yield* Fiber.join(startup);
    else expect(harness.open).not.toHaveBeenCalled();
    if (input.exitCode === null) {
      yield* Fiber.interrupt(startup);
    } else {
      yield* Deferred.succeed(setupDone, { exitCode: input.exitCode, durationMs: 0 });
      yield* Deferred.await(completionObserved);
      yield* Fiber.join(startup);
    }

    // Setup stays pending unless it succeeds, so a failed or stopped one runs on the next send.
    expect(harness.markSetupPending).toHaveBeenCalledWith(
      worktreePath,
      expect.objectContaining({ claim: "git" }),
    );
    const scriptFailed = !input.async && input.exitCode !== 0;
    const failed = scriptFailed || input.clearFails === true;
    expect(harness.setupDone).toHaveBeenCalledTimes(scriptFailed ? 0 : 1);
    expect(harness.open).toHaveBeenCalledTimes(failed ? 0 : 1);
    if (input.exitCode === null) return;
    expect(harness.projection().runs.at(-1)?.status).toBe(failed ? "failed" : "running");
    if (scriptFailed) {
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          title: "Couldn't set up restored workspace",
          failure: {
            message: `Setup script exited with ${input.exitCode} in '${worktreePath}'.`,
          },
        },
      ]);
    } else if (failed) {
      expect(harness.projection().turnItems).toMatchObject([
        { type: "error", title: "Couldn't set up restored workspace" },
      ]);
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect("stops provider startup when the setup handoff fails after recreation", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "handoff-" });
    const worktreePath = path.join(worktreesDir, "project", "restore");
    const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreesDir,
      worktreePath,
      fileSystem,
      runSetup,
    });
    harness.createWorktree.mockImplementation(mockClaimedCheckout(fileSystem, path, worktreePath));
    harness.markSetupPending.mockImplementation(() =>
      Effect.fail(new WorktreeSetupHandoffError({ worktreePath })),
    );
    yield* harness.start;
    expect(harness.markSetupPending).toHaveBeenCalledWith(
      worktreePath,
      expect.objectContaining({ claim: "git" }),
    );
    expect(runSetup).not.toHaveBeenCalled();
    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toMatchObject([
      { type: "error", failure: { message: expect.stringContaining("retry") } },
    ]);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect.each(["project", "member"] as const)(
  "requires task readiness after restoring a missing %s without setup",
  (scenario) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "task-restore-" });
      const checkout = (name: string) => ({
        name,
        repositoryPath: path.join(worktreesDir, "source", name),
        worktreePath: path.join(worktreesDir, "worktrees", name),
      });
      const project = checkout("project");
      const repositories = [checkout("first"), checkout("second")];
      const missing = scenario === "project" ? project : repositories[0]!;
      const folder = {
        projectId: ProjectId.make("task"),
        root: path.dirname(project.worktreePath),
        projectPath: project.worktreePath,
        projectRoot: project.repositoryPath,
        anchor: worktreesDir,
        projectIsWorktree: true,
        repositories,
      };
      for (const root of [project, ...repositories])
        if (root !== missing)
          yield* fileSystem.makeDirectory(root.worktreePath, { recursive: true });
      for (const phase of ["restore", "retry", "ready"] as const) {
        const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
        const harness = makeLocalCommandHarness({
          text: "Continue",
          worktreesDir,
          worktreePath: project.worktreePath,
          fileSystem,
          runSetup,
          failReadsAfterRunning: true,
          taskFolders: Layer.mock(TaskFolders.TaskFolders)({
            find: () => Effect.succeed(folder),
            restore: ({ recreate }) => (phase === "restore" ? recreate(missing) : Effect.void),
            checkSubmodules: (target) =>
              Effect.succeed(target !== missing.worktreePath || phase === "ready"),
          }),
        });
        harness.createWorktree.mockImplementation((input, options) =>
          mockClaimedCheckout(
            fileSystem,
            path,
            missing.worktreePath,
          )(input, options).pipe(
            Effect.tap(
              () =>
                options?.progress?.onSubmodulesFinished?.({ ok: false, detail: "deferred" }) ??
                Effect.void,
            ),
          ),
        );
        yield* harness.start;
        expect(harness.createWorktree).toHaveBeenCalledTimes(phase === "restore" ? 1 : 0);
        expect(harness.markSetupPending).not.toHaveBeenCalled();
        expect(runSetup).not.toHaveBeenCalled();
        expect(harness.open).toHaveBeenCalledTimes(phase === "ready" ? 1 : 0);
        if (phase !== "ready")
          expect(harness.projection().turnItems).toMatchObject([
            { type: "error", failure: { message: expect.stringContaining("submodules") } },
          ]);
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.live(
  "rechecks a bound standalone checkout on later messages without repeating handoff setup",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "handoff-submodules-" });
      const workspaceRoot = path.join(root, "project");
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "restore");
      const git = (cwd: string, ...args: string[]) =>
        driver
          .execute({ operation: "test.handoffReadiness", cwd, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      yield* fileSystem.makeDirectory(workspaceRoot);
      yield* git(workspaceRoot, "init", "-b", "main");
      yield* git(workspaceRoot, "config", "user.name", "Test");
      yield* git(workspaceRoot, "config", "user.email", "test@example.com");
      yield* git(workspaceRoot, "commit", "--allow-empty", "-m", "base");
      const tip = yield* git(workspaceRoot, "rev-parse", "HEAD");
      yield* fileSystem.writeFileString(
        path.join(workspaceRoot, ".gitmodules"),
        '[submodule "lib"]\n  path = lib\n  url = ../lib\n',
      );
      yield* git(workspaceRoot, "add", ".gitmodules");
      yield* git(workspaceRoot, "update-index", "--add", "--cacheinfo", "160000", tip, "lib");
      yield* git(workspaceRoot, "commit", "-m", "add dependency");
      yield* git(workspaceRoot, "worktree", "add", "-b", "feature/restore", worktreePath);
      const child = path.join(worktreePath, "lib");
      for (const phase of [
        "later message",
        "retry",
        "detached",
        "opt out",
        "wrong revision",
        "ready",
      ] as const) {
        if (phase === "detached") yield* git(worktreePath, "checkout", "--detach");
        if (phase === "opt out") yield* git(worktreePath, "checkout", "feature/restore");
        if (phase === "wrong revision") {
          yield* git(child, "init", "-b", "main");
          yield* git(child, "fetch", workspaceRoot, "main");
          yield* git(child, "checkout", "--detach", "FETCH_HEAD");
        }
        if (phase === "ready") yield* git(child, "checkout", "--detach", tip);
        const folders = yield* Layer.build(
          layerTaskFoldersWithGit({
            workspaceRoot,
            trackedFolders: [],
            thread: null,
            settings:
              phase === "opt out"
                ? {
                    projectSettingsOverrides: {
                      [taskFoldersTestProjectId]: { worktreeSubmodules: "none" },
                    },
                  }
                : {},
          }),
        );
        const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
        const harness = makeLocalCommandHarness({
          text: "New message",
          worktreesDir,
          workspaceRoot,
          worktreePath,
          fileSystem,
          runSetup,
          failReadsAfterRunning: true,
          taskFolders: Layer.succeed(
            TaskFolders.TaskFolders,
            yield* TaskFolders.TaskFolders.pipe(Effect.provide(folders)),
          ),
        });
        const projection = harness.projection();
        harness.setProjection({
          ...projection,
          thread: {
            ...projection.thread,
            projectId: taskFoldersTestProjectId,
            branch: phase === "detached" ? null : projection.thread.branch,
          },
        });
        yield* harness.start;
        const ready = phase === "opt out" || phase === "ready";
        expect(harness.open).toHaveBeenCalledTimes(ready ? 1 : 0);
        expect(harness.startRootRun).toHaveBeenCalledTimes(ready ? 1 : 0);
        expect(runSetup).not.toHaveBeenCalled();
        expect(harness.createWorktree).not.toHaveBeenCalled();
        expect(harness.markSetupPending).not.toHaveBeenCalled();
        expect(harness.setupDone).not.toHaveBeenCalled();
        expect(yield* fileSystem.exists(path.join(child, ".git"))).toBe(
          phase === "ready" || phase === "wrong revision",
        );
        if (!ready)
          expect(harness.projection().turnItems).toMatchObject([
            { type: "error", failure: { message: expect.stringContaining("submodules") } },
          ]);
      }
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

effectIt.live.each([{ branch: null }, { branch: "main" }])(
  "allows a scratch Git repository before its first commit with recorded branch $branch",
  ({ branch }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "scratch-git-" });
      const worktreePath = path.join(workspaceRoot, "thread");
      yield* fileSystem.makeDirectory(worktreePath);
      const git = (...args: string[]) =>
        driver.execute({ operation: "test.scratch", cwd: worktreePath, args });
      yield* git("init", "-b", "main");
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          workspaceRoot,
          trackedFolders: [],
          thread: null,
        }),
      );
      const folders = yield* TaskFolders.TaskFolders.pipe(Effect.provide(context));
      for (const staged of [false, true]) {
        if (staged) {
          yield* fileSystem.writeFileString(path.join(worktreePath, "note.txt"), "draft");
          yield* git("add", "note.txt");
        }
        const harness = makeLocalCommandHarness({
          text: "New message",
          workspaceRoot,
          worktreePath,
          fileSystem,
          failReadsAfterRunning: true,
          taskFolders: Layer.succeed(TaskFolders.TaskFolders, folders),
        });
        const projection = harness.projection();
        harness.setProjection({ ...projection, thread: { ...projection.thread, branch } });
        yield* harness.start;
        expect(harness.open).toHaveBeenCalledOnce();
        expect(harness.startRootRun).toHaveBeenCalledOnce();
        expect(harness.createWorktree).not.toHaveBeenCalled();
        expect(yield* fileSystem.exists(path.join(worktreePath, ".git", "index"))).toBe(staged);
      }
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

effectIt.effect("does not require Git in a branchless scratch folder", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const worktreePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "scratch-turn-" });
    const harness = makeLocalCommandHarness({
      text: "New message",
      worktreePath,
      fileSystem,
      failReadsAfterRunning: true,
      submodulesDeferred: true,
    });
    const projection = harness.projection();
    harness.setProjection({ ...projection, thread: { ...projection.thread, branch: null } });
    yield* harness.start;
    expect(harness.open).toHaveBeenCalledOnce();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const restoredHandoffCases = [
  "immediate",
  "pending",
  "shared",
  "removed",
  "permission denied",
  "retargeted",
  "replaced",
  "current alias",
  "unrelated",
  "unknown",
  "lookup failure",
] as const;

effectIt.effect.each(restoredHandoffCases)(
  "checks setup permission independently of a restored MCP registration: %s",
  (scenario) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "handoff-recovery-",
      });
      const actual = path.join(worktreesDir, "project", "restore");
      const worktreePath =
        scenario === "current alias" ? path.join(worktreesDir, "shared") : actual;
      if (scenario !== "immediate")
        yield* fileSystem.makeDirectory(path.join(actual, ".git"), { recursive: true });
      if (scenario === "current alias") yield* fileSystem.symlink(actual, worktreePath);
      const alias = path.join(worktreesDir, "alias");
      const historical = path.join(alias, scenario === "unrelated" ? "another" : "restore");
      if (scenario !== "immediate" && scenario !== "pending") {
        yield* fileSystem.symlink(path.dirname(actual), alias);
        if (scenario !== "unrelated")
          expect(yield* fileSystem.realPath(historical)).toBe(yield* fileSystem.realPath(actual));
        if (scenario === "retargeted" || scenario === "removed" || scenario === "replaced") {
          yield* fileSystem.remove(alias);
          if (scenario === "retargeted") {
            const other = path.join(worktreesDir, "other");
            yield* fileSystem.makeDirectory(path.join(other, "restore"), { recursive: true });
            yield* fileSystem.symlink(other, alias);
          }
          if (scenario === "replaced")
            yield* fileSystem.makeDirectory(historical, { recursive: true });
        }
      }
      const historicalReads = vi.fn(() =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "realPath",
            pathOrDescriptor: historical,
          }),
        ),
      );
      const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
      const harness = makeLocalCommandHarness({
        text: "Continue",
        worktreesDir,
        worktreePath,
        fileSystem:
          scenario === "permission denied" || scenario === "unrelated"
            ? {
                ...fileSystem,
                realPath: (target) =>
                  target === historical ? historicalReads() : fileSystem.realPath(target),
              }
            : fileSystem,
        runSetup,
        failReadsAfterRunning: true,
        recreatedBeforeDispatch: scenario !== "immediate",
        setupOrigins: (threadId) =>
          scenario === "lookup failure"
            ? Effect.fail(
                new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "unavailable" }),
              )
            : Effect.succeed(
                scenario === "unknown"
                  ? []
                  : [
                      { worktreePath, handoff: false },
                      {
                        worktreePath:
                          scenario === "pending" || scenario === "immediate"
                            ? worktreePath
                            : historical,
                        handoff: true,
                      },
                    ],
              ),
      });
      harness.createWorktree.mockImplementation(
        mockClaimedCheckout(fileSystem, path, worktreePath),
      );
      yield* harness.start;
      expect(runSetup).toHaveBeenCalledTimes(scenario === "unrelated" ? 1 : 0);
      const continued = scenario !== "lookup failure" ? 1 : 0;
      expect(harness.setupDone).toHaveBeenCalledTimes(continued);
      expect(harness.open).toHaveBeenCalledTimes(continued);
      expect(historicalReads).not.toHaveBeenCalled();
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect.each([true, false])(
  "holds restored setup while submodules are deferred: %s",
  (submodulesDeferred) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sent-setup-" });
      const worktreePath = path.join(worktreesDir, "project", "restore");
      yield* fileSystem.makeDirectory(path.join(worktreePath, ".git"), { recursive: true });
      const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
      const harness = makeLocalCommandHarness({
        text: "Continue",
        worktreesDir,
        worktreePath,
        fileSystem,
        failReadsAfterRunning: true,
        recreatedBeforeDispatch: true,
        submodulesDeferred,
        runSetup,
      });
      yield* harness.start;
      expect(harness.createWorktree).not.toHaveBeenCalled();
      if (submodulesDeferred) {
        expect(runSetup).not.toHaveBeenCalled();
        expect(harness.open).not.toHaveBeenCalled();
        expect(harness.setupDone).not.toHaveBeenCalled();
        expect(harness.projection().runs.at(-1)?.status).toBe("failed");
        return;
      }
      expect(runSetup).toHaveBeenCalledWith(expect.objectContaining({ worktreePath }));
      expect(harness.open).toHaveBeenCalledTimes(1);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect(
  "preserves recreation interrupts and retries, then fails the final attempt before provider start",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-recreate-failure-",
      });
      const worktreePath = path.join(worktreesDir, "project", "restore");
      const harness = makeLocalCommandHarness({
        text: "Continue",
        worktreesDir,
        worktreePath,
        fileSystem,
        failReadsAfterRunning: true,
      });
      harness.createWorktree.mockImplementationOnce(() => Effect.interrupt);
      harness.createWorktree.mockImplementation(() =>
        Effect.fail(
          new GitCommandError({
            operation: "worktree-add",
            command: "git worktree add",
            cwd: "/tmp/native-account-project",
            detail: "fatal: private git diagnostic",
          }),
        ),
      );

      const interrupted = yield* Effect.exit(harness.start);
      expect(interrupted._tag).toBe("Failure");
      if (interrupted._tag === "Failure")
        expect(Cause.hasInterruptsOnly(interrupted.cause)).toBe(true);
      expect(harness.events).toEqual([]);
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");

      const retry = yield* Effect.result(harness.startWithRetry);
      expect(retry).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderTurnStartError" } });
      expect(harness.events).toEqual([]);
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");

      yield* harness.start;
      expect(harness.createWorktree).toHaveBeenCalledTimes(3);
      expect(harness.writeIfRunCurrent).toHaveBeenCalledOnce();
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      const projection = harness.projection();
      expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
      expect(projection.attempts[0]).toMatchObject({ status: "failed", startedAt: null });
      expect(projection.nodes[0]).toMatchObject({ status: "failed", startedAt: null });
      expect(projection.turnItems).toMatchObject([
        {
          type: "error",
          failure: {
            code: WORKSPACE_MISSING_ERROR_CODE,
            message: missingWorkspaceMessage(worktreePath),
          },
        },
      ]);
      expect(JSON.stringify(harness.events)).not.toContain("private git diagnostic");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect("recovers an abandoned failed turn before continuing its native conversation", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      previousTurn: { runStatus: "failed", turnStatus: "running" },
    });

    yield* harness.start;

    expect(harness.interruptTurn).toHaveBeenCalledOnce();
    expect(harness.projection().runs.at(-1)?.status).toBe("running");
    expect(harness.projection().providerTurns[0]).toMatchObject({
      status: "interrupted",
      completedAt: expect.anything(),
    });
    expect(harness.startRootRun).toHaveBeenCalledOnce();
    expect(harness.startRootRun.mock.calls[0]?.[0].providerThread.nativeThreadRef?.nativeId).toBe(
      "existing-native-conversation",
    );
  }),
);

effectIt.effect(
  "recovers a running turn its interrupted run left behind on a superseded attempt",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        previousTurn: { runStatus: "interrupted", turnStatus: "running", supersededTurn: true },
      });

      yield* harness.start;

      expect(harness.interruptTurn).toHaveBeenCalledOnce();
      // The steered attempt's turn was already interrupted in the fixture; the
      // repair this asserts is the running turn left on the superseded attempt.
      const abandoned = harness
        .projection()
        .providerTurns.find((turn) => turn.id === ProviderTurnId.make("previous-provider-turn"));
      expect(abandoned).toMatchObject({
        status: "interrupted",
        completedAt: expect.anything(),
      });
      expect(harness.projection().runs.at(-1)?.status).toBe("running");
      expect(harness.startRootRun).toHaveBeenCalledOnce();
    }),
);

const ran = { status: "completed", checkpoint: "ready" };
const removed = { status: "cancelled", checkpoint: null };
// A queued message whose prompt now belongs to the run at `ordinal`.
const steeredInto = (ordinal: number) => ({ ...removed, steeredInto: `run-${ordinal}` });
effectIt.effect.each([
  { label: "a queued message steered into it", runs: [ran, steeredInto(1)], source: 1 },
  { label: "a removed queued message", runs: [ran, removed], source: undefined },
  { label: "a queued message that ran", runs: [ran, ran], source: undefined },
  {
    label: "a message steered into the starting run",
    runs: [ran, steeredInto(3)],
    source: undefined,
  },
  {
    label: "a turn whose checkpoint was not captured",
    runs: [{ ...ran, checkpoint: "error" }, steeredInto(1)],
    source: undefined,
  },
  {
    label: "a failed run",
    runs: [{ ...ran, status: "failed" }, steeredInto(1)],
    source: undefined,
  },
])("starts a turn from the last turn's checkpoint after $label", (input) =>
  Effect.gen(function* () {
    const ordinal = input.runs.length + 1;
    const runs = [
      ...input.runs.flatMap((run, index) =>
        run === null
          ? []
          : [
              {
                ...run,
                id: `run-${index + 1}`,
                userMessageId: `message-${index + 1}`,
                ordinal: index + 1,
                checkpointId: run.checkpoint === null ? null : `checkpoint-${index + 1}`,
              },
            ],
      ),
      {
        id: `run-${ordinal}`,
        userMessageId: "message-starting",
        ordinal,
        status: "starting",
        checkpoint: null,
        checkpointId: null,
      },
    ];

    const source = yield* ProviderTurnStart.findBaselineSourceOrdinal(
      runs as unknown as Parameters<typeof ProviderTurnStart.findBaselineSourceOrdinal>[0],
      { ordinal },
      (messageId) => {
        const queued = runs.find((run) => run.userMessageId === messageId);
        return Effect.succeed(
          queued !== undefined && "steeredInto" in queued
            ? ({
                type: "user_message",
                inputIntent: "promoted_queued_to_steer",
                runId: queued.steeredInto,
              } as OrchestrationV2TurnItem)
            : null,
        );
      },
      (checkpointId) => {
        const owner = runs.find((run) => run.checkpointId === checkpointId);
        return Effect.succeed({
          checkpoints:
            owner === undefined
              ? []
              : [
                  {
                    id: checkpointId,
                    runId: owner.id,
                    appRunOrdinal: owner.ordinal,
                    status: owner.checkpoint,
                  } as OrchestrationV2Checkpoint,
                ],
        });
      },
    );
    expect(source).toBe(input.source);
  }),
);

effectIt.effect("sends new steering text when restarting a manual continuation", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "New steering instruction",
      manualContinuation: true,
      steeringRestart: true,
      nativeResumeUnsupported: true,
      sideChat: { contextRun: "delivered" },
    });
    yield* harness.start;
    expect(harness.startTurn.mock.calls[0]?.[0].message.text).toBe("New steering instruction");
    expect(harness.startRootRun.mock.calls[0]?.[0].resume).toBe(false);
  }),
);

effectIt.effect("refuses unsupported resume instead of manufacturing a user prompt", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "",
      manualContinuation: true,
      nativeResumeUnsupported: true,
      sideChat: { contextRun: "delivered" },
    });
    yield* harness.start;
    expect(harness.startTurn).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.settledRuns).toEqual(["failed"]);
    expect(harness.projection().turnItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "error",
          failure: expect.objectContaining({
            message:
              "This provider cannot resume without a new message. Send a message to continue.",
          }),
        }),
      ]),
    );
  }),
);

effectIt.effect.each([
  { contextRun: "current", runtimeMode: "full-access", context: "SIDE_CHAT_CONTEXT" },
  { contextRun: "failed", runtimeMode: "full-access", context: "SIDE_CHAT_CONTEXT" },
  { contextRun: "delivered", runtimeMode: "full-access", context: "" },
  { contextRun: "delivered", runtimeMode: "full-access", context: "", unsentResume: true },
  {
    contextRun: "delivered",
    runtimeMode: "full-access",
    context: "",
    unsentResume: true,
    acceptedResume: true,
  },
  {
    contextRun: "current",
    threadRuntimeMode: "approval-required",
    runtimeMode: "approval-required",
    context: "SIDE_CHAT_CONTEXT",
  },
] as const)(
  "sends side chat context inline once, for the first turn that reaches the provider: %j",
  ({ runtimeMode, context, ...sideChat }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "",
        manualContinuation: true,
        sideChat,
      });

      yield* harness.start;

      expect(harness.open).toHaveBeenCalledWith(
        expect.objectContaining({ runtimePolicy: expect.objectContaining({ runtimeMode }) }),
      );
      const resendsOriginal =
        "unsentResume" in sideChat &&
        (!("acceptedResume" in sideChat) || "restartedResume" in sideChat);
      const texts = harness.startTurn.mock.calls.map(([turn]) => turn.message.text);
      expect(texts).toHaveLength(1);
      if (resendsOriginal || context === "") {
        expect(texts[0]).toBe(
          withInlineContext(context, resendsOriginal ? "Original request" : ""),
        );
      } else {
        // A resume that has to carry context still tells the agent to continue.
        const contextPrefix = withInlineContext(context, "");
        expect(texts[0]?.startsWith(contextPrefix)).toBe(true);
        expect(texts[0]?.slice(contextPrefix.length).trim()).not.toBe("");
      }
      expect(harness.startTurn.mock.calls[0]?.[0].resume === true).toBe(
        context === "" && !resendsOriginal,
      );
      expect(harness.projection().contextHandoffs).toMatchObject([
        {
          id: "side-chat-context",
          toProviderThreadId: "new-provider-thread",
          delivery: { nativeThreadId: "side-chat-native", status: "inline" },
        },
      ]);
    }),
);

effectIt.effect.each([
  {
    nativeForkFrom: "idle",
    canForkWhileSourceRunning: false,
    sourceBoundary: "native",
    forks: true,
    transferStatus: "consumed",
    handoffIds: [],
  },
  {
    nativeForkFrom: "busy",
    canForkWhileSourceRunning: true,
    sourceBoundary: "native",
    forks: true,
    transferStatus: "consumed",
    handoffIds: [],
  },
  {
    nativeForkFrom: "busy",
    canForkWhileSourceRunning: false,
    sourceBoundary: "native",
    forks: false,
    transferStatus: "resolved_portable",
    handoffIds: ["side-chat-fork-context"],
  },
] as const)(
  "runs a planned native side chat fork when the parent is $nativeForkFrom with canForkWhileSourceRunning=$canForkWhileSourceRunning, sourceBoundary=$sourceBoundary and exposesNativeTurnId=$exposesNativeTurnId",
  ({ nativeForkFrom, sourceBoundary, forks, transferStatus, handoffIds, ...capability }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "What is the main thread doing?",
        sideChat: { contextRun: "current", nativeForkFrom, sourceBoundary },
        ...capability,
      });

      yield* harness.start;

      expect(harness.forkThread).toHaveBeenCalledTimes(forks ? 1 : 0);
      // The parent's rolled-back turn is gone from its native conversation.
      expect(
        harness.forkThread.mock.calls[0]?.[0].sourceProviderTurns?.map((turn) => turn.id),
      ).toEqual(forks ? ["side-chat-parent-turn-1"] : undefined);
      if (forks) {
        expect(harness.forkThread).toHaveBeenCalledWith(
          expect.objectContaining({
            providerTurnId: "side-chat-parent-turn-1",
            message: expect.objectContaining({ text: "What is the main thread doing?" }),
          }),
        );
      }
      expect(harness.projection().contextTransfers).toMatchObject([
        { id: "side-chat-fork", status: transferStatus },
      ]);
      expect(harness.startTurn.mock.calls[0]?.[0].message.text.includes("PARENT_HISTORY")).toBe(
        !forks,
      );
      expect(harness.projection().providerThreads[0]?.handoffIds).toEqual(handoffIds);
    }),
);

effectIt.effect.each([
  { runStatus: "failed", turnStatus: "completed" },
  { runStatus: "completed", turnStatus: "completed" },
  { runStatus: "failed", turnStatus: "running", liveSession: false },
] as const)("continues without interrupting when recovery does not apply: %j", (previousTurn) =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", previousTurn });

    yield* harness.start;

    expect(harness.interruptTurn).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("running");
  }),
);

effectIt.effect("leaves delegated children to their own runs when the parent starts a turn", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      previousTurn: { runStatus: "completed", turnStatus: "completed" },
    });
    const projection = harness.projection();
    const completedChild = (origin: "provider_native" | "app_owned") => ({
      id: NodeId.make(`node:${origin}`),
      threadId: projection.thread.id,
      runId: projection.runs[0]!.id,
      parentNodeId: NodeId.make(`node:${origin}:parent`),
      origin,
      createdBy: "agent" as const,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: ProviderThreadId.make(`provider-thread:${origin}`),
      childThreadId: ThreadId.make(`thread:${origin}`),
      nativeTaskRef: null,
      prompt: "work",
      title: null,
      model: null,
      status: "completed" as const,
      result: "done",
      startedAt: null,
      completedAt: null,
      updatedAt: projection.updatedAt,
    });
    harness.setProjection({
      ...projection,
      subagents: [completedChild("provider_native"), completedChild("app_owned")],
    });

    yield* harness.start;

    // A delegated child thread has its own run on the shared session; a parent run that also
    // owns it ingests every one of the child's later items a second time.
    expect(harness.startRootRun.mock.calls[0]?.[0]).toMatchObject({
      relatedThreadIds: [ThreadId.make("thread:provider_native")],
      relatedProviderThreadIds: [ProviderThreadId.make("provider-thread:provider_native")],
    });
  }),
);

effectIt.effect("does not start another turn when abandoned-turn cleanup fails", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      previousTurn: { runStatus: "failed", turnStatus: "running", interruptFailure: true },
    });

    yield* harness.start;

    expect(harness.interruptTurn).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
  }),
);

effectIt.effect.each(["cleanup-first", "startup-first"])(
  "coordinates provider startup with %s",
  (order) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-start-" });
      const worktreePath = path.join(workspaceRoot, "project", "worktree");
      yield* fileSystem.makeDirectory(path.join(worktreePath, ".git"), { recursive: true });
      const release = yield* Deferred.make<void>();
      const openEntered = yield* Deferred.make<void>();
      const harness = makeLocalCommandHarness({
        text: "Continue",
        worktreePath,
        worktreesDir: workspaceRoot,
        fileSystem,
        failReadsAfterRunning: true,
      });
      harness.createWorktree.mockImplementation(() =>
        fileSystem
          .makeDirectory(path.join(worktreePath, ".git"), { recursive: true })
          .pipe(Effect.as({} as never), Effect.orDie),
      );
      const open = harness.open.getMockImplementation()!;
      harness.open.mockImplementation(() =>
        Effect.gen(function* () {
          expect(yield* fileSystem.exists(worktreePath).pipe(Effect.orDie)).toBe(true);
          yield* Deferred.succeed(openEntered, undefined);
          if (order === "startup-first") yield* Deferred.await(release);
          return yield* open();
        }),
      );
      let cleanupEntered = false;
      const cleanupEffect = withWorkspaceLease(
        worktreePath,
        Effect.gen(function* () {
          cleanupEntered = true;
          if (order === "cleanup-first") yield* Deferred.await(release);
          else {
            expect(harness.projection().providerSessions).toHaveLength(1);
            expect(harness.projection().runs.at(-1)?.status).toBe("running");
          }
          yield* fileSystem.remove(worktreePath, { recursive: true, force: true });
        }),
      );
      const cleanup =
        order === "cleanup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      if (order === "cleanup-first") expect(harness.open).not.toHaveBeenCalled();
      if (order === "startup-first") yield* Deferred.await(openEntered);
      const laterCleanup =
        order === "startup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      if (order === "startup-first") expect(cleanupEntered).toBe(false);
      yield* Deferred.succeed(release, undefined);
      if (cleanup !== undefined) yield* Fiber.join(cleanup);
      yield* Fiber.join(startup);
      if (laterCleanup !== undefined) yield* Fiber.join(laterCleanup);
      if (order === "cleanup-first") {
        expect(harness.createWorktree).toHaveBeenCalledWith(
          { cwd: "/tmp/native-account-project", refName: "feature/restore", path: worktreePath },
          expect.anything(),
        );
      }
      expect(harness.resolveRuntimePolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          thread: expect.objectContaining({ worktreePath }),
        }),
      );
      expect(harness.open).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
        }),
      );
      expect(harness.startRootRun).toHaveBeenCalledWith(
        expect.objectContaining({
          appThread: expect.objectContaining({ worktreePath }),
          runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

// regression: #12341 a turn start overlapping a checkpoint restore wrote into the checkout
// The filesystem is synchronous so the turn start either reaches the provider or parks on the
// lease before the restore is released; realPath models the symlink alias and missing worktrees.
effectIt.effect.each([
  {
    overlap: "a project-root thread during a restore of the project checkout",
    restorePath: "/tmp/native-account-project",
    worktreePath: undefined,
    realPaths: {},
    missing: [],
  },
  {
    overlap: "a directory inside the restoring checkout",
    restorePath: "/tmp/restore-overlap/checkout",
    worktreePath: "/tmp/restore-overlap/checkout/packages/app",
    realPaths: {},
    missing: [],
  },
] as const)(
  "does not start provider work in $overlap until the restore finishes",
  ({ restorePath, worktreePath, realPaths, missing }) =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      const releaseRestore = yield* Deferred.make<void>();
      const restoreEntered = yield* Deferred.make<void>();
      const fileSystem = FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        realPath: (candidate) =>
          (missing as ReadonlyArray<string>).includes(candidate)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "realPath",
                  pathOrDescriptor: candidate,
                }),
              )
            : Effect.succeed((realPaths as Record<string, string>)[candidate] ?? candidate),
      });
      const harness = makeLocalCommandHarness({
        text: "Continue",
        ...(worktreePath === undefined ? {} : { worktreePath }),
        fileSystem,
        failReadsAfterRunning: true,
      });
      const open = harness.open.getMockImplementation()!;
      harness.open.mockImplementation(() =>
        Effect.sync(() => order.push("provider session opened")).pipe(Effect.andThen(open())),
      );
      // The reservation CheckpointRollbackServiceV2.execute holds around its
      // isolation check, provider rollback, and git restore of `restorePath`.
      const restore = yield* withCheckpointRestoreReservation(
        fileSystem,
        yield* Path.Path,
        restorePath,
        Deferred.succeed(restoreEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseRestore)),
          Effect.andThen(Effect.sync(() => order.push("checkpoint files restored"))),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(restoreEntered);
      const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(releaseRestore, undefined);
      yield* Fiber.join(restore);
      yield* Fiber.join(startup);
      expect(order).toEqual(["checkpoint files restored", "provider session opened"]);
    }).pipe(Effect.provide(Path.layer)),
);

effectIt.effect("reads current startup state after waiting for the workspace lease", () =>
  Effect.gen(function* () {
    const worktreePath = "/tmp/provider-start-fresh-state";
    const release = yield* Deferred.make<void>();
    const readEntered = yield* Deferred.make<void>();
    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreePath,
      failReadsAfterRunning: true,
    });
    harness.getThreadRecords.mockImplementationOnce(() =>
      Deferred.succeed(readEntered, undefined).pipe(Effect.as(harness.projection())),
    );
    const holder = yield* withWorkspaceLease(worktreePath, Deferred.await(release)).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(readEntered);
    expect(harness.getTurnStartContext).not.toHaveBeenCalled();
    const projection = harness.projection();
    harness.setProjection({
      ...projection,
      runs: projection.runs.map((run) => ({ ...run, status: "running" })),
    });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(holder);
    yield* Fiber.join(startup);
    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
  }),
);

// regression: #15784 superseded provider startups kept running
effectIt.effect.each([
  { boundary: "policy resolution", loss: "replaced" },
  { boundary: "session opening", loss: "interrupted" },
])("does not continue startup when $loss during $boundary", ({ boundary, loss }) =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const gate = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)));
    const harness = makeLocalCommandHarness({ text: "Continue" });
    const projection = harness.projection();
    const providerThread = projection.providerThreads[0]!;
    const ensureThread = vi.fn(() => Effect.succeed(providerThread));
    const resumeThread = vi.fn(() => Effect.succeed(providerThread));
    const forkThread = vi.fn(() => Effect.succeed(providerThread));
    harness.open.mockReturnValue(
      (boundary === "session opening" ? gate : Effect.void).pipe(
        Effect.as({
          driver: providerThread.driver,
          ensureThread,
          resumeThread,
          forkThread,
        } as never),
      ),
    );
    if (boundary === "policy resolution") {
      harness.resolveRuntimePolicy.mockReturnValue(
        gate.pipe(Effect.as({ cwd: "/tmp/native-account-command" } as never)),
      );
    }

    const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(entered);
    const current = harness.projection();
    const replacementId = RunAttemptId.make("replacement-attempt");
    const updated = {
      ...current,
      runs: current.runs.map((candidate) =>
        loss === "replaced"
          ? { ...candidate, activeAttemptId: replacementId }
          : { ...candidate, status: "interrupted" as const, completedAt: current.updatedAt },
      ),
      attempts:
        loss === "replaced"
          ? [...current.attempts, { ...current.attempts[0]!, id: replacementId, attemptOrdinal: 2 }]
          : current.attempts,
    };
    harness.setProjection(updated);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(startup);

    expect(harness.open).toHaveBeenCalledTimes(boundary === "session opening" ? 1 : 0);
    expect(ensureThread).not.toHaveBeenCalled();
    expect(resumeThread).not.toHaveBeenCalled();
    expect(forkThread).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.events).toEqual([]);
    expect(harness.projection()).toEqual(updated);
  }),
);

effectIt.effect("starts another provider in the same checkout while a turn is pending", () =>
  Effect.gen(function* () {
    const worktreePath = "/tmp/provider-start-shared-checkout";
    const turnEntered = yield* Deferred.make<void>();
    const releaseTurn = yield* Deferred.make<void>();
    const first = makeLocalCommandHarness({
      text: "Continue",
      worktreePath,
      failReadsAfterRunning: true,
    });
    const second = makeLocalCommandHarness({
      text: "Continue",
      worktreePath,
      failReadsAfterRunning: true,
    });
    first.startRootRun.mockImplementation(() =>
      Deferred.succeed(turnEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseTurn))),
    );
    const pending = yield* first.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(turnEntered);
    yield* second.start;
    expect(second.startRootRun).toHaveBeenCalledOnce();
    expect(second.projection().runs.at(-1)?.status).toBe("running");
    yield* Deferred.succeed(releaseTurn, undefined);
    yield* Fiber.join(pending);
  }),
);

effectIt.effect("terminalizes a starting run when its provider session cannot open", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("DESCRIPTION is not valid ACP JSON"),
    });

    yield* harness.start;

    expect(harness.open).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.writeIfRunCurrent).toHaveBeenCalledWith(
      expect.objectContaining({
        activeAttemptId: harness.attemptId,
        expectedStatus: "starting",
      }),
    );
    const projection = harness.projection();
    expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    expect(harness.settledRuns).toEqual(["failed"]);
    expect(projection.attempts[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.nodes[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.turnItems).toMatchObject([
      {
        type: "error",
        status: "failed",
        failure: {
          class: "provider_error",
          message: "DESCRIPTION is not valid ACP JSON",
        },
      },
    ]);
  }),
);

effectIt.effect("leaves the run starting when a session-open failure will be retried", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("provider session rejected"),
    });

    const error = yield* harness.startWithRetry.pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
  }),
);

effectIt.effect("fails the run without a retry when the provider needs sign-in", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver: ProviderDriverKind.make("antigravity"),
        providerSessionId: ProviderSessionId.make("new-provider-session"),
        requiresSignIn: true,
      }),
    });

    yield* harness.startWithRetry;

    expect(harness.open).toHaveBeenCalledOnce();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toMatchObject([
      {
        type: "error",
        status: "failed",
        failure: {
          class: "provider_error",
          message: "Failed to open antigravity provider session new-provider-session.",
        },
      },
    ]);
  }),
);

effectIt.effect("fails the run instead of replacing a native thread another client holds", () =>
  Effect.gen(function* () {
    const detail = "This conversation is open in another Codex client.";
    const harness = makeLocalCommandHarness({
      text: "Continue",
      resumeFailure: new ProviderAdapter.ProviderAdapterThreadInUseError({
        driver: ProviderDriverKind.make("codex"),
        providerThreadId: ProviderThreadId.make("new-provider-thread"),
        detail,
        cause: new Error("thread native-resume-thread already has an active writer"),
      }),
    });

    const exit = yield* Effect.exit(harness.start);

    expect(harness.fallbackEnsureThread).not.toHaveBeenCalled();
    expect(exit._tag).toBe("Success");
    expect(harness.startRootRun).not.toHaveBeenCalled();
    const projection = harness.projection();
    expect(projection.providerThreads.at(-1)?.nativeThreadRef?.nativeId).toBe(
      "native-resume-thread",
    );
    expect(projection.contextHandoffs).toEqual([]);
    expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.turnItems).toMatchObject([
      {
        type: "error",
        title: "Provider turn failed to start",
        failure: { class: "provider_error", message: detail },
      },
    ]);
  }),
);

effectIt.effect.each(["not_loaded"] as const)(
  "signs out the existing native provider before opening the newly selected provider with status %s",
  (providerThreadStatus) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "/logout", previousNativeSession: true });
      const initial = harness.projection();
      harness.setProjection({
        ...initial,
        providerThreads: initial.providerThreads.map((thread) =>
          thread.id === "new-provider-thread"
            ? { ...thread, status: providerThreadStatus }
            : thread,
        ),
      });

      yield* harness.start;
      yield* harness.start;

      expect(harness.tryHandlePromptCommand).toHaveBeenCalledExactlyOnceWith({
        instanceId: harness.oldInstanceId,
        text: "/logout",
        hasAttachments: false,
        sentByPerson: true,
      });
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      const projection = harness.projection();
      expect(projection.runs.at(-1)?.status).toBe("completed");
      expect(projection.attempts[0]?.status).toBe("completed");
      expect(projection.nodes[0]?.status).toBe("completed");
      expect(projection.turnItems).toMatchObject([
        {
          type: "command_execution",
          title: "Provider signed out",
          output: "Provider signed out",
          status: "completed",
        },
      ]);
      expect(projection.providerTurns).toEqual([]);
      expect(projection.checkpoints).toEqual([]);
      expect(
        projection.providerThreads.find((thread) => thread.id === "new-provider-thread")?.status,
      ).toBe(providerThreadStatus);
    }),
);

effectIt.effect.each([
  { name: "an agent", createdBy: "agent" as const },
  // A scheduled delivery keeps its task author's createdBy.
  { name: "a scheduled task", scheduledTaskId: ScheduledTaskId.make("task") },
])("does not let $name sign a provider out", ({ name: _name, ...sender }) =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "/logout",
      ...sender,
      previousNativeSession: true,
    });

    yield* harness.start;

    expect(harness.tryHandlePromptCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sentByPerson: false }),
    );
  }),
);
