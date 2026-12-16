import {
  GitCommandError,
  TaskFolderError,
  ThreadId,
  TerminalCwdStatError,
  type OrchestrationV2LinkOrigin,
  type Project,
  type ProjectId,
  type TerminalCwdNotFoundError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { PreparingThread } from "../vcs/threadCheckout.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import { parseGitfileTarget } from "../project/worktreeContainer.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import { isWithinRoot } from "./KnownWorkspaces.ts";
import { withWorkspaceLease } from "./workspaceLease.ts";
import * as TaskFolders from "./TaskFolders.ts";
import { TerminalCwdRecovery } from "../terminal/Manager.ts";

export const SUBMODULE_SETUP_REQUIRED =
  "Review and initialize the required submodules in the worktree and its task repositories, then retry workspace preparation.";

// Retries and recovery reuse a bound checkout instead of receiving the driver's
// progress callbacks. Inspect the current task membership before running setup.
export const requireWorktreeSubmodules = Effect.fn("requireWorktreeSubmodules")(function* (
  folders: TaskFolders.TaskFolders["Service"],
  worktreePath: string,
  projectRoot?: string,
) {
  const task = yield* folders.find(worktreePath);
  // A normal provider turn only checks managed task membership. Existing
  // standalone checkouts require this check only on preparation or restoration.
  if (!task && projectRoot === undefined) return;
  const checkouts = [
    ...(!task || task.projectIsWorktree
      ? [
          {
            worktreePath: task?.projectPath ?? worktreePath,
            repositoryPath: task?.projectRoot ?? projectRoot,
          },
        ]
      : []),
    ...(task?.repositories ?? []),
  ];
  for (const checkout of checkouts) {
    if (!(yield* folders.checkSubmodules(checkout.worktreePath, checkout.repositoryPath)))
      return yield* new TaskFolderError({ operation: "read", detail: SUBMODULE_SETUP_REQUIRED });
  }
});

export class WorktreeRecreateError extends Schema.TaggedError<WorktreeRecreateError>()(
  "WorktreeRecreateError",
  {
    worktreePath: Schema.String,
    branch: Schema.String,
    cause: Schema.Defect(),
    incomplete: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    if (this.incomplete) {
      return `The checkout at ${this.worktreePath} is incomplete. Preserve partial files and wait for Git operations to finish. Verify the repository and branch '${this.branch}' before completing the checkout. Leave other users’ locks intact.`;
    }
    return `Could not recreate the worktree for branch '${this.branch}' at ${this.worktreePath}.`;
  }
}

export class WorktreeSetupHandoffError extends Schema.TaggedError<WorktreeSetupHandoffError>()(
  "WorktreeSetupHandoffError",
  {
    worktreePath: Schema.String,
    marker: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.marker
      ? `Cannot verify earlier setup for ${this.worktreePath}. Check the registered repository, branch and files. Complete or verify setup manually, then remove only the pending setup marker ${this.marker} and retry.`
      : `Unable to verify pending setup for ${this.worktreePath}. Check access to the project and server state, then retry.`;
  }
}

const isWorktreeSetupHandoffError = Schema.is(WorktreeSetupHandoffError);

interface SetupRegistration {
  readonly checkout: string;
  readonly key: string;
  readonly roots: ReadonlyArray<string>;
  /** Where the new checkout's claim was recorded before server handoff. */
  readonly claim?: "git" | "memory";
}

class WorktreeRecreateNoBaseError extends Schema.TaggedError<WorktreeRecreateNoBaseError>()(
  "WorktreeRecreateNoBaseError",
  { worktreePath: Schema.String, branch: Schema.String },
) {
  override get message(): string {
    return `Could not recreate branch '${this.branch}' at ${this.worktreePath}: the project workspace has no commit to start it from.`;
  }
}

// `git worktree remove` skips pnpm junctions on Windows, leaving these behind without a checkout.
const LEFTOVER_WORKTREE_ENTRIES = new Set(["node_modules", ".next"]);

// A stopped turn can interrupt recovery after `git worktree add` and before the submodules are in.
// Kept in the worktree's Git admin folder: it outlasts a restart and leaves with the worktree.
const PENDING_SUBMODULES_MARK = "t3-submodules-pending";

export interface RecreatedWorktree {
  readonly project: Project;
  readonly worktreePath: string;
}

interface WorktreeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly linkOrigin?: OrchestrationV2LinkOrigin | undefined;
}

// Registration installs a gitfile before checkout starts. The linked index is
// committed only after the files are populated. Never reset a partial checkout
// automatically: files left by the user or a failed conversion may already exist.
const linkedAdminDir = Effect.fn("restoreMissingWorktree.linkedAdminDir")(
  function* (fs: FileSystem.FileSystem, path: Path.Path, worktreePath: string) {
    const target = parseGitfileTarget(yield* fs.readFileString(path.join(worktreePath, ".git")));
    return target === undefined ? null : path.resolve(worktreePath, target);
  },
  Effect.orElseSucceed(() => null),
);
const unfinishedCheckout = Effect.fn("restoreMissingWorktree.unfinishedCheckout")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  worktreePath: string,
) {
  const admin = yield* linkedAdminDir(fs, path, worktreePath);
  return (
    admin !== null &&
    !(yield* fs.exists(path.join(admin, "index")).pipe(Effect.orElseSucceed(() => false)))
  );
});

// A registration can be replaced at exactly the same path, even reusing the
// admin directory name. Its directory and gitfile survive normal checkout and
// index replacement. Never use a mutable index timestamp as its identity.
const checkoutIdentity = Effect.fn("restoreMissingWorktree.checkoutIdentity")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  worktreePath: string,
) {
  const identity = Effect.fnUntraced(function* (target: string) {
    const stat = yield* fs.stat(target);
    return [
      path.resolve(target),
      stat.dev.toString(),
      Option.getOrNull(stat.ino)?.toString(),
      Option.getOrNull(stat.birthtime)?.getTime(),
    ].join("\0");
  });
  const directory = yield* identity(worktreePath);
  const gitfile = path.join(worktreePath, ".git");
  const registration = [directory];
  let head = "";
  let ready = true;
  if (yield* fs.exists(gitfile)) {
    registration.push(yield* identity(gitfile));
    const admin = yield* linkedAdminDir(fs, path, worktreePath);
    if (admin !== null) {
      registration.push(yield* identity(admin));
      head = "\0" + (yield* fs.readFileString(path.join(admin, "HEAD")));
      ready = yield* fs.exists(path.join(admin, "index"));
    }
  }
  // Find the record even after a branch rename, but require the original
  // symbolic HEAD as well before authorizing automatic setup.
  const physicalKey = registration.join("\0");
  return { physicalKey, key: physicalKey + head, ready };
});

const pendingSubmodulesMark = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  worktreePath: string,
) {
  const adminDir = yield* linkedAdminDir(fs, path, worktreePath);
  return adminDir === null ? null : path.join(adminDir, PENDING_SUBMODULES_MARK);
});

// A manual handoff preserves the submodule reminder but cannot queue setup.
const retirePendingSubmodules = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  worktreePath: string,
  mark: string,
) {
  yield* Effect.logWarning("Review and initialize submodules manually after worktree recovery.", {
    worktreePath,
  });
  yield* fs.rename(mark, path.join(path.dirname(mark), "t3-submodules-manual"));
});

export const makeRestoreMissingWorktree = Effect.fn("makeRestoreMissingWorktree")(function* (
  markSetupPending: ThreadWorktreeRestore["Service"]["markSetupPending"],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const projects = yield* ProjectService.ProjectService;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const serverConfig = yield* ServerConfig.ServerConfig;

  // Storage cleanup prunes idle No project folders, which have no branch to restore from.
  // An empty folder, only directly inside the No project's own root, lets the thread run again.
  const recreateScratchFolder = Effect.fn("restoreMissingWorktree.recreateScratchFolder")(
    function* (thread: WorktreeThread, folder: string) {
      if (path.resolve(folder) !== folder || (yield* fileSystem.exists(folder))) return;
      const project = Option.getOrUndefined(yield* projects.getById(thread.projectId));
      if (project === undefined || path.dirname(folder) !== path.resolve(project.workspaceRoot))
        return;
      const root = scratchFolderRoot(serverConfig.baseDir, path);
      const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
      if (path.dirname(folder) !== root && path.dirname(folder) !== realRoot) return;
      yield* Effect.logWarning("recreating missing scratch folder", {
        threadId: thread.id,
        folder,
      });
      yield* fileSystem.makeDirectory(folder, { recursive: true });
    },
    // Turn start reports a folder that is still missing.
    Effect.orElseSucceed(() => undefined),
  );

  // Only folders holding nothing but leftovers are cleared, never user files.
  const isLeftoverFolder = (worktreePath: string) =>
    fileSystem.exists(path.join(worktreePath, ".git")).pipe(
      Effect.flatMap((hasGit) =>
        hasGit
          ? Effect.succeed(false)
          : fileSystem.readDirectory(worktreePath).pipe(
              Effect.flatMap((entries) =>
                Effect.forEach(entries, (entry) =>
                  LEFTOVER_WORKTREE_ENTRIES.has(entry)
                    ? fileSystem
                        .stat(path.join(worktreePath, entry))
                        .pipe(Effect.map((info) => info.type === "Directory"))
                    : Effect.succeed(false),
                ),
              ),
              Effect.map((leftovers) => leftovers.every(Boolean)),
            ),
      ),
      Effect.orElseSucceed(() => false),
    );
  // `git worktree add` refuses a non-empty target but accepts an empty one. Keep the folder
  // itself: Windows cannot remove a folder that is still a terminal's or provider's cwd.
  const clearLeftovers = (worktreePath: string) =>
    fileSystem
      .readDirectory(worktreePath)
      .pipe(
        Effect.flatMap((entries) =>
          Effect.forEach(
            entries,
            (entry) => fileSystem.remove(path.join(worktreePath, entry), { recursive: true }),
            { discard: true },
          ),
        ),
      );
  const taskFolders = yield* TaskFolders.TaskFolders;
  const recordPendingSubmodules = Effect.fn("restoreMissingWorktree.recordPendingSubmodules")(
    function* (worktreePath: string, claimed?: (key: string) => void) {
      const mark = yield* pendingSubmodulesMark(fileSystem, path, worktreePath);
      if (mark !== null) {
        const { key, physicalKey, ready } = yield* checkoutIdentity(fileSystem, path, worktreePath);
        if (!ready || key === physicalKey) return null;
        claimed?.(key);
        yield* fileSystem.writeFileString(mark, key, { flag: "wx" });
      }
      return mark;
    },
  );
  const findPendingSubmodules = Effect.fn("restoreMissingWorktree.findPendingSubmodules")(
    function* (worktreePath: string) {
      const mark = yield* pendingSubmodulesMark(fileSystem, path, worktreePath);
      return mark !== null && (yield* fileSystem.exists(mark)) ? mark : null;
    },
    (effect, worktreePath) =>
      effect.pipe(
        Effect.mapError((cause) => new WorktreeSetupHandoffError({ worktreePath, cause })),
      ),
  );
  const deferSubmodules = (worktreePath: string, mark: string) =>
    retirePendingSubmodules(fileSystem, path, worktreePath, mark);

  const resolveRecreateBase = Effect.fn("restoreMissingWorktree.resolveRecreateBase")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    // Recovery can follow an external checkout, before the status cache expires.
    yield* gitWorkflow.invalidateLocalStatus(cwd);
    const { refName: currentBranch } = yield* gitWorkflow.localStatus({ cwd });
    if (currentBranch !== null) {
      const refName = `refs/heads/${currentBranch}`;
      return { refName, baseRefName: refName };
    }
    const remoteHead = `refs/remotes/${remoteName}/HEAD`;
    if (remoteName !== null && (yield* gitWorkflow.hasCommit({ cwd, refName: remoteHead }))) {
      const { commitSha } = yield* gitWorkflow.resolveRemoteTrackingCommit({
        cwd,
        refName: "HEAD",
        fallbackRemoteName: remoteName,
      });
      // Start from the commit so the thread branch does not track the default branch.
      return { refName: commitSha, baseRefName: remoteHead };
    }
    if (yield* gitWorkflow.hasCommit({ cwd, refName: "HEAD" })) {
      return { refName: "HEAD", baseRefName: undefined };
    }
    return null;
  });

  const addCheckout = Effect.fn("restoreMissingWorktree.addCheckout")(function* (
    input: { readonly cwd: string; readonly worktreePath: string; readonly branch: string },
    createWorktreeOptions: GitVcsDriver.CreateWorktreeOptions,
  ) {
    const { cwd, worktreePath, branch } = input;
    if (createWorktreeOptions.resumeRegistration) {
      yield* gitWorkflow.createWorktree(
        { cwd, refName: branch, path: worktreePath },
        createWorktreeOptions,
      );
      return;
    }
    yield* gitWorkflow.pruneWorktrees({ cwd });
    const localBranchNames = yield* gitWorkflow.listLocalBranchNames(cwd);
    if (localBranchNames.includes(branch)) {
      yield* gitWorkflow.createWorktree(
        { cwd, refName: branch, path: worktreePath },
        createWorktreeOptions,
      );
      return;
    }
    const remoteName = yield* gitWorkflow
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    // Push keeps the tracking ref current, so recovery reads it without fetching.
    const pushedRef = yield* gitWorkflow.resolvePublishedBranchRef(cwd, branch);
    if (pushedRef !== null) {
      yield* gitWorkflow.createWorktree(
        { cwd, refName: pushedRef, newRefName: branch, path: worktreePath },
        createWorktreeOptions,
      );
      return;
    }
    const base = yield* resolveRecreateBase(cwd, remoteName);
    if (base === null) {
      return yield* new WorktreeRecreateNoBaseError({ worktreePath, branch });
    }
    yield* gitWorkflow.createWorktree(
      {
        cwd,
        refName: base.refName,
        newRefName: branch,
        ...(base.baseRefName === undefined ? {} : { baseRefName: base.baseRefName }),
        path: worktreePath,
      },
      createWorktreeOptions,
    );
  });
  const recreateMissingWorktree = Effect.fn("restoreMissingWorktree.recreate")(function* (
    input: Parameters<typeof addCheckout>[0],
    onRegistrationVerified?: GitVcsDriver.CreateWorktreeProgress["onRegistrationVerified"],
    recordSetup = false,
  ) {
    const resumeRegistration = onRegistrationVerified !== undefined;
    let mark: string | null = null;
    let deferred = false;
    let claimedKey: string | undefined;
    const handoff = () =>
      markSetupPending(
        input.worktreePath,
        claimedKey === undefined
          ? null
          : {
              checkout: input.worktreePath,
              key: claimedKey,
              roots: [],
              claim: mark === null ? "memory" : "git",
            },
      );
    yield* addCheckout(input, {
      resumeRegistration,
      progress: {
        ...(onRegistrationVerified ? { onRegistrationVerified } : {}),
        onSubmodulesFinished: ({ ok }) =>
          Effect.sync(() => {
            deferred = !ok;
          }),
        onWorktreeClaimed: (worktreePath) =>
          recordPendingSubmodules(worktreePath, (key) => {
            claimedKey = key;
          }).pipe(
            Effect.map((pending) => {
              mark = pending;
            }),
            Effect.ignore({ log: true }),
          ),
      },
    }).pipe(
      // Never reconstruct a missing claim from a later occupant of this path.
      // An unfinished registration can still be verified by the resume path.
      Effect.onError(() =>
        Effect.gen(function* () {
          if (!recordSetup || mark !== null) return;
          const { worktreePath } = input;
          if (!(yield* fileSystem.exists(path.join(worktreePath, ".git")))) return;
          if (yield* unfinishedCheckout(fileSystem, path, worktreePath)) return;
          yield* handoff();
        }).pipe(Effect.ignore({ log: true })),
      ),
    );
    // Keep the Git-admin recovery marker until setup is recorded, including
    // when writing server state fails before it can create a marker.
    if (recordSetup) yield* handoff();
    if (mark !== null) {
      if (deferred) yield* deferSubmodules(input.worktreePath, mark);
      else yield* fileSystem.remove(mark, { force: true });
    }
  });

  const resumeRegistration = Effect.fn("restoreMissingWorktree.resumeRegistration")(function* (
    input: Parameters<typeof addCheckout>[0],
    setupPath: string,
    roots: ReadonlyArray<string> = [],
  ) {
    const { worktreePath, branch } = input;
    const incomplete = (cause?: unknown) =>
      new WorktreeRecreateError({ worktreePath, branch, incomplete: true, cause });
    const registration = yield* checkoutIdentity(fileSystem, path, worktreePath).pipe(
      Effect.mapError(incomplete),
    );
    // Only the driver can authenticate the repository, registration and branch.
    // It reports a match even when a lock or partial files require manual work.
    let handoffError: WorktreeSetupHandoffError | undefined;
    const resumed = yield* recreateMissingWorktree(input, (checkout) =>
      markSetupPending(setupPath, { checkout, key: registration.key, roots }).pipe(
        Effect.mapError((error) => {
          // Leave the registration incomplete when there is no durable handoff.
          handoffError = error;
          return new GitCommandError({
            operation: "GitVcsDriver.createWorktree.resume",
            cwd: worktreePath,
            command: "git checkout",
            detail: "Unable to record setup before checkout.",
            cause: error,
          });
        }),
      ),
    ).pipe(Effect.result);
    if (handoffError) return yield* handoffError;
    if (resumed._tag === "Failure") return yield* incomplete(resumed.failure);
    if (yield* unfinishedCheckout(fileSystem, path, worktreePath))
      return yield* incomplete("Missing linked worktree index");
  });

  return Effect.fn("restoreMissingWorktree")(
    function* (thread: WorktreeThread) {
      const { worktreePath, branch } = thread;
      if (worktreePath === null) return;
      if (branch === null) return yield* recreateScratchFolder(thread, worktreePath);
      // A task folder can miss one repository's worktree while the thread's own folder is there.
      const taskFolder = yield* taskFolders
        .find(worktreePath)
        .pipe(Effect.mapError((cause) => new WorktreeSetupHandoffError({ worktreePath, cause })));
      if (taskFolder !== null) {
        return yield* taskFolders
          .restore({
            taskFolder,
            branch,
            projectCommands: TaskFolders.projectCommandsForLink(thread.linkOrigin),
            recreate: (checkout) =>
              Effect.logWarning("recreating missing worktree", {
                threadId: thread.id,
                worktreePath: checkout.worktreePath,
                branch,
              }).pipe(
                Effect.andThen(isLeftoverFolder(checkout.worktreePath)),
                Effect.flatMap((leftover) =>
                  leftover ? clearLeftovers(checkout.worktreePath) : Effect.void,
                ),
                Effect.andThen(
                  recreateMissingWorktree({
                    cwd: checkout.repositoryPath,
                    worktreePath: checkout.worktreePath,
                    branch,
                  }),
                ),
                Effect.mapError((cause) =>
                  cause._tag === "WorktreeRecreateNoBaseError"
                    ? cause
                    : new WorktreeRecreateError({
                        worktreePath: checkout.worktreePath,
                        branch,
                        cause,
                      }),
                ),
              ),
          })
          .pipe(
            // Restore can prune ignored repositories that became ordinary clones.
            // Verify and record only the members retained by this restore.
            Effect.andThen(() => taskFolders.find(worktreePath)),
            Effect.flatMap((retained) => {
              if (retained === null)
                return Effect.fail(new WorktreeSetupHandoffError({ worktreePath }));
              return Effect.forEach(
                [
                  ...(retained.projectIsWorktree
                    ? [{ cwd: retained.projectRoot, worktreePath: retained.projectPath }]
                    : []),
                  ...retained.repositories.map((repository) => ({
                    cwd: repository.repositoryPath,
                    worktreePath: repository.worktreePath,
                  })),
                ],
                (checkout) =>
                  Effect.gen(function* () {
                    const mark = yield* findPendingSubmodules(checkout.worktreePath);
                    if (mark !== null) {
                      const original = yield* fileSystem.readFileString(mark);
                      const current = yield* checkoutIdentity(
                        fileSystem,
                        path,
                        checkout.worktreePath,
                      );
                      if (original !== current.key)
                        return yield* markSetupPending(worktreePath, null);
                    }
                    if (yield* unfinishedCheckout(fileSystem, path, checkout.worktreePath))
                      yield* resumeRegistration(
                        { ...checkout, branch },
                        worktreePath,
                        retained.repositories.map((repo) => repo.worktreePath),
                      );
                    if (mark !== null) yield* deferSubmodules(checkout.worktreePath, mark);
                  }),
                { discard: true },
              );
            }),
            Effect.mapError((cause) =>
              cause._tag === "WorktreeRecreateError" ||
              cause._tag === "WorktreeSetupHandoffError" ||
              cause._tag === "WorktreeRecreateNoBaseError" ||
              cause._tag === "TaskFolderCheckoutBlockedError"
                ? cause
                : new WorktreeRecreateError({ worktreePath, branch, cause }),
            ),
          );
      }
      const exists = yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true));
      const leftover = exists && (yield* isLeftoverFolder(worktreePath));
      if (!(yield* isManagedWorktreePath(worktreePath))) return;
      const unfinished =
        exists && !leftover && (yield* unfinishedCheckout(fileSystem, path, worktreePath));
      const pending = exists && !leftover ? yield* findPendingSubmodules(worktreePath) : null;
      if (exists && !leftover && !unfinished && !pending) return;
      if (pending) {
        // Old Git-admin markers recorded no identity. Keep their setup
        // obligation, but require manual verification before another turn.
        const failed = (cause: unknown) => new WorktreeSetupHandoffError({ worktreePath, cause });
        const original = yield* fileSystem.readFileString(pending).pipe(Effect.mapError(failed));
        const current = yield* checkoutIdentity(fileSystem, path, worktreePath).pipe(
          Effect.mapError(failed),
        );
        if (original !== current.key) return yield* markSetupPending(worktreePath, null);
        if (!unfinished) {
          yield* markSetupPending(worktreePath, {
            checkout: worktreePath,
            key: original,
            roots: [],
          });
          yield* deferSubmodules(worktreePath, pending).pipe(Effect.mapError(failed));
          return;
        }
      }
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      if (project === undefined) {
        if (unfinished)
          return yield* new WorktreeRecreateError({
            worktreePath,
            branch,
            incomplete: true,
            cause: "Missing project",
          });
        return;
      }
      if (unfinished) {
        yield* resumeRegistration(
          { cwd: project.workspaceRoot, worktreePath, branch },
          worktreePath,
        );
        // The verification callback already recorded setup for this registration.
        // An older Git reminder could have survived an interrupted checkout.
        if (pending)
          yield* deferSubmodules(worktreePath, pending).pipe(
            Effect.mapError((cause) => new WorktreeSetupHandoffError({ worktreePath, cause })),
          );
        return;
      }
      yield* Effect.logWarning("recreating missing worktree", {
        threadId: thread.id,
        worktreePath,
        branch,
      });
      yield* (leftover ? clearLeftovers(worktreePath) : Effect.void).pipe(
        Effect.andThen(
          recreateMissingWorktree(
            { cwd: project.workspaceRoot, worktreePath, branch },
            undefined,
            true,
          ),
        ),
        Effect.mapError((cause) =>
          cause._tag === "WorktreeRecreateNoBaseError" || cause._tag === "WorktreeSetupHandoffError"
            ? cause
            : new WorktreeRecreateError({ worktreePath, branch, cause }),
        ),
      );
      return { project, worktreePath };
    },
    Effect.provideService(PreparingThread, true),
  );
});

type RestoreError =
  | WorktreeRecreateError
  | WorktreeRecreateNoBaseError
  | WorktreeSetupHandoffError
  | TaskFolders.TaskFolderCheckoutBlockedError;

export class ThreadWorktreeRestore extends Context.Service<
  ThreadWorktreeRestore,
  {
    readonly restore: (thread: WorktreeThread) => Effect.Effect<void, RestoreError>;
    /** `restore` for a caller already holding the worktree's workspace lease. */
    readonly restoreLeased: (thread: WorktreeThread) => Effect.Effect<void, RestoreError>;
    /** A null claim records a manual blocker and can never authorize setup. */
    readonly markSetupPending: (
      worktreePath: string,
      verified: SetupRegistration | null,
    ) => Effect.Effect<void, WorktreeSetupHandoffError>;
    /** A checkout this service recreated whose setup has not succeeded yet. */
    readonly pendingSetup: (
      thread: Pick<WorktreeThread, "projectId" | "worktreePath">,
    ) => Effect.Effect<RecreatedWorktree | undefined, WorktreeSetupHandoffError>;
    readonly setupDone: (
      worktreePath: string,
    ) => Effect.Effect<void, PlatformError.PlatformError | WorktreeSetupHandoffError>;
    /**
     * Runs `setup` only while no other setup for the checkout runs and it is still pending, so
     * threads sharing it run it once. Never run setup from a path-only record.
     */
    readonly runSetupOnce: <A, E, R>(
      worktreePath: string,
      setup: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A | undefined, E | WorktreeSetupHandoffError, R>;
  }
>()("t3/workspace/restoreMissingWorktree/ThreadWorktreeRestore") {}

// Turn start restores under the same lease, so concurrent restores see each other's worktree.
export const layerThreadWorktreeRestore = Layer.effect(
  ThreadWorktreeRestore,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projects = yield* ProjectService.ProjectService;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    // Sends and terminals restore before dispatch, so turn start finds the checkout present and
    // runs setup from this marker. It lives on disk, is keyed by checkout and is cleared only
    // once setup succeeds, so a failed, stopped or restarted setup runs again on the next turn.
    const pendingSetupDir = path.join(stateDir, "pending-worktree-setup");
    const digest = yield* Digest.Digest;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const hash = (value: string) =>
      digest.digest(Digest.sha256, new TextEncoder().encode(value)).pipe(Effect.map(Hex.encode));
    const setupRunning = new Map<string, string>();
    // Shared by restore and turn start. If both stores are unavailable, retry
    // using the identity seen at claim, never a later occupant of this path.
    const unpublished = new Map<string, SetupRegistration | null>();
    // Legacy path-only markers and interrupted captures are blockers only.
    // Never use them to approve setup for whoever happens to occupy the path.
    const unboundMarker = (worktreePath: string) =>
      hash(path.resolve(worktreePath)).pipe(Effect.map((key) => path.join(pendingSetupDir, key)));
    const failHandoff = (worktreePath: string) => (cause: unknown) =>
      isWorktreeSetupHandoffError(cause)
        ? cause
        : new WorktreeSetupHandoffError({ worktreePath, cause });
    const registration = Effect.fnUntraced(function* (root: string) {
      const entry = yield* checkoutIdentity(fileSystem, path, root);
      return {
        ...entry,
        root,
        id: yield* hash(entry.key),
        marker: path.join(pendingSetupDir, "registration-" + (yield* hash(entry.physicalKey))),
      };
    });
    const manualHandoff = Effect.fnUntraced(function* (worktreePath: string, marker: string) {
      // A prior server may have shown this manual instruction already. Do not
      // revive an older automatic setup when the operator clears the marker.
      if (setupRunning.has(path.resolve(worktreePath)))
        return yield* new WorktreeSetupHandoffError({ worktreePath });
      const primary = yield* registration(worktreePath);
      const automatic = primary.marker;
      // Keep the manual decision durable even if a branch or member is
      // restored after the operator has been prompted.
      const blocker = yield* unboundMarker(worktreePath);
      if (automatic === marker) yield* fileSystem.rename(marker, blocker);
      else if (marker !== blocker) return yield* new WorktreeSetupHandoffError({ worktreePath });
      else if (yield* fileSystem.exists(automatic)) yield* fileSystem.remove(automatic);
      // The blocker belongs to the task. Retire every retained member's
      // reminder only after the blocker exists, so clearing it is sufficient.
      const task = yield* taskFolders.find(worktreePath);
      const roots = new Set([
        worktreePath,
        ...(task?.projectIsWorktree ? [task.projectPath] : []),
        ...(task?.repositories.map((repo) => repo.worktreePath) ?? []),
      ]);
      for (const root of roots) {
        const pending = yield* pendingSubmodulesMark(fileSystem, path, root);
        if (pending !== null && (yield* fileSystem.exists(pending)))
          yield* retirePendingSubmodules(fileSystem, path, root, pending);
      }
      // If retirement fails, report a retryable error instead of prompting
      // manual action while a competing setup could still run.
      unpublished.delete(path.resolve(worktreePath));
      return yield* new WorktreeSetupHandoffError({ worktreePath, marker: blocker });
    });
    const requireBound = Effect.fnUntraced(function* (worktreePath: string) {
      const marker = yield* unboundMarker(worktreePath);
      if (yield* fileSystem.exists(marker)) return yield* manualHandoff(worktreePath, marker);
      return marker;
    });
    const markSetupPending: ThreadWorktreeRestore["Service"]["markSetupPending"] = Effect.fn(
      "ThreadWorktreeRestore.markSetupPending",
    )(
      function* (worktreePath: string, verified: SetupRegistration | null) {
        if (!verified || verified.claim === "memory")
          unpublished.set(path.resolve(worktreePath), verified);
        yield* fileSystem.makeDirectory(pendingSetupDir, { recursive: true });
        const barrier = yield* requireBound(worktreePath);
        // A new checkout already exists. Guard against losing setup if identity
        // capture fails. Resumption is still reversible here and can retry before
        // checkout, so reuse a verified record before creating another barrier.
        const begin = fileSystem.writeFileString(barrier, "", { flag: "wx" });
        const fresh = !verified || verified.claim !== undefined;
        if (fresh) yield* begin;
        if (!verified) return yield* new WorktreeSetupHandoffError({ worktreePath });
        const roots = new Set([worktreePath, ...verified.roots]);
        const entries = yield* Effect.forEach([...roots], registration);
        const claimed = entries.find(({ root }) => root === verified.checkout);
        if (claimed?.key !== verified.key) {
          if (!fresh && claimed && verified.key.startsWith(claimed.physicalKey + "\0"))
            yield* begin;
          return yield* new WorktreeSetupHandoffError({ worktreePath });
        }
        const primary = entries[0]!;
        const marker = primary.marker;
        const ids = entries.map(({ id }) => id);
        if (yield* fileSystem.exists(marker)) {
          const saved = (yield* fileSystem.readFileString(marker)).split("\n");
          if (saved[0] !== primary.id || !saved.every((id) => ids.includes(id)))
            return yield* manualHandoff(worktreePath, fresh ? barrier : marker);
          if (ids.every((id) => saved.includes(id))) {
            if (fresh) yield* fileSystem.remove(barrier);
            return;
          }
        }
        if (!fresh) yield* begin;
        yield* fileSystem.writeFileString(barrier, ids.join("\n"));
        yield* fileSystem.rename(barrier, marker);
      },
      (effect, worktreePath) =>
        effect.pipe(
          Effect.tap(() => Effect.sync(() => unpublished.delete(path.resolve(worktreePath)))),
          Effect.tapError(() => requireBound(worktreePath)),
          Effect.mapError(failHandoff(worktreePath)),
          Effect.uninterruptible,
        ),
    );
    const setupMarker = Effect.fn("ThreadWorktreeRestore.setupMarker")(
      function* (worktreePath: string) {
        yield* requireBound(worktreePath);
        // Missing workspaces are handled by restore. An unrelated thread without
        // a checkout has no setup to claim.
        const primary = yield* registration(worktreePath).pipe(
          Effect.catchReason("PlatformError", "NotFound", () =>
            fileSystem
              .exists(worktreePath)
              .pipe(
                Effect.flatMap((exists) =>
                  exists
                    ? Effect.fail(new WorktreeSetupHandoffError({ worktreePath }))
                    : Effect.undefined,
                ),
              ),
          ),
        );
        if (!primary || !primary.ready) return undefined;
        const retry = unpublished.get(path.resolve(worktreePath));
        if (
          retry === null ||
          (retry && (retry.key === primary.key || retry.key.startsWith(primary.physicalKey + "\0")))
        )
          yield* markSetupPending(worktreePath, retry);
        const marker = primary.marker;
        if (!(yield* fileSystem.exists(marker))) return undefined;
        const expected = (yield* fileSystem.readFileString(marker)).split("\n");
        if (expected[0] !== primary.id || expected.some((id) => !/^[0-9a-f]{64}$/.test(id)))
          return yield* manualHandoff(worktreePath, marker);
        // Adding a repository under the lease must not drop setup owed by the
        // original registrations. Removed or replaced checkouts cannot inherit it.
        const task = yield* taskFolders.find(worktreePath);
        const current = new Set([primary.id]);
        for (const repo of task?.repositories ?? []) {
          const child = yield* registration(repo.worktreePath);
          if (!child.ready) return undefined;
          current.add(child.id);
        }
        if (!expected.every((id) => current.has(id)))
          return yield* manualHandoff(worktreePath, marker);
        return marker;
      },
      (effect, worktreePath) => effect.pipe(Effect.mapError(failHandoff(worktreePath))),
    );
    const restore = yield* makeRestoreMissingWorktree(markSetupPending);
    const restoreLeased = Effect.fn("ThreadWorktreeRestore.restoreLeased")(
      function* (thread: WorktreeThread) {
        yield* restore(thread);
        if (thread.worktreePath && unpublished.has(path.resolve(thread.worktreePath)))
          yield* setupMarker(thread.worktreePath);
      },
      // A cancelled request must not leave a recreated checkout without its pending setup.
      Effect.uninterruptible,
    );
    return {
      restore: Effect.fn("ThreadWorktreeRestore.restore")((thread: WorktreeThread) =>
        thread.worktreePath === null
          ? restoreLeased(thread)
          : withWorkspaceLease(path.resolve(thread.worktreePath), restoreLeased(thread)),
      ),
      restoreLeased,
      markSetupPending,
      pendingSetup: Effect.fn("ThreadWorktreeRestore.pendingSetup")(function* ({
        projectId,
        worktreePath,
      }: Pick<WorktreeThread, "projectId" | "worktreePath">) {
        if (worktreePath === null || setupRunning.has(path.resolve(worktreePath))) return undefined;
        if (!(yield* setupMarker(worktreePath))) return undefined;
        // A failed lookup leaves the marker, so setup runs on the next turn.
        const project = yield* projects
          .getById(projectId)
          .pipe(Effect.mapError(failHandoff(worktreePath)));
        if (Option.isNone(project)) return yield* new WorktreeSetupHandoffError({ worktreePath });
        return { project: project.value, worktreePath };
      }),
      // A marker left behind would rerun setup on the retried start, so this fails instead.
      setupDone: Effect.fn("ThreadWorktreeRestore.setupDone")(function* (worktreePath: string) {
        const marker =
          setupRunning.get(path.resolve(worktreePath)) ?? (yield* setupMarker(worktreePath));
        if (marker) {
          yield* fileSystem.remove(marker, { force: true });
        }
      }),
      runSetupOnce: Effect.fn("ThreadWorktreeRestore.runSetupOnce")(function* <A, E, R>(
        worktreePath: string,
        setup: Effect.Effect<A, E, R>,
      ) {
        const key = path.resolve(worktreePath);
        // Recheck identity after releasing the workspace lease, even for a
        // checkout recreated by this request.
        const marker = yield* setupMarker(worktreePath);
        if (!marker) return undefined;
        return yield* Effect.acquireUseRelease(
          Effect.sync(() => !setupRunning.has(key) && setupRunning.set(key, marker).has(key)),
          (claimed): Effect.Effect<A | undefined, E | WorktreeSetupHandoffError, R> =>
            !claimed
              ? Effect.undefined
              : Effect.flatMap(setupMarker(worktreePath), (pending) =>
                  pending === marker ? setup : Effect.undefined,
                ),
          (claimed) => Effect.sync(() => claimed && setupRunning.delete(key)),
        );
      }),
    };
  }),
);

// Worktree setup uses terminals, so recovery must stay outside TerminalManager.
export const makePrepareTerminalLaunch = Effect.fn(
  "restoreMissingWorktree.makePrepareTerminalLaunch",
)(function* <LookupError>(
  getThreadShell: (threadId: ThreadId) => Effect.Effect<WorktreeThread | null, LookupError>,
) {
  const path = yield* Path.Path;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const worktreeRestore = yield* ThreadWorktreeRestore;
  const fileSystem = yield* FileSystem.FileSystem;
  return Effect.fn("restoreMissingWorktree.prepareTerminalLaunch")(function <
    Input extends {
      readonly threadId: string;
      readonly cwd?: string | undefined;
      readonly worktreePath?: string | null | undefined;
    },
  >(input: Input) {
    if (!input.cwd) return Effect.succeed({ input, recover: TerminalCwdRecovery.defaultValue() });
    const cwd = input.cwd;
    const unavailable = (cause: unknown) => new TerminalCwdStatError({ cwd, cause });
    const realPath = (target: string) =>
      fileSystem.realPath(target).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
        Effect.mapError(unavailable),
      );
    const recover = Effect.gen(function* () {
      const thread = yield* getThreadShell(ThreadId.make(input.threadId)).pipe(
        Effect.mapError(unavailable),
      );
      const worktreePath = thread?.worktreePath ?? null;
      if (thread === null || worktreePath === null) return undefined;
      // Resolve the original path before interpreting ".." after a symlink.
      // Keep that directory for the launch, including while waiting for the lease.
      const actualCwd = yield* realPath(cwd);
      const launchCwd = actualCwd ?? cwd;
      const selectedCheckouts = Effect.fnUntraced(function* (actual: string | undefined) {
        const target = actual ?? path.resolve(cwd);
        // The primary checkout and its siblings can all lie outside the requested
        // directory. An error resolving an unrelated alias should not block it.
        const resolveRoot = (candidate: string) => {
          if (!actual) return Effect.succeed(candidate);
          const matches =
            isWithinRoot(path, target, candidate) || isWithinRoot(path, cwd, candidate);
          return realPath(candidate).pipe(
            Effect.catch((error) => (matches ? Effect.fail(error) : Effect.undefined)),
            Effect.map((resolved) => resolved ?? candidate),
          );
        };
        const root = yield* resolveRoot(worktreePath);
        if (target === root) return [worktreePath];
        const selected = isWithinRoot(path, target, root) ? [worktreePath] : [];
        if (thread.branch === null) return selected;
        const folder = yield* taskFolders.find(worktreePath).pipe(Effect.mapError(unavailable));
        for (const repo of folder?.repositories ?? []) {
          const candidate = repo.worktreePath;
          if (isWithinRoot(path, target, yield* resolveRoot(candidate))) selected.push(candidate);
        }
        return selected;
      });
      if (!(yield* selectedCheckouts(actualCwd)).length) return { cwd: launchCwd };
      const readyCwd = Effect.gen(function* () {
        const actual = yield* realPath(launchCwd);
        if (!actual) return yield* unavailable("Terminal workspace disappeared during launch");
        const selected = yield* selectedCheckouts(actual);
        if (!selected.length) return yield* unavailable("Terminal workspace changed during launch");
        if (thread.branch !== null) {
          for (const checkout of selected) {
            if (yield* unfinishedCheckout(fileSystem, path, checkout)) return undefined;
          }
        }
        return actual;
      });
      return {
        cwd: launchCwd,
        workspace: {
          worktreePath,
          ensureReady: Effect.gen(function* () {
            const ready = yield* readyCwd;
            if (ready) return ready;
            yield* worktreeRestore.restoreLeased(thread).pipe(Effect.mapError(unavailable));
            return (yield* readyCwd) ?? (yield* unavailable("Incomplete worktree checkout"));
          }),
          onMissing: (error: TerminalCwdNotFoundError) =>
            worktreeRestore.restoreLeased(thread).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("failed to recreate missing worktree", {
                  threadId: thread.id,
                  worktreePath,
                  cause,
                }).pipe(
                  Effect.andThen(
                    Effect.fail(
                      cause._tag === "WorktreeSetupHandoffError" ||
                        (cause._tag === "WorktreeRecreateError" && cause.incomplete)
                        ? unavailable(cause)
                        : error,
                    ),
                  ),
                ),
              ),
            ),
        },
      };
    });
    return Effect.succeed({ input, recover });
  });
});
