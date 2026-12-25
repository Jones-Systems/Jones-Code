/* oxlint-disable t3code/no-mock-soup-in-tests -- the tab reads its diff through environment queries; only those reads are replaced */
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestDetailView, PullRequestDiffResult } from "@t3tools/contracts/pullRequest";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { render } from "../../../test/render";

const { diffAtom, shown } = await vi.hoisted(async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const shown = { addition: "after()" };
  return {
    shown,
    diffAtom: Atom.make(() =>
      AsyncResult.success<PullRequestDiffResult>({
        patch: [
          "diff --git a/a.ts b/a.ts",
          "index 1111111..2222222 100644",
          "--- a/a.ts",
          "+++ b/a.ts",
          "@@ -1,3 +1,3 @@",
          "-before()",
          `+${shown.addition}`,
          " one()",
          " two()",
          "",
        ].join("\n"),
        truncated: false,
        nextCursor: null,
      }),
    ),
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const command = vi.fn();
  return { ...(await original()), useAtomCommand: (() => command) as never };
});
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    pullRequestEnvironment: { ...actual.pullRequestEnvironment, diff: (() => diffAtom) as never },
  };
});

import PullRequestCodeTab from "~/components/pullRequest/PullRequestCodeTab";
import {
  pullRequestReviewKey,
  usePullRequestReviewStore,
} from "~/components/pullRequest/pullRequestReviewStore";

const detail: PullRequestDetailView = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Test pull request",
  body: "",
  url: "https://github.com/owner/repo/pull/1",
  author: { login: "author", name: null, avatarUrl: null },
  viewer: "author",
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  headBranch: "feature",
  baseBranch: "main",
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    diff: true,
    comment: false,
    search: true,
    actions: [],
    mergeMethods: [],
    review: { inlineComment: true, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: false, comment: false },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
};

async function openTab() {
  shown.addition = "after()";
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  const environmentId = EnvironmentId.make(expect.getState().currentTestName ?? "environment");
  const tab = (refreshes: number, number = 1) => {
    const shownDetail = { ...detail, number };
    return (
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={environmentId}
        reference={shownDetail}
        detail={shownDetail}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
        backgroundRefreshToken={refreshes}
      />
    );
  };
  const container = document.createElement("div");
  container.className = "grid h-[700px] w-[900px]";
  const screen = await render(tab(0), { container });
  const input = screen.getByRole("textbox", { name: "Comment on lines a.ts:1" });
  const pickFirstLine = async () => {
    const header = screen.getByText("a.ts", { exact: true }).first();
    await expect.element(header).toBeVisible();
    const root = header.element().getRootNode() as ShadowRoot;
    await userEvent.click(root.querySelector<HTMLElement>('[data-column-number="1"]')!);
    await expect.element(input).toBeVisible();
  };
  return {
    screen,
    tab,
    input,
    pickFirstLine,
    async [Symbol.asyncDispose]() {
      await screen[Symbol.asyncDispose]();
      usePullRequestReviewStore.getState().clear(pullRequestReviewKey(detail));
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
}

it("brings back a half-typed line comment after a push changed its file", async () => {
  await using opened = await openTab();
  const { screen, tab, input, pickFirstLine } = opened;
  await pickFirstLine();
  await input.fill("Unsent review note");

  shown.addition = "pushed()";
  await screen.rerender(tab(1));
  await expect.element(screen.getByText("pushed()", { exact: true })).toBeVisible();
  await expect.element(input).not.toBeInTheDocument();

  await pickFirstLine();
  await expect.element(input).toHaveValue("Unsent review note");
});

it("brings back a half-typed line comment after the whitespace view changed", async () => {
  await using opened = await openTab();
  const { screen, input, pickFirstLine } = opened;
  await pickFirstLine();
  await input.fill("Unsent review note");

  await screen.getByRole("button", { name: "Show whitespace changes" }).click();
  await expect.element(input).not.toBeInTheDocument();

  await pickFirstLine();
  await expect.element(input).toHaveValue("Unsent review note");
});

it("keeps a half-typed line comment with its own pull request", async () => {
  await using opened = await openTab();
  const { screen, tab, input, pickFirstLine } = opened;
  await pickFirstLine();
  await input.fill("Unsent review note");

  await screen.rerender(tab(0, 2));
  await expect.element(input).not.toBeInTheDocument();
  await pickFirstLine();
  await expect.element(input).toHaveValue("");

  await screen.rerender(tab(0, 1));
  await expect.element(input).not.toBeInTheDocument();
  await pickFirstLine();
  await expect.element(input).toHaveValue("Unsent review note");
});

it.each(["Cancel", "Add to review"])("starts empty again after %s", async (action) => {
  await using opened = await openTab();
  const { screen, input, pickFirstLine } = opened;
  await pickFirstLine();
  await input.fill("Finished note");
  await screen.getByRole("button", { name: action, exact: true }).click();
  await expect.element(input).not.toBeInTheDocument();

  await pickFirstLine();
  await expect.element(input).toHaveValue("");
});
