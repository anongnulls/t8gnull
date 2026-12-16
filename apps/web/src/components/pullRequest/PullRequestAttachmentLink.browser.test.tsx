import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { PullRequestMarkdown } from "./PullRequestMarkdown";

// Exercise the fallback link independently of the parser's own URL checks.
vi.mock(import("./pullRequestMarkdown.logic"), async (original) => ({
  ...(await original()),
  splitPullRequestBody: (url) => [
    { id: "attachment", kind: "attachment", media: "unknown", label: "Report", url },
  ],
}));

function renderAttachment(url: string) {
  return render(
    <PullRequestMarkdown text={url} cwd="/repo" environmentId={EnvironmentId.make("local")} />,
  );
}

it.each([
  "javascript:void(0)",
  "data:text/html,",
  "file:///report",
  "blob:https://files.example/id",
  "https://[",
])("omits a non-web or invalid attachment link for %s", async (url) => {
  await using screen = await renderAttachment(url);
  expect(screen.container.querySelector("a")).toBeNull();
});

it.each([
  ["https://FILES.example:443/a/../report 1", "https://files.example/report%201"],
  ["http://FILES.example:80/report", "http://files.example/report"],
])("renders the normalized attachment link for %s", async (url, href) => {
  await using screen = await renderAttachment(url);
  await expect.element(screen.getByRole("link", { name: "Report" })).toHaveAttribute("href", href);
});
