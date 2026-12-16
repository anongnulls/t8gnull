import * as Schema from "effect/Schema";

import { GitRefName, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Uses the managed worktree folder; handoff detaches the provider, ending this turn and resuming there next run. */
export const WorktreeMcpHandoffInput = Schema.Struct({
  branch: GitRefName,
  baseRef: Schema.optional(
    GitRefName.annotate({
      description: "Default: checked-out branch.",
    }),
  ),
  startFromOrigin: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "True: fetch, start from the remote ref; check `startedFromOrigin`. Default: server setting.",
    }),
  ),
  runSetupScript: Schema.optional(
    Schema.Boolean.annotate({
      description: "Enabled by default. Skipped if submodule preparation is deferred.",
    }),
  ),
  continuationPrompt: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)).annotate({
      description:
        "Work to resume in the worktree next turn. The thread waits if omitted or submodule preparation is deferred.",
    }),
  ),
});
export type WorktreeMcpHandoffInput = typeof WorktreeMcpHandoffInput.Type;

export const WorktreeMcpSetupScriptStatus = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("started"),
    scriptName: TrimmedNonEmptyString,
    terminalId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    status: Schema.Literal("no-script"),
  }),
  Schema.Struct({
    status: Schema.Literal("skipped"),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    detail: Schema.String,
  }),
]);
export type WorktreeMcpSetupScriptStatus = typeof WorktreeMcpSetupScriptStatus.Type;

export const WorktreeMcpContinuationStatus = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("scheduled"),
    delivery: Schema.Literals(["started", "queued", "steered", "restarted"]),
  }),
  Schema.Struct({
    status: Schema.Literal("skipped"),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    detail: Schema.String,
  }),
]);
export type WorktreeMcpContinuationStatus = typeof WorktreeMcpContinuationStatus.Type;

export const WorktreeMcpHandoffResult = Schema.Struct({
  worktreePath: TrimmedNonEmptyString,
  branch: GitRefName,
  baseRef: GitRefName,
  startedFromOrigin: Schema.Boolean,
  submodulesDeferred: Schema.Boolean.annotate({
    description:
      "True if any checkout deferred submodule preparation. Setup and automatic continuation were skipped.",
  }),
  setupScript: WorktreeMcpSetupScriptStatus,
  continuation: WorktreeMcpContinuationStatus,
  note: Schema.String,
});
export type WorktreeMcpHandoffResult = typeof WorktreeMcpHandoffResult.Type;

/** Historical disposition only. This contains no message and never schedules a turn. */
export const WorktreeHandoffContinuation = Schema.Literals([
  "not-requested",
  "scheduled",
  "skipped-submodules",
]);

/** A snapshot of why setup did not run at handoff, never a permission or a pending task. */
export const WorktreeHandoffPreparation = Schema.Union([
  Schema.Struct({ submodulesDeferred: Schema.Literal(false) }),
  Schema.Struct({
    submodulesDeferred: Schema.Literal(true),
    setup: Schema.Literals(["withheld", "opted-out", "restricted", "no-script", "unknown"]),
  }),
]);

export const WorktreeMcpStatusResult = Schema.Struct({
  handoffPreparation: Schema.optional(
    WorktreeHandoffPreparation.annotate({
      description:
        "Historical submodule deferral at handoff. If setup was withheld, ask the operator to verify whether manual setup is still needed and authorized. This neither grants permission nor tracks completion. Absent for older or non-handoff bindings.",
    }),
  ),
  attached: Schema.Boolean,
  handoffContinuation: Schema.optional(
    WorktreeHandoffContinuation.annotate({
      description:
        "Continuation decision at handoff for this binding. Absent for older or non-handoff bindings. Scheduled does not imply completion.",
    }),
  ),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  branch: Schema.NullOr(GitRefName),
  projectWorkspaceRoot: TrimmedNonEmptyString,
  defaultStartFromOrigin: Schema.Boolean.annotate({
    description: "`startFromOrigin` default for `t3_worktree_handoff`.",
  }),
});
export type WorktreeMcpStatusResult = typeof WorktreeMcpStatusResult.Type;

export class WorktreeMcpFailure extends Schema.TaggedError<WorktreeMcpFailure>()(
  "WorktreeMcpFailure",
  {
    code: Schema.Literals([
      "capability_denied",
      "thread_not_found",
      "project_not_found",
      "already_in_worktree",
      "handoff_in_progress",
      "invalid_request",
      "operation_failed",
      "thread_credential_required",
    ]),
    message: Schema.String,
  },
) {}
