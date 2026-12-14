// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { enablePreparedServerCache } from "../../../scripts/lib/server-compile-cache.ts";

// AppImage mounts change paths each launch, so Node's path-keyed cache would miss and accumulate copies.
try {
  if (!process.env.APPIMAGE || process.env.ELECTRON_RUN_AS_NODE === "1") {
    const cacheRoot = NodePath.resolve(
      process.env.T8GNULL_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t8gnull"),
    );
    const directory = NodePath.join(cacheRoot, "compile-cache");
    NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const prepared =
      process.env.ELECTRON_RUN_AS_NODE === "1" &&
      enablePreparedServerCache(process.argv[1] ?? "", directory);
    if (!prepared && !process.env.APPIMAGE) {
      NodeModule.enableCompileCache(directory);
    }
  }
} catch {}
