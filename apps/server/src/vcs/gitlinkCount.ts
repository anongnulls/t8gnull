import * as Effect from "effect/Effect";

import type { GitVcsDriver } from "./GitVcsDriver.ts";

// Read the committed tree, including paths omitted by sparse checkout. A stale
// .gitmodules file is not a gitlink and a gitlink may lack a declaration.
export const countGitlinks = Effect.fn("countGitlinks")(function* (
  execute: GitVcsDriver["Service"]["execute"],
  cwd: string,
) {
  let count = 0;
  let valid = true;
  const operation = "GitVcsDriver.countGitlinks";
  const result = yield* execute({
    operation,
    cwd,
    args: ["ls-tree", "-r", "--full-tree", "--format=%(objectmode)", "HEAD"],
    allowNonZeroExit: true,
    // Stream fixed-size mode records even when the listing exceeds the capture limit.
    maxOutputBytes: 4096,
    appendTruncationMarker: true,
    keepLineCallbacksAfterTruncation: true,
    progress: {
      onStdoutLine: (mode) => {
        if (mode === "160000") count++;
        else if (!/^[0-7]{6}$/.test(mode)) valid = false;
        return Effect.void;
      },
    },
  });
  if (result.exitCode === 0) return valid ? count : null;
  if (result.exitCode !== 129) return null;
  // Older Git lacks --format. Refuse an incomplete listing on that path.
  const legacy = yield* execute({
    operation,
    cwd,
    args: ["ls-tree", "-r", "--full-tree", "-z", "HEAD"],
  });
  if (legacy.stdoutTruncated) return null;
  return legacy.stdout.split("\0").filter((entry) => entry.startsWith("160000 ")).length;
});
