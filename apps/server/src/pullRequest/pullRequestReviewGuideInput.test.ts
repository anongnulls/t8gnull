import { describe, expect, it } from "@effect/vitest";
import type { PullRequestActivity, PullRequestDetail } from "@t3tools/contracts";

import { reviewGuideInputFromPullRequest } from "./pullRequestReviewGuideInput.ts";

function settledReview(body: string) {
  const detail = { number: 7, title: "Test", body: "", baseBranch: "main" } as PullRequestDetail;
  const activity: PullRequestActivity = {
    comments: [],
    commentCount: 0,
    commentsTruncated: false,
    commits: [],
    reviewThreads: [
      {
        id: "thread",
        path: "file.ts",
        line: 1,
        side: "right",
        isResolved: true,
        isOutdated: false,
        comments: [
          { id: "comment", author: null, body, createdAt: "2026-01-01T00:00:00Z", url: null },
        ],
      },
    ],
  };
  return reviewGuideInputFromPullRequest(detail, activity, "base").settledReview;
}

describe("reviewGuideInputFromPullRequest", () => {
  const prefix = "- file.ts (resolved, ghost): ";

  it("leaves a separator for complete comments and flattens whitespace", () => {
    expect(settledReview("one<!--hidden\nnote-->two<!--a--><!--b-->three")).toBe(
      prefix + "one two three",
    );
  });

  it("preserves the remainder from an unterminated opener", () => {
    expect(settledReview("one<!--hidden-->two <!--visible\nremainder")).toBe(
      prefix + "one two <!--visible remainder",
    );
  });

  it("caps visible text at 200 characters without splitting a surrogate pair", () => {
    const body = "x".repeat(200);
    expect(settledReview("<!--hidden-->" + body)).toBe(prefix + body);
    expect(settledReview(body + "y")).toBe(prefix + body + "…");
    expect(settledReview(body.slice(1) + "😀")).toBe(prefix + body.slice(1) + "…");
  });
});
