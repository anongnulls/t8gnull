import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

// Resolve through the callers so this exercises the actual packaging graph.
const desktop = NodeModule.createRequire(new URL("../apps/desktop/package.json", import.meta.url));
const electronBuilder = NodeModule.createRequire(desktop.resolve("electron-builder"));
const builder = NodeModule.createRequire(electronBuilder.resolve("app-builder-lib"));

async function fixture(t) {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "archive-test-"));
  t.after(() => NodeFSP.rm(root, { force: true, recursive: true }));
  return root;
}

NodeTest.test("packaging and native header installation agree on the archive format", async (t) => {
  const root = await fixture(t);
  const rebuild = NodeModule.createRequire(builder.resolve("@electron/rebuild"));
  const gyp = NodeModule.createRequire(rebuild.resolve("node-gyp"));
  const runner = rebuild("node-gyp")();
  NodeAssert.equal(typeof runner.parseArgv, "function");
  NodeAssert.equal(typeof runner.commands.install, "function");
  const archive = NodePath.join(root, "headers.tar.gz");
  const destination = NodePath.join(root, "output");
  await NodeFSP.mkdir(destination);
  await NodeFSP.writeFile(NodePath.join(root, "sample.h"), "header");
  await NodeFSP.writeFile(NodePath.join(root, "extra.txt"), "extra");
  await builder("tar").create(
    { file: archive, gzip: true, portable: true, cwd: root, prefix: "headers" },
    ["sample.h", "extra.txt"],
  );
  await gyp("tar").extract({
    cwd: destination,
    input: [await NodeFSP.readFile(archive)],
    filter: (path) => path.endsWith(".h"),
    strip: 1,
  });
  NodeAssert.deepEqual(await NodeFSP.readdir(destination), ["sample.h"]);
  NodeAssert.equal(
    await NodeFSP.readFile(NodePath.join(destination, "sample.h"), "utf8"),
    "header",
  );
});

NodeTest.test("ASAR packaging preserves nested files and unpack patterns", async (t) => {
  const root = await fixture(t);
  const source = NodePath.join(root, "source");
  const archive = NodePath.join(root, "app.asar");
  await NodeFSP.mkdir(NodePath.join(source, "lib"), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(source, "lib", "a.js"), "script");
  await NodeFSP.writeFile(NodePath.join(source, "lib", "b.node"), "binary");
  const asar = builder("@electron/asar");
  await asar.createPackageWithOptions(source, archive, { unpack: "**/*.node" });
  NodeAssert.equal(asar.extractFile(archive, "lib/a.js").toString(), "script");
  NodeAssert.equal(
    await NodeFSP.readFile(NodePath.join(archive + ".unpacked", "lib", "b.node"), "utf8"),
    "binary",
  );
});

NodeTest.test("installer cleanup removes only tracked literal paths", async (t) => {
  const root = await fixture(t);
  const squirrel = NodeModule.createRequire(
    electronBuilder.resolve("electron-builder-squirrel-windows"),
  );
  const installer = NodeModule.createRequire(squirrel.resolve("electron-winstaller"));
  const temp = installer("temp").track();
  t.after(() => temp.track(false));
  const other = NodePath.join(root, "keep");
  await NodeFSP.writeFile(other, "keep");
  for (const sync of [true, false]) {
    const dir = temp.mkdirSync({ dir: root, prefix: "package[1]-" });
    await NodeFSP.writeFile(NodePath.join(dir, "nested"), "data");
    const counts = sync ? temp.cleanupSync() : await temp.cleanup();
    NodeAssert.equal(counts.dirs, 1);
    NodeAssert.deepEqual(await NodeFSP.readdir(root), ["keep"]);
  }
});
