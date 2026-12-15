// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { enablePreparedServerCache } from "../../../scripts/lib/server-compile-cache.ts";

// AppImage mounts change paths each launch, so Node's path-keyed cache would miss and accumulate copies.
try {
  // Standalone packaged servers preload this module with --require. Electron's
  // main process also loads it and must keep its own cache.
  const entry = process.argv[1] ?? "";
  const resources = NodePath.resolve(NodePath.dirname(entry), "../../../..");
  const server =
    process.env.ELECTRON_RUN_AS_NODE === "1" ||
    (entry.endsWith("/app.asar.unpacked/apps/server/dist/bin.mjs") &&
      (process.execPath === NodePath.resolve(resources, "../Helpers/t8gnull-server") ||
        process.execPath === NodePath.join(resources, "t8gnull-server")));
  if (!process.env.APPIMAGE || server) {
    const cacheRoot = NodePath.resolve(
      process.env.T8GNULL_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t8gnull"),
    );
    const directory = NodePath.join(cacheRoot, "compile-cache");
    NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const prepared = server && enablePreparedServerCache(entry, directory);
    if (!prepared && !process.env.APPIMAGE) {
      NodeModule.enableCompileCache(directory);
    }
  }
} catch {}
