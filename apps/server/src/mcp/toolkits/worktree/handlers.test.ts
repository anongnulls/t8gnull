// `t3_worktree_handoff` through its real access declaration, the real WorktreeMcpService and the
// real TaskFolders over real Git; only the orchestrator, the project record and the setup-script
// runner are stand-ins.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ManagedPolicySummary,
  type Project,
  type ProviderInteractionMode,
  ProviderInstanceId,
  type RuntimeMode,
  T3_PROJECT_FILE_NAME,
  ThreadId,
  type WorktreeMcpHandoffResult,
} from "@t3tools/contracts";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import * as GitWorkflowService from "../../../git/GitWorkflowService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../../../vcs/VcsStatusBroadcaster.ts";
import {
  layerThreadWorktreeRestore,
  ThreadWorktreeRestore,
} from "../../../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId as projectId,
  type TaskFoldersTestState,
} from "../../../workspace/TaskFolders.testkit.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";
import * as WorktreeHandlers from "./handlers.ts";
import { WorktreeToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:handoff");

type LayoutState =
  | "empty"
  | "unpopulated"
  | "initialized"
  | "nested"
  | "none"
  | "top-level"
  | "recursive";

interface Modes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

const belowFullAccess: ReadonlyArray<Modes> = [
  { runtimeMode: "approval-required", interactionMode: "default" },
  { runtimeMode: "approval-required", interactionMode: "plan" },
  { runtimeMode: "auto-accept-edits", interactionMode: "default" },
  { runtimeMode: "auto", interactionMode: "default" },
  { runtimeMode: "full-access", interactionMode: "plan" },
];

type HandoffServices =
  | McpInvocationContext.McpInvocationContext
  | ThreadManagementService.ThreadManagementService
  | WorktreeMcpService.WorktreeMcpService
  | TaskFolders.TaskFolders
  | Layer.Success<ReturnType<typeof layerTaskFoldersWithGit>>
  | Path.Path
  | Digest.Digest
  | ServerConfig.ServerConfig
  | GitVcsDriver.GitVcsDriver
  | FileSystem.FileSystem;

/**
 * A project folder that is one repository, and the handoff tool as a live thread in `modes`
 * calls it. `layout` writes a `worktreeLayout` whose create command leaves a marker file.
 */
const handoffFrom = <A, E>(
  modes: Modes,
  test: (context: {
    readonly handoff: Effect.Effect<
      WorktreeMcpHandoffResult & { readonly message?: string },
      never,
      HandoffServices
    >;
    readonly project: string;
    readonly writeLayout: Effect.Effect<void>;
    readonly addSubmodules: (
      target: "single" | "project" | "tracked",
      layout?: LayoutState,
    ) => Effect.Effect<void>;
    readonly layoutRan: Effect.Effect<boolean>;
    readonly setupScriptRuns: ReadonlyArray<string>;
  }) => Effect.Effect<A, E, HandoffServices>,
  managedPolicy?: ManagedPolicySummary,
  continuationPrompt?: string,
  taskSetup?: "approved" | "skipped" | "denied",
) => {
  const state: TaskFoldersTestState = {
    workspaceRoot: "/unset",
    trackedFolders: [],
    thread: null,
    layoutCommandsOptIn: true,
  };
  const scope: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:handoff"),
    requestNamespace: "provider-session:handoff",
    thread: {
      threadId,
      providerSessionId: "provider-session:handoff",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["orchestration", "worktree", "pull-requests", "issues"]),
    issuedAt: 0,
  };
  const shell = () => ({ ...McpToolAccessTestkit.liveThreadShell(threadId, modes), projectId });
  const setupScriptRuns: Array<string> = [];
  const git = GitVcsDriver.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const service = WorktreeMcpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            Effect.succeed(McpToolAccessTestkit.idleThreadProjection(shell())),
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              id: projectId,
              title: "Project",
              workspaceRoot: state.workspaceRoot,
              scripts: [],
            } as unknown as Project),
        }),
        Layer.unwrap(
          Effect.gen(function* () {
            const driver = yield* GitVcsDriver.GitVcsDriver;
            return Layer.mock(GitWorkflowService.GitWorkflowService)({
              localStatus: () =>
                Effect.succeed({
                  isRepo: true,
                  hasPrimaryRemote: false,
                  isDefaultRef: true,
                  refName: "main",
                  hasWorkingTreeChanges: false,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                }),
              listLocalBranchNames: driver.listLocalBranchNames,
              createWorktree: driver.createWorktree,
            });
          }),
        ),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: (input) =>
            Effect.sync(() => {
              setupScriptRuns.push(input.worktreePath);
              return { status: "no-script" } as const;
            }),
        }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          refreshStatus: () => Effect.die("unused"),
        }),
        ServerSettings.layerTest({}, managedPolicy),
      ),
    ),
    Layer.provideMerge(
      layerTaskFoldersWithGit(
        state,
        managedPolicy === undefined
          ? undefined
          : {
              schemaVersion: 1,
              organization: managedPolicy.organization,
              ...(managedPolicy.limits === undefined ? {} : { limits: managedPolicy.limits }),
            },
      ),
    ),
  );
  const dependencies = Layer.mergeAll(
    service,
    Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(shell()),
    }),
    Layer.mock(ProjectService.ProjectService)({}),
  ).pipe(Layer.provideMerge(git));

  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const tmp = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-" }),
    );
    const run = (cwd: string, ...args: ReadonlyArray<string>) =>
      driver.execute({ operation: "handoff-test", cwd, args });
    const project = path.join(tmp, "project");
    yield* fileSystem.makeDirectory(project, { recursive: true });
    yield* run(project, "init", "-b", "main");
    yield* run(project, "config", "user.email", "handoff@example.test");
    yield* run(project, "config", "user.name", "Handoff");
    yield* fileSystem.writeFileString(path.join(project, "README.md"), "project\n");
    yield* run(project, "add", ".");
    yield* run(project, "commit", "-m", "initial");
    state.workspaceRoot = project;
    if (taskSetup) {
      const sibling = path.join(tmp, "sibling");
      yield* run(tmp, "clone", "--local", "--quiet", project, sibling);
      state.trackedFolders = [{ path: sibling, name: "sibling" }];
    }
    const marker = path.join(tmp, "ran");

    const toolkit = yield* WorktreeToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(WorktreeHandlers.layer)),
    );
    return yield* test({
      project,
      handoff: toolkit
        .handle("t3_worktree_handoff", {
          branch: "handed-off",
          startFromOrigin: false,
          ...(taskSetup === "skipped" ? { runSetupScript: false } : {}),
          ...(continuationPrompt ? { continuationPrompt } : {}),
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map(
            (results) =>
              results.at(-1)?.result as WorktreeMcpHandoffResult & { readonly message?: string },
          ),
          Effect.orDie,
        ),
      addSubmodules: (target, layout) =>
        Effect.gen(function* () {
          const sibling = path.join(tmp, "sibling");
          if (target !== "single") {
            yield* run(tmp, "clone", "--local", "--quiet", project, sibling);
            state.trackedFolders = [{ path: sibling, name: "sibling" }];
          }
          const cwd = target === "tracked" ? sibling : project;
          const link = Effect.fnUntraced(function* (parent: string, child: string, commit: string) {
            yield* fileSystem.writeFileString(
              path.join(parent, ".gitmodules"),
              `[submodule "${child}"]\n\tpath = ${child}\n\turl = ../${child}\n`,
            );
            yield* run(parent, "add", ".gitmodules");
            yield* run(parent, "update-index", "--add", "--cacheinfo", "160000", commit, child);
            yield* run(
              parent,
              "-c",
              "user.email=handoff@example.test",
              "-c",
              "user.name=Handoff",
              "commit",
              "-m",
              "add submodule",
            );
          });
          let commit = (yield* run(cwd, "rev-parse", "HEAD")).stdout.trim();
          if (layout !== undefined) {
            const shared = path.join(tmp, "shared");
            yield* run(tmp, "clone", "--local", "--quiet", project, shared);
            if (layout === "top-level" || layout === "recursive" || layout === "nested") {
              yield* link(shared, "nested", commit);
              commit = (yield* run(shared, "rev-parse", "HEAD")).stdout.trim();
            }
            if (layout === "none" || layout === "top-level" || layout === "recursive") {
              yield* fileSystem.writeFileString(
                path.join(cwd, T3_PROJECT_FILE_NAME),
                JSON.stringify({ worktreeSubmodules: layout }),
              );
              yield* run(cwd, "add", T3_PROJECT_FILE_NAME);
            }
          }
          yield* link(cwd, "shared", commit);
          if (layout !== undefined) {
            const commands = [
              'git worktree add -q -b "$T8GNULL_WORKTREE_BRANCH" "$T8GNULL_WORKTREE_PROJECT_PATH"',
              'git -C ../sibling worktree add -q -b "$T8GNULL_WORKTREE_BRANCH" "$T8GNULL_WORKTREE_ROOT/sibling"',
            ];
            if (layout !== "empty" && layout !== "none") {
              const root =
                target === "tracked"
                  ? "$T8GNULL_WORKTREE_ROOT/sibling"
                  : "$T8GNULL_WORKTREE_PROJECT_PATH";
              commands.push(
                `git -C "${root}" submodule init`,
                `git clone -q --local ${layout === "unpopulated" ? "--no-checkout " : ""}../shared "${root}/shared"`,
              );
              if (layout === "nested")
                commands.push(
                  `git -C "${root}/shared" submodule init`,
                  `git clone -q --local ../sibling "${root}/shared/nested"`,
                );
            }
            yield* fileSystem.writeFileString(
              path.join(project, T3_PROJECT_FILE_NAME),
              JSON.stringify({ worktreeLayout: { create: commands.join(" && ") } }),
            );
          }
        }).pipe(Effect.orDie),
      writeLayout: fileSystem
        .writeFileString(
          path.join(project, T3_PROJECT_FILE_NAME),
          JSON.stringify({
            worktreeLayout: {
              create: `touch "${marker}" && git worktree add -q -b "$T8GNULL_WORKTREE_BRANCH" "$T8GNULL_WORKTREE_PROJECT_PATH"`,
            },
          }),
        )
        .pipe(Effect.orDie),
      layoutRan: fileSystem.exists(marker).pipe(Effect.orDie),
      setupScriptRuns,
    });
  }).pipe(Effect.provide(dependencies), Effect.scoped);
};

it.live.each(belowFullAccess)(
  "t3_worktree_handoff from a $runtimeMode/$interactionMode thread leaves an approved layout command unrun",
  (modes) =>
    handoffFrom(modes, ({ project, handoff, writeLayout, layoutRan, setupScriptRuns }) =>
      Effect.gen(function* () {
        yield* writeLayout;
        yield* approveLayoutCommands(project);

        const result = yield* handoff;

        assert.include(result.message, "only have run from a thread in Full access");
        assert.isUndefined(result.worktreePath);
        assert.isFalse(yield* layoutRan);
        assert.deepEqual(setupScriptRuns, []);
      }),
    ),
);

it.live.each(belowFullAccess)(
  "t3_worktree_handoff from a $runtimeMode/$interactionMode thread leaves the setup script unrun",
  (modes) =>
    handoffFrom(modes, ({ handoff, setupScriptRuns }) =>
      Effect.gen(function* () {
        const result = yield* handoff;

        assert.isString(result.worktreePath);
        assert.deepEqual(result.setupScript, { status: "skipped" });
        assert.include(result.note, "Project setup scripts do not run");
        assert.deepEqual(setupScriptRuns, []);
      }),
    ),
);

it.live("t3_worktree_handoff from a Full access thread runs an approved layout command", () =>
  handoffFrom(
    { runtimeMode: "full-access", interactionMode: "default" },
    ({ project, handoff, writeLayout, layoutRan, setupScriptRuns }) =>
      Effect.gen(function* () {
        yield* writeLayout;
        yield* approveLayoutCommands(project);

        const result = yield* handoff;

        assert.isTrue(yield* layoutRan, JSON.stringify(result));
        assert.deepEqual(setupScriptRuns, [result.worktreePath]);
      }),
  ),
);

const fullAccess: Modes = { runtimeMode: "full-access", interactionMode: "default" };
it.live.each(["approved", "skipped", "denied"] as const)(
  "repairs an interrupted task checkout without repeating or granting %s setup",
  (decision) =>
    handoffFrom(
      decision === "denied" ? belowFullAccess[0]! : fullAccess,
      ({ project, handoff, setupScriptRuns }) =>
        Effect.gen(function* () {
          const result = yield* handoff;
          const { worktreePath, branch } = result;
          assert.deepEqual(setupScriptRuns, decision === "approved" ? [worktreePath] : []);
          const folders = yield* TaskFolders.TaskFolders;
          const folder = yield* folders.find(worktreePath);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const git = (cwd: string, ...args: string[]) =>
            driver.execute({ cwd, operation: "handoff-test", args });
          const thread = { id: threadId, projectId, worktreePath, branch };
          const restoreLayer = layerThreadWorktreeRestore.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProjectService.ProjectService)({
                  getById: () =>
                    Effect.succeedSome({ id: projectId, workspaceRoot: project } as Project),
                }),
                Layer.mock(GitWorkflowService.GitWorkflowService)({
                  createWorktree: driver.createWorktree,
                }),
                ServerSettings.layerTest(),
              ),
            ),
          );
          const rebuild = () => ThreadWorktreeRestore.pipe(Effect.provide(restoreLayer));
          for (const checkout of [
            { repositoryPath: project, worktreePath },
            folder!.repositories[0]!,
          ]) {
            yield* git(checkout.repositoryPath, "worktree", "remove", checkout.worktreePath);
            yield* git(
              checkout.repositoryPath,
              "worktree",
              "add",
              "--no-checkout",
              checkout.worktreePath,
              branch,
            );
            const first = yield* rebuild();
            yield* first.restore(thread);
            assert.isTrue(
              yield* folders.checkSubmodules(checkout.worktreePath, checkout.repositoryPath),
            );
            const restarted = yield* rebuild();
            yield* restarted.restore(thread);
            assert.isUndefined(yield* restarted.pendingSetup(thread));
            yield* restarted.runSetupOnce(worktreePath, Effect.die("unexpected setup"));
          }
        }),
      undefined,
      undefined,
      decision,
    ),
);

it.live.each(["single", "project", "tracked"] as const)(
  "reports deferred submodules in the %s checkout and skips setup",
  (target) =>
    handoffFrom(fullAccess, ({ addSubmodules, handoff, setupScriptRuns }) =>
      Effect.gen(function* () {
        yield* addSubmodules(target);
        const result = yield* handoff;
        assert.deepEqual(setupScriptRuns, []);
        assert.isTrue(result.submodulesDeferred);
        assert.deepEqual(result.setupScript, { status: "skipped" });
        assert.include(result.note, "submodules");
      }),
    ),
);

it.live.each([
  { target: "project", layout: "empty", deferred: true },
  { target: "tracked", layout: "empty", deferred: true },
  { target: "project", layout: "initialized", deferred: false },
  { target: "project", layout: "nested", deferred: false },
  { target: "project", layout: "unpopulated", deferred: true },
  { target: "tracked", layout: "none", deferred: false },
  { target: "project", layout: "top-level", deferred: false },
  { target: "tracked", layout: "recursive", deferred: true },
] as const)(
  "checks adopted $target submodules after an approved $layout layout",
  ({ target, layout, deferred }) =>
    handoffFrom(
      fullAccess,
      ({ project, addSubmodules, handoff, setupScriptRuns }) =>
        Effect.gen(function* () {
          yield* addSubmodules(target, layout);
          yield* approveLayoutCommands(project);
          const result = yield* handoff;
          assert.isString(result.worktreePath, JSON.stringify(result));
          assert.equal(result.submodulesDeferred, deferred);
          assert.equal(result.continuation.status, deferred ? "skipped" : "scheduled");
          assert.deepEqual(setupScriptRuns, deferred ? [] : [result.worktreePath]);
        }),
      undefined,
      "Continue after checkout.",
    ),
);

const limitedToAuto: ManagedPolicySummary = {
  organization: "Example Corp",
  lockedSettings: [],
  limits: { maxRuntimeMode: "auto" },
};

it.live(
  "t3_worktree_handoff from a Full access thread above the administrator's limit leaves an approved layout command unrun",
  () =>
    handoffFrom(
      fullAccess,
      ({ project, handoff, writeLayout, layoutRan }) =>
        Effect.gen(function* () {
          yield* writeLayout;
          yield* approveLayoutCommands(project);

          const result = yield* handoff;

          assert.include(
            result.message,
            "only have run from a thread in Full access. Example Corp limits threads to Auto. Start the worktree thread yourself.",
          );
          assert.isFalse(yield* layoutRan);
        }),
      limitedToAuto,
    ),
);

it.live("t3_worktree_handoff neither runs nor approves a layout command nobody approved", () =>
  handoffFrom(
    { runtimeMode: "full-access", interactionMode: "default" },
    ({ handoff, writeLayout, layoutRan }) =>
      Effect.gen(function* () {
        yield* writeLayout;

        const result = yield* handoff;

        assert.include(result.message, "nobody has approved as it is written now");
        assert.isFalse(yield* layoutRan);
        const { commands } = yield* (yield* TaskFolders.TaskFolders).layoutCommands(projectId);
        assert.deepEqual(
          commands.map((command) => command.approved),
          [false],
        );
        // Asking again changes nothing: the request itself is never what approves.
        assert.include((yield* handoff).message, "nobody has approved as it is written now");
        assert.isFalse(yield* layoutRan);
      }),
  ),
);
