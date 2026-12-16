import { type ProjectId, T3_PROJECT_FILE_NAME } from "@t3tools/contracts";
import {
  hasProjectSettingsOverrides,
  resolveProjectFileBackedSetting,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { countGitlinks } from "../vcs/gitlinkCount.ts";
import { PreparingThread } from "../vcs/threadCheckout.ts";
import { isWithinRoot } from "./KnownWorkspaces.ts";

/** A standalone thread knows its project. Task members use their own repository paths. */
export type SubmoduleSettingsSource =
  | string
  | { readonly projectId: ProjectId; readonly allowUnborn?: true };

export const makeCheckSubmodules = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;

  // Inspect the committed settings even when sparse patterns omit the files.
  // Never run an update or move a checkout while checking readiness.
  return Effect.fn("TaskFolders.checkSubmodules")(
    function* (worktreePath: string, source: SubmoduleSettingsSource = worktreePath) {
      const root = yield* fileSystem.realPath(worktreePath);
      const pending: Array<{ cwd: string; revision?: string }> = [{ cwd: root }];
      let recursive = true;
      // Inspect every checkout with its own guarded Git configuration. Recursive Git helpers
      // could enter a child repository without applying that repository's preparation policy.
      while (pending.length > 0) {
        const { cwd, revision } = pending.pop()!;
        const gitDir = path.join(cwd, ".git");
        if (!(yield* fileSystem.exists(gitDir))) return false;
        const read = (...args: string[]) =>
          gitDriver
            .execute({ operation: "TaskFolders.checkSubmodules", cwd, args })
            .pipe(Effect.map((result) => (result.stdoutTruncated ? null : result.stdout)));
        // A scratch thread can run git init before its first commit, with or
        // without staged files. Never apply this exception to a gitfile, a
        // task member or an unpopulated submodule.
        if (
          cwd === root &&
          typeof source !== "string" &&
          source.allowUnborn &&
          (yield* fileSystem.lstat(gitDir)).type === "Directory"
        ) {
          // Resolve the ref without peeling. A ref to a missing object still
          // has an ID and must fail the committed-tree check below.
          const head = yield* gitDriver.execute({
            operation: "TaskFolders.checkSubmodules",
            cwd,
            args: ["--git-dir=.git", "rev-parse", "--verify", "--quiet", "HEAD"],
            allowNonZeroExit: true,
          });
          if (head.exitCode !== 0) {
            if (head.exitCode !== 1 || head.stdout || head.stderr) return false;
            const separate = yield* fileSystem.lstat(path.join(gitDir, "commondir")).pipe(
              Effect.as(true),
              Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
            );
            if (separate) return false;
            const target = yield* read("--git-dir=.git", "symbolic-ref", "--quiet", "HEAD");
            return target?.startsWith("refs/heads/") === true;
          }
        }
        // Verify even the last level of a non-recursive checkout. A populated
        // repository at another commit does not satisfy its parent's gitlink.
        if (
          revision !== undefined &&
          (yield* read("--git-dir=.git", "rev-parse", "--verify", "HEAD"))?.trimEnd() !== revision
        )
          return false;
        // A stopped clone can already have the right HEAD but still lack its index and files.
        const index = (yield* read("rev-parse", "--git-path", "index"))?.trimEnd();
        if (!index || (yield* fileSystem.stat(path.resolve(cwd, index))).type !== "File")
          return false;
        const files = (yield* read(
          "ls-tree",
          "-z",
          "--name-only",
          "HEAD^{commit}",
          "--",
          ".gitmodules",
          T3_PROJECT_FILE_NAME,
        ))?.split("\0");
        if (!files) return false;
        if (!recursive) continue;
        if (cwd === root) {
          const current = yield* settings.getSettings;
          let projectId: ProjectId | null = null;
          if (typeof source !== "string") projectId = source.projectId;
          else if (hasProjectSettingsOverrides(current)) {
            const project = yield* projects.findActiveByWorkspaceRoot(source);
            projectId = Option.getOrNull(project)?.projectId ?? null;
          }
          const setting = resolveProjectSettings(current, projectId).settings.worktreeSubmodules;
          const config =
            setting === null && files.includes(T3_PROJECT_FILE_NAME)
              ? yield* read("show", `HEAD:${T3_PROJECT_FILE_NAME}`)
              : "";
          if (config === null) return false;
          const { value: mode } = resolveProjectFileBackedSetting(
            "worktreeSubmodules",
            setting,
            config ? parseT3ProjectFile(config) : null,
          );
          if (mode === "none") return true;
          recursive = mode === "recursive";
        }

        // Enumerate HEAD independently of .gitmodules. A missing mapping cannot
        // turn an unavailable dependency into a checkout ready for setup.
        const expected = yield* countGitlinks(gitDriver.execute, cwd);
        if (expected === null) return false;
        if (expected === 0) continue;
        if (!files.includes(".gitmodules")) return false;
        const modules = yield* read(
          "config",
          "--no-includes",
          "-z",
          "--blob",
          "HEAD:.gitmodules",
          "--list",
        );
        if (modules === null) return false;
        const paths = modules.split("\0").flatMap((record) => {
          const newline = record.indexOf("\n");
          return newline > 0 && /^submodule\..+\.path$/i.test(record.slice(0, newline))
            ? [record.slice(newline + 1)]
            : [];
        });
        if (!paths.length) return false;
        const links = yield* read("--literal-pathspecs", "ls-tree", "-z", "HEAD", "--", ...paths);
        if (links === null) return false;
        // A stale declaration without a gitlink is harmless. Only count distinct,
        // exact matches and reject links out of the parent checkout.
        const mapped = new Set(paths);
        const children = new Map<string, string>();
        for (const entry of links.split("\0")) {
          if (!entry.startsWith("160000 ")) continue;
          const tab = entry.indexOf("\t");
          const [, object] =
            /^160000 commit ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(entry.slice(0, tab)) ?? [];
          const relative = entry.slice(tab + 1);
          if (tab < 0 || !object || !mapped.has(relative)) return false;
          children.set(relative, object);
        }
        if (children.size !== expected) return false;
        for (const [relative, object] of children) {
          const child = path.resolve(cwd, relative);
          if (
            child === cwd ||
            !isWithinRoot(path, child, cwd) ||
            (yield* fileSystem.realPath(child)) !== child
          )
            return false;
          pending.push({ cwd: child, revision: object });
        }
      }
      return true;
    },
    Effect.provideService(PreparingThread, true),
    Effect.orElseSucceed(() => false),
  );
});
