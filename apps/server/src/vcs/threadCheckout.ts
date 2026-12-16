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
    } else if (fetching && (key.endsWith(".vcs") || (scope !== "system" && scope !== "global"))) {
      // A repository can choose its own transport or credential command. Never try it.
      return null;
    }
  }
  return [...settings].flatMap((setting) => ["-c", setting]);
}

// Check the expanded fetch URL, including url.*.insteadOf. A helper can be
// requested with either <transport>::<address> or <transport>://<address>.
export function threadTransport(url: string, inherited: string | undefined): string[] | null {
  if (!url || /[\r\n\0\uFFFD]/.test(url)) return null;
  const builtins = ["file", "http", "https", "ssh", "git"];
  const scheme = /^([^/:]+)(::|:\/\/)/.exec(url);
  const protocol = scheme?.[1] === "git+ssh" || scheme?.[1] === "ssh+git" ? "ssh" : scheme?.[1];
  if (scheme && (scheme[2] === "::" || !protocol || !builtins.includes(protocol))) return null;

  // A positive grant via GIT_ALLOW_PROTOCOL would override a late Git config
  // denial. Translate the parent's restrictions to denials only. Git itself
  // evaluates protocol.allow, protocol.<name>.allow and GIT_PROTOCOL_FROM_USER.
  const allowed = inherited?.split(":");
  const denied = builtins.filter((name) => allowed && !allowed.includes(name));
  return [...denied, "ext"].flatMap((name) => ["-c", `protocol.${name}.allow=never`]);
}

// Transfer the fetch behavior of the selected remote, never its transport,
// URL or command settings. Each fetch gets a private name, so a change to
// remote.<name>.vcs cannot select an unapproved helper after URL validation.
export const remoteSettingsPattern =
  "^remote\\..*\\.(fetch|tagopt|prune|prunetags|proxy|proxyauthmethod|mirror|promisor|partialclonefilter|serveroption)$";

export function pinnedRemoteSettings(
  remote: string,
  url: string,
  records: string,
  name: string,
  address: string,
): Array<[string, string]> | null {
  const values = records.split("\0");
  if (values.pop() !== "") return null;
  // Git expands the longest matching insteadOf prefix once. Use a fresh,
  // full-length key so even a new rewrite of the checked URL cannot redirect it.
  const settings: Array<[string, string]> = [
    [`url.${url}.insteadOf`, address],
    [`remote.${name}.url`, address],
    [`remote.${name}.followRemoteHEAD`, "never"],
  ];
  const prefix = `remote.${remote}.`;
  const allowed = new RegExp(remoteSettingsPattern);
  for (const record of values) {
    const newline = record.indexOf("\n");
    const key = newline < 0 ? record : record.slice(0, newline);
    if (!allowed.test(key) || key.includes("\uFFFD")) return null;
    if (key.slice(0, key.lastIndexOf(".") + 1) !== prefix) continue;
    const value = newline < 0 ? "true" : record.slice(newline + 1);
    if (value.includes("\uFFFD")) return null;
    settings.push([`remote.${name}.${key.slice(prefix.length)}`, value]);
  }
  return settings;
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
