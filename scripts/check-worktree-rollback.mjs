import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Run with the newer server stopped. Only that server can validate checkouts.
// A path-only blocker would authorize setup under the old server, whereas a
// registration record would be ignored. Neither is safe to carry backwards.
function check(stateDir) {
  if (!NodeFS.lstatSync(NodePath.join(stateDir, "statev2.sqlite")).isFile()) {
    throw new Error("Missing state database");
  }
  const markers = NodePath.join(stateDir, "pending-worktree-setup");
  const directory = NodeFS.lstatSync(markers, { throwIfNoEntry: false });
  if (!directory) return;
  if (!directory.isDirectory()) throw new Error("Invalid marker directory");
  const entries = NodeFS.readdirSync(markers, { withFileTypes: true });
  if (entries.length === 0) return;
  const pending = entries.filter(
    (entry) => entry.isFile() && /^registration-[0-9a-f]{64}$/.test(entry.name),
  ).length;
  console.error(`Pending registration records: ${pending}`);
  console.error(`Unverified blockers or unknown entries: ${entries.length - pending}`);
  console.error("Stop rollback. Resolve these records with the newer server first.");
  process.exitCode = 1;
}

if (process.argv.length !== 3 || !process.argv[2]) {
  console.error("Usage: node scripts/check-worktree-rollback.mjs <server-state-directory>");
  process.exitCode = 2;
} else {
  try {
    check(process.argv[2]);
    if (!process.exitCode)
      console.log("No server setup records. Check Git admin directories separately.");
  } catch {
    console.error("Stop rollback. Check the server state directory and read permissions.");
    process.exitCode = 2;
  }
}
