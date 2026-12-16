import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const run = (...args) =>
  NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(import.meta.dirname, "check-worktree-rollback.mjs"), ...args],
    {
      encoding: "utf8",
    },
  );

NodeTest.test(
  "requires a readable server state directory and checks both setup formats without writes",
  (t) => {
    const state = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "worktree-rollback-"));
    t.after(() => NodeFS.rmSync(state, { force: true, recursive: true }));
    NodeAssert.equal(run().status, 2);
    NodeAssert.equal(run(state).status, 2);
    NodeFS.writeFileSync(NodePath.join(state, "statev2.sqlite"), "");
    NodeAssert.equal(run(state).status, 0);
    const markers = NodePath.join(state, "pending-worktree-setup");
    NodeFS.writeFileSync(markers, "");
    NodeAssert.equal(run(state).status, 2);
    NodeFS.rmSync(markers);
    NodeFS.mkdirSync(markers);
    NodeAssert.equal(run(state).status, 0);
    const key = "a".repeat(64);
    NodeFS.writeFileSync(NodePath.join(markers, "registration-" + key), key);
    NodeAssert.equal(run(state).status, 1);
    NodeFS.writeFileSync(NodePath.join(markers, key), "");
    NodeFS.mkdirSync(NodePath.join(markers, "unknown"));
    const before = NodeFS.readdirSync(markers);
    const blocked = run(state);
    NodeAssert.equal(blocked.status, 1);
    NodeAssert.match(blocked.stderr, /Pending registration records: 1/);
    NodeAssert.match(blocked.stderr, /Unverified blockers or unknown entries: 2/);
    NodeAssert.deepEqual(NodeFS.readdirSync(markers), before);
    NodeFS.rmSync(NodePath.join(markers, "registration-" + key));
    NodeAssert.equal(run(state).status, 1);
  },
);
