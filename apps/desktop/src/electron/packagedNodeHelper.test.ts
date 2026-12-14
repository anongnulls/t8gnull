// @effect-diagnostics nodeBuiltinImport:off - Tests packaged Node helper discovery and real IPC child spawning.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  resolvePackagedNodeHelper,
  spawnNodeIpcWorker,
  toUnpackedAsarPath,
} from "./packagedNodeHelper.ts";

const tempDirs: Array<string> = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const makeTempDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t8gnull-node-helper-"));
  tempDirs.push(dir);
  return dir;
};

describe("packagedNodeHelper", () => {
  it("resolves darwin ../Helpers/t8gnull-server and linux resources/t8gnull-server only when present", () => {
    const root = makeTempDir();
    const resourcesDir = NodePath.join(root, "Contents", "Resources");
    const helpersDir = NodePath.join(root, "Contents", "Helpers");
    NodeFS.mkdirSync(resourcesDir, { recursive: true });
    NodeFS.mkdirSync(helpersDir, { recursive: true });

    expect(resolvePackagedNodeHelper({ platform: "darwin", resourcesPath: resourcesDir })).toBe(
      undefined,
    );
    expect(resolvePackagedNodeHelper({ platform: "win32", resourcesPath: resourcesDir })).toBe(
      undefined,
    );

    const darwinHelper = NodePath.join(helpersDir, "t8gnull-server");
    NodeFS.writeFileSync(darwinHelper, "#!/bin/sh\n", { mode: 0o755 });
    expect(resolvePackagedNodeHelper({ platform: "darwin", resourcesPath: resourcesDir })).toBe(
      darwinHelper,
    );
    expect(resolvePackagedNodeHelper({ platform: "linux", resourcesPath: resourcesDir })).toBe(
      undefined,
    );

    const linuxHelper = NodePath.join(resourcesDir, "t8gnull-server");
    NodeFS.writeFileSync(linuxHelper, "#!/bin/sh\n", { mode: 0o755 });
    expect(resolvePackagedNodeHelper({ platform: "linux", resourcesPath: resourcesDir })).toBe(
      linuxHelper,
    );
  });

  it("translates app.asar paths to app.asar.unpacked only when standalone helper is active and unpacked file exists", () => {
    const root = makeTempDir();
    const packed = NodePath.join(root, "app.asar", "apps", "desktop", "worker.cjs");
    const unpacked = NodePath.join(root, "app.asar.unpacked", "apps", "desktop", "worker.cjs");

    expect(toUnpackedAsarPath(packed, false)).toBe(packed);
    expect(toUnpackedAsarPath(packed, true)).toBe(packed);

    NodeFS.mkdirSync(NodePath.dirname(unpacked), { recursive: true });
    NodeFS.writeFileSync(unpacked, "// unpacked worker\n");

    expect(toUnpackedAsarPath(packed, false)).toBe(packed);
    expect(toUnpackedAsarPath(packed, true)).toBe(unpacked);
  });

  it("spawns the standalone helper against app.asar.unpacked with working IPC and without ELECTRON_RUN_AS_NODE", async () => {
    const root = makeTempDir();
    const resourcesDir = NodePath.join(root, "Contents", "Resources");
    const helpersDir = NodePath.join(root, "Contents", "Helpers");
    const unpackedWorker = NodePath.join(
      resourcesDir,
      "app.asar.unpacked",
      "apps",
      "desktop",
      "worker.cjs",
    );
    const packedWorker = NodePath.join(resourcesDir, "app.asar", "apps", "desktop", "worker.cjs");
    NodeFS.mkdirSync(helpersDir, { recursive: true });
    NodeFS.mkdirSync(NodePath.dirname(unpackedWorker), { recursive: true });

    const helperBin = NodePath.join(helpersDir, "t8gnull-server");
    NodeFS.symlinkSync(process.execPath, helperBin);
    NodeFS.writeFileSync(
      unpackedWorker,
      `process.send({
        argv: process.argv.slice(2),
        runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
        script: __filename,
      });
      process.disconnect?.();`,
    );

    const child = spawnNodeIpcWorker(packedWorker, ["track", "arg-2"], {
      platform: "darwin",
      resourcesPath: resourcesDir,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });

    const [message] = (await NodeEvents.EventEmitter.once(child, "message")) as [
      { argv: string[]; runAsNode: string | null; script: string },
    ];
    await NodeEvents.EventEmitter.once(child, "exit");

    expect(message.argv).toEqual(["track", "arg-2"]);
    expect(message.runAsNode).toBeNull();
    expect(NodeFS.realpathSync(message.script)).toBe(NodeFS.realpathSync(unpackedWorker));
  });

  it("falls back to child_process.fork with ELECTRON_RUN_AS_NODE=1 when no standalone helper exists", async () => {
    const root = makeTempDir();
    const worker = NodePath.join(root, "worker.cjs");
    NodeFS.writeFileSync(
      worker,
      `process.send({
        argv: process.argv.slice(2),
        runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
      });
      process.disconnect?.();`,
    );

    const child = spawnNodeIpcWorker(worker, ["recover"], {
      platform: "darwin",
      resourcesPath: NodePath.join(root, "missing-resources"),
      execPath: process.execPath,
    });

    const [message] = (await NodeEvents.EventEmitter.once(child, "message")) as [
      { argv: string[]; runAsNode: string | null },
    ];
    await NodeEvents.EventEmitter.once(child, "exit");

    expect(message.argv).toEqual(["recover"]);
    expect(message.runAsNode).toBe("1");
  });
});
