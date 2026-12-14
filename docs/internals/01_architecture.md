# Architecture

t8gnull runs workspace operations on the server that owns the environment. Web and desktop
clients control those operations over authenticated RPC. For a remote project, resolve paths,
credentials and machine state on the remote server.

## Ownership boundaries

- **Server** (`apps/server`) manages provider processes, terminals, Git, checkpoints, durable
  state and project files.
- **Client runtime** (`packages/client-runtime`) shares connection management and domain
  state across web and desktop. Clients supply platform services and UI. See the
  [connection runtime](./09_connection-runtime.md) and [remote environments](./05_remote.md).
- **Contracts** (`packages/contracts`) define typed requests, replies and subscriptions. Check
  authorization for each requested action. See [environment auth](./04_environment-auth.md).
- **Providers** (`packages/provider-*`) translate native protocols into application events.
  Check the adapter's declared capabilities when deciding which actions to offer. See
  [providers](./03_providers.md).

## Settings ownership

Client preferences live in the current client. Environment defaults and project overrides
live on their owning server. Keep an unavailable settings target distinct from every other
environment. **All environments** applies a bulk edit to currently connected servers.
It does not set a default for future connections.

## Durable intent and side effects

The [orchestrator](../../apps/server/src/orchestration-v2/Orchestrator.ts) serializes
commands and decides events from current state. Keep external I/O out of that decision.
[EventSink](../../apps/server/src/orchestration-v2/EventSink.ts) commits events, persisted
projections, command receipts and outbox effects in one database transaction, then notifies
subscribers.

An acknowledgement means the command committed. The
[effect worker](../../apps/server/src/orchestration-v2/EffectWorker.ts) then runs the queued
side effects and feeds results back as commands. During recovery, retire effects that depend
on a lost provider process.

Read current state from the persisted projections. The event log keeps a bounded replay window,
so a replay from the beginning cannot reconstruct the full state. Keep retained events decodable
across upgrades, including during startup.

## Turn completion and checkpoints

A run becomes `completed` when its provider turn ends. Checkpoint capture follows as an
outbox effect on the thread's effect lane. Until that capture commits, readers treat the
missing checkpoint as pending. Command decisions still see the run as `waiting` so steers,
queued turns, rollback and restore line up behind the capture.

Checkpoints use hidden Git refs to keep snapshots off the user's branch. If a provider cannot
roll back its conversation, reject a revert before touching the filesystem.

Clients render the server's persisted settlement state. Follow-up work such as checkpoint
capture, diffs and pull request sync should leave the recorded provider duration unchanged.

## Desktop process isolation

In the Electron client, [DesktopBackendManager](../../apps/desktop/src/backend/DesktopBackendManager.ts)
manages the local server. [DesktopWindow](../../apps/desktop/src/window/DesktopWindow.ts) hosts the UI.
[DesktopUserData](../../apps/desktop/src/app/DesktopUserData.ts) selects the Chromium profile.
The [desktop environment](../../apps/desktop/src/app/DesktopEnvironment.ts) places the
packaged profile in `desktop/t8gnull-v2` under the app home (`T8GNULL_HOME` when set).
Development uses a separate profile.

[Shell discovery](../../apps/desktop/src/shell/DesktopShellEnvironment.ts) can run interactive
login shell startup files when `T8GNULL_IMPORT_SHELL_ENV=1`. Enable it only when you need the
shell's environment and trust those files. On Linux, set `T8GNULL_REGISTER_URL_HANDLER=1`
to opt into [desktop URL registration](../../apps/desktop/src/app/DesktopLinuxUrlHandler.ts).

See the [glossary](./00_glossary.md) for shared terms, the [setup guide](../../README.md)
for build instructions and the [architecture overview](../../ARCHITECTURE.md) for context.
