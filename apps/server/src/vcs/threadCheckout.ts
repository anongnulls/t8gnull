import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as GitVcsDriver from "./GitVcsDriver.ts";

// Approval to run a project's setup script does not approve any of Git's commands.
// Scope this to the preparation fiber, including retries, task folders and cleanup.
export const PreparingThread = Context.Reference<boolean>("t3/vcs/PreparingThread", {
  defaultValue: () => false,
});

export const checkoutConfig = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "submodule.recurse=false",
  "fetch.recurseSubmodules=false",
  "core.alternateRefsCommand=",
  "diff.external=",
  // Event switches on Git 2.55+. Earlier configured hooks also need the name overrides below.
  "hook.reference-transaction.enabled=false",
  "hook.post-index-change.enabled=false",
  "hook.post-checkout.enabled=false",
  "hook.post-merge.enabled=false",
  "hook.post-rewrite.enabled=false",
].flatMap((setting) => ["-c", setting]);

// Ask for names only: no helper arguments, credentials or command text reach the caller.
export const checkoutKeyPattern =
  "^(hook\\..+\\.(command|event)|filter\\..*\\.(clean|smudge|process)|diff\\..*\\.(command|textconv)|remote\\..*\\.(vcs|uploadpack)|core\\.(sshcommand|askpass|gitproxy)|credential(\\..*)?\\.helper)$";

export function checkoutOverrides(records: string, fetching: boolean): string[] | null {
  const keys = records.split("\0");
  if (keys.pop() !== "" || keys.length % 2 !== 0) return null;
  const settings = new Set<string>();
  for (let i = 0; i < keys.length; i += 2) {
    const scope = keys[i];
    const key = keys[i + 1]!;
    // A name that cannot round-trip through -c could leave the original command active.
    if (!key || /[=\r\n\uFFFD]/.test(key)) return null;
    if (key.startsWith("hook.")) {
      settings.add(key.slice(0, key.lastIndexOf(".")) + ".enabled=false");
    } else if (key.startsWith("filter.") || key.startsWith("diff.")) {
      settings.add(key + "=");
    } else if (fetching && scope !== "system" && scope !== "global") {
      // A repository can choose its own transport or credential command. Never try it.
      return null;
    }
  }
  return [...settings].flatMap((setting) => ["-c", setting]);
}

// GIT_ALLOW_PROTOCOL grants permission even when Git config denies it. Only pass
// transports allowed by all three policies: Git, the parent and thread preparation.
export const protocolPattern = "^protocol(\\.(file|http|https|ssh|git))?\\.allow$";

export function threadProtocols(records: string, env: NodeJS.ProcessEnv): string | null {
  const policies = new Map<string, string>();
  const entries = records.split("\0");
  if (entries.pop() !== "") return null;
  for (const entry of entries) {
    const [key, value, ...extra] = entry.split("\n");
    if (!key || !value || extra.length || !new RegExp(protocolPattern).test(key)) return null;
    policies.set(key, value.toLowerCase());
  }
  const inherited = env.GIT_ALLOW_PROTOCOL?.split(":");
  const user = /^(true|yes|on|1)$/i.test(env.GIT_PROTOCOL_FROM_USER ?? "1");
  return ["file", "http", "https", "ssh", "git"]
    .filter((name) => {
      if (inherited && !inherited.includes(name)) return false;
      const permission =
        policies.get(`protocol.${name}.allow`) ??
        policies.get("protocol.allow") ??
        (name === "file" ? "user" : "always");
      return permission === "always" || (permission === "user" && user);
    })
    .join(":");
}

// File conversion consults arbitrarily named drivers. A list of names alone can become
// stale between config discovery and checkout. Give Git only the pinned commit, existing
// object store and the destination index, with a private, command-free configuration.
const conversionPattern =
  "^(core\\.(autocrlf|eol|symlinks|safecrlf|checkroundtripencoding|precomposeunicode|ignorecase|filemode|attributesfile|sparsecheckout|sparsecheckoutcone)|filter\\..*\\.required)$";

export const checkoutSnapshot = Effect.fn("checkoutSnapshot")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  input: GitVcsDriver.ExecuteGitInput,
  probe: (args: string[]) => ReturnType<GitVcsDriver.GitVcsDriver["Service"]["execute"]>,
) {
  const layout = yield* probe([
    "rev-parse",
    "--git-path",
    "objects",
    "--git-path",
    "index",
    "--git-path",
    "info/sparse-checkout",
    "--git-path",
    "info/attributes",
    "HEAD",
  ]);
  const [objects, index, sparse, attributes, head, ...rest] = layout.stdout
    .replace(/\r?\n$/, "")
    .split(/\r?\n/);
  if (
    layout.exitCode !== 0 ||
    layout.stdoutTruncated ||
    !objects ||
    !index ||
    !sparse ||
    !attributes ||
    !head ||
    rest.length ||
    !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)
  )
    return null;

  const config = yield* probe(["config", "--null", "--get-regexp", conversionPattern]);
  if (
    config.stdoutTruncated ||
    (config.exitCode !== 0 && !(config.exitCode === 1 && !config.stdout))
  )
    return null;
  const settings: string[] = [];
  const allowed = new RegExp(conversionPattern);
  for (const record of config.stdout.split("\0")) {
    if (!record) continue;
    const newline = record.indexOf("\n");
    const key = newline === -1 ? record : record.slice(0, newline);
    if (!allowed.test(key) || /[=\r\n\uFFFD]/.test(key)) return null;
    const value = newline === -1 ? "true" : record.slice(newline + 1);
    settings.push("-c", key + "=" + value);
    if (key.startsWith("filter.")) {
      // Git treats an absent driver differently from a disabled one. Fail the
      // checkout when a matching attribute requires the missing filter.
      const prefix = key.slice(0, -"required".length);
      settings.push("-c", prefix + "smudge=", "-c", prefix + "clean=");
    }
  }

  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "git-checkout-" });
  yield* fs.makeDirectory(path.join(dir, "refs"));
  yield* fs.makeDirectory(path.join(dir, "info"));
  yield* fs.writeFileString(path.join(dir, "HEAD"), head + "\n");
  if (head.length === 64) {
    yield* fs.writeFileString(
      path.join(dir, "config"),
      "[core]\nrepositoryformatversion=1\n[extensions]\nobjectformat=sha256\n",
    );
  }
  for (const [source, name] of [
    [sparse, "sparse-checkout"],
    [attributes, "attributes"],
  ] as const) {
    const file = path.resolve(input.cwd, source);
    if (yield* fs.exists(file)) yield* fs.copyFile(file, path.join(dir, "info", name));
  }
  return {
    settings,
    env: {
      GIT_DIR: dir,
      GIT_COMMON_DIR: dir,
      GIT_WORK_TREE: input.cwd,
      GIT_OBJECT_DIRECTORY: path.resolve(input.cwd, objects),
      GIT_INDEX_FILE: input.env?.GIT_INDEX_FILE ?? path.resolve(input.cwd, index),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "0",
      GIT_CONFIG_PARAMETERS: undefined,
    },
  };
});
