/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { RegistryContext } from "@effect/atom-react";
import {
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import {
  PullRequestOperationError,
  PullRequestPreview,
  type PullRequestDetailView,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { ComponentProps } from "react";
import { render, stubGlobal } from "../../../test/render";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";

import { connectionAtomRuntime } from "../../connection/runtime";
import { desktopUpdateStateAtom } from "../../state/desktopUpdate";
import { hostEnvironmentIdAtom, primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { PullRequestVersionStatus } from "./PullRequestVersionStatus";

import "~/index.css";

const { newThread, prepareThread, refresh, invalidate } = vi.hoisted(() => ({
  newThread: vi.fn(),
  prepareThread: vi.fn(),
  refresh: vi.fn(),
  invalidate: vi.fn(),
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => undefined) as never,
}));
vi.mock(import("~/hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  useNewThreadHandler: (() => newThread) as never,
}));
vi.mock(import("~/state/sourceControlActions"), async (original) => ({
  ...(await original()),
  usePreparePullRequestThreadAction: (() => ({
    run: prepareThread,
    isAllowed: true,
    error: null,
  })) as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => invalidate) as never,
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const cannotWriteGuides = Atom.make(false);
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      detail: (() => "detail") as never,
      activity: (() => "activity") as never,
      reviewGuide: (() => "review-guide") as never,
      generateReviewGuide: {
        ...actual.pullRequestEnvironment.generateReviewGuide,
        permissionAtom: () => cannotWriteGuides,
      },
    },
  };
});
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => ({
    data: query === "detail" ? detail : null,
    dataUpdatedAt: query === "detail" ? 1 : 0,
    failure: query === "detail" ? detailError : null,
    isPending: false,
    isSuccess: true,
    error: query === "detail" ? (detailError?.message ?? null) : null,
    refresh,
  })) as never,
}));
vi.mock(import("~/state/usePullRequestStack"), async (original) => ({
  ...(await original()),
  usePullRequestStack: (() => ({
    data: null,
    isFresh: true,
    isSuccess: true,
    isPending: false,
    error: null,
    refresh,
  })) as never,
}));
// These cases exercise held detail and panel actions. Importing the real Summary tab
// here would load the panel again through workflow references while its mock is pending.
vi.mock(import("~/components/pullRequest/PullRequestSummaryTab"), () => ({
  PullRequestSummaryTab: (() => <div />) as never,
}));
vi.mock(import("~/components/pullRequest/PullRequestCodeTab"), () => ({
  default: (() => <div />) as never,
}));

import { PullRequestDetailPanel } from "~/components/pullRequest/PullRequestDetailPanel";

let detailError: PullRequestOperationError | null = null;

const detail: PullRequestDetailView = {
  observedAt: Date.parse("2026-09-01T12:00:00Z"),
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Test pull request",
  body: "Original description",
  url: "https://github.com/owner/repo/pull/1",
  author: { login: "author", name: null, avatarUrl: null },
  viewer: "author",
  state: "open",
  isDraft: false,
  mergeability: "conflicting",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  baseBranch: "main",
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [{ name: "Unit tests", status: "success", description: null, url: null }],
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
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: true, comment: false },
  },
  viewerPermissions: {
    actions: [],
    comment: false,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
};

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};
const newDraftId = DraftId.make("new-draft");
const shortcutContext = () => ({
  terminalFocus: false,
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  isWeb: true,
  isDesktop: false,
});

function renderPanel(props: Partial<ComponentProps<typeof PullRequestDetailPanel>> = {}) {
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  return render(
    <PullRequestDetailPanel
      environmentId={threadRef.environmentId}
      reference={detail}
      context="page"
      shortcutsEnabled={false}
      getShortcutContext={shortcutContext}
      {...props}
    />,
    { container },
  );
}

function setup(): Disposable {
  const { draftsByThreadKey } = useComposerDraftStore.getState();
  detailError = null;
  refresh.mockReset();
  invalidate.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  newThread
    .mockReset()
    .mockResolvedValue({ draftId: newDraftId, threadId: ThreadId.make("new-thread") });
  prepareThread.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { branch: "feature", worktreePath: "/workspace/pr" },
  });
  return {
    [Symbol.dispose]() {
      useComposerDraftStore.setState({ draftsByThreadKey });
    },
  };
}

describe("held pull request during a provider pause", () => {
  async function renderPaused(reason?: "rate-limited") {
    detailError = new PullRequestOperationError({
      operation: "detail",
      detail: "Provider reads are paused.",
      ...(reason ? { reason, retryAt: Date.parse("2026-09-01T13:00:00Z") } : {}),
    });
    return renderPanel();
  }

  it("shows a typed pause beside held detail with its original observation time", async () => {
    using _state = setup();
    await using _screen = await renderPaused("rate-limited");
    const status = document.querySelector('[role="status"]');
    expect(status?.textContent).toContain("paused");
    expect([...status!.querySelectorAll("time")].map((time) => time.dateTime)).toEqual([
      "2026-09-01T13:00:00.000Z",
      "2026-09-01T12:00:00.000Z",
    ]);
    expect(
      [...document.querySelectorAll("h1")].some((node) => node.textContent?.includes(detail.title)),
    ).toBe(true);
  });

  it("does not infer a typed pause from a legacy error message", async () => {
    using _state = setup();
    await using _screen = await renderPaused();
    expect(document.querySelector('[role="status"]')).toBeNull();
  });

  it("keeps manual refresh immediate and invalidates before refreshing", async () => {
    using _state = setup();
    await using _screen = await renderPaused("rate-limited");
    refresh.mockClear();
    await page.getByRole("button", { name: "More pull request actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Refresh", exact: true }).click();
    expect(invalidate).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalled();
    expect(invalidate.mock.invocationCallOrder[0]).toBeLessThan(
      refresh.mock.invocationCallOrder[0]!,
    );
  });

  it("keeps title editing available during a read pause", async () => {
    using _state = setup();
    await using _screen = await renderPaused("rate-limited");
    await page.getByRole("button", { name: "Edit title", exact: true }).click();
    const input = document.querySelector<HTMLInputElement>('[aria-label="Pull request title"]');
    expect(input?.value).toBe(detail.title);
    expect(input?.disabled).toBe(false);
  });
});

const decodePullRequestPreview = Schema.decodeSync(PullRequestPreview);

describe("running version on a pull request preview", () => {
  const laptop = EnvironmentId.make("laptop");
  const remote = EnvironmentId.make("remote");
  const build = "9464262bf08d98a798d2d0b31bef39a30c319d24";
  const later = "1d5c39e42743644a2b504620bc7649d7123c2708";
  const earlier = "a".repeat(40);
  const stamp = (sha: string) => ({
    repository: "Jones-Systems/Jones-Code" as const,
    sha,
    tree: sha,
  });

  const preview = {
    projectId: ProjectId.make("project"),
    repository: "jOnEs-SyStEmS/JoNeS-cOdE",
    number: 2267,
    title: "A synthetic pull request",
    url: "https://github.com/Jones-Systems/Jones-Code/pull/2267",
    state: "merged",
    isDraft: false,
    author: { login: "example", name: null, avatarUrl: null },
    createdAt: "2026-12-31T12:00:00Z",
  } satisfies PullRequestPreview;

  function prepared(environmentId: EnvironmentId): PreparedConnection {
    const httpBaseUrl = `https://${environmentId}.example.test`;
    const wsBaseUrl = `wss://${environmentId}.example.test`;
    return {
      environmentId,
      label: environmentId,
      httpBaseUrl,
      socketUrl: wsBaseUrl,
      httpAuthorization: null,
      target: new PrimaryConnectionTarget({
        environmentId,
        label: environmentId,
        httpBaseUrl,
        wsBaseUrl,
      }),
    };
  }

  function runningDesktopState(): DesktopUpdateState {
    return {
      enabled: true,
      status: "downloaded",
      channel: "latest",
      currentVersion: "1.0.0",
      hostArch: "arm64",
      appArch: "arm64",
      runningUnderArm64Translation: false,
      availableVersion: "1.0.1",
      downloadedVersion: "1.0.1",
      releaseNotes: [],
      omittedReleaseCount: 0,
      downloadPercent: 100,
      checkedAt: null,
      message: null,
      errorContext: null,
      canRetry: false,
      jones: {
        source: "jones-actions",
        channel: "jones-main",
        phase: "staged",
        capability: { check: true, download: true, install: true },
        installedSource: stamp(build),
        provenance: {
          repository: "Jones-Systems/Jones-Code",
          sourceSha: later,
          sourceTree: later,
          workflow: "artifact-desktop-mac.yml",
          runId: 123,
          runAttempt: 1,
          artifactId: 456,
          artifactDigest: "b".repeat(64),
          platform: "darwin",
          architecture: "arm64",
        },
      },
    };
  }

  async function renderCard(
    data: PullRequestPreview,
    { desktop = false, offline = false, missingStamp = false } = {},
  ) {
    const registry = AtomRegistry.make({
      defaultIdleTTL: 60_000,
      initialValues: [
        // Prepared, unauthenticated fixture connections need no live runtime services.
        [connectionAtomRuntime, AsyncResult.success(Context.empty()), { skipInitialRun: true }],
        [primaryEnvironmentIdAtom, desktop ? remote : laptop],
        [hostEnvironmentIdAtom, desktop ? laptop : null],
        [
          desktopUpdateStateAtom,
          AsyncResult.success(desktop ? runningDesktopState() : null),
          { skipInitialRun: true },
        ],
        [environmentPresentations.connectionPhaseAtom(laptop), offline ? "offline" : "connected"],
        [environmentPresentations.connectionPhaseAtom(remote), "connected"],
        [environmentSession.preparedConnectionValueAtom(laptop), Option.some(prepared(laptop))],
        [environmentSession.preparedConnectionValueAtom(remote), Option.some(prepared(remote))],
        [
          serverEnvironment.configValueAtom(laptop),
          { environment: missingStamp ? {} : { jonesSource: stamp(build) } } as ServerConfig,
        ],
        [
          serverEnvironment.configValueAtom(remote),
          { environment: { jonesSource: stamp(later) } } as ServerConfig,
        ],
      ],
    });
    const line = (open: boolean) => (
      <RegistryContext value={registry}>
        <PullRequestVersionStatus open={open} card={data} preview={{ data, isPending: false }} />
      </RegistryContext>
    );
    const screen = await render(line(false));
    return {
      open: () => screen.rerender(line(true)),
      async [Symbol.asyncDispose]() {
        try {
          await screen[Symbol.asyncDispose]();
        } finally {
          registry.dispose();
        }
      },
    };
  }

  const status = (text: string) => page.getByText(text, { exact: true });
  const relationReply = (head: string, relation: string) =>
    Response.json({
      repository: "Jones-Systems/Jones-Code",
      base: build,
      head,
      relation,
      observedAt: preview.createdAt,
    });

  function interceptAncestryRequests(fetch: typeof globalThis.fetch) {
    const original = globalThis.fetch;
    return stubGlobal("fetch", ((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      return url.pathname === "/api/jones-updates/source-relation"
        ? fetch(input, init)
        : original(input, init);
    }) satisfies typeof globalThis.fetch);
  }

  function expectLaptopRequest(input: RequestInfo | URL | undefined, head: string) {
    const url = new URL(input instanceof Request ? input.url : String(input));
    expect(url.origin).toBe("https://laptop.example.test");
    expect(url.pathname).toBe("/api/jones-updates/source-relation");
    expect(url.searchParams.get("base")).toBe(build);
    expect(url.searchParams.get("head")).toBe(head);
  }

  it.each([
    ["behind", "In your version"],
    ["ahead", "Not in your version yet"],
    ["diverged", "Not in your version yet"],
    ["unknown", "Can't tell if it's in your version"],
  ] as const)("uses the primary server's ancestry on the web (%s)", async (relation, label) => {
    const response = Promise.withResolvers<Response>();
    const fetch = vi.fn<typeof globalThis.fetch>(() => response.promise);
    using _fetch = interceptAncestryRequests(fetch);
    await using card = await renderCard({ ...preview, mergeCommitSha: earlier });
    expect(fetch).not.toHaveBeenCalled();
    await card.open();
    await expect.element(status("Checking your version…")).toBeVisible();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expectLaptopRequest(fetch.mock.calls[0]?.[0], earlier);
    response.resolve(relationReply(earlier, relation));
    await expect.element(status(label)).toBeVisible();
  });

  it("compares a remote thread's PR with the desktop's running build and sends the read to its host", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => relationReply(later, "ahead"));
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentBootstraps: () => [],
      getUpdateState: async () => runningDesktopState(),
      onUpdateState: () => () => {},
    });
    using _fetch = interceptAncestryRequests(fetch);
    await using card = await renderCard({ ...preview, mergeCommitSha: later }, { desktop: true });
    await card.open();
    await expect.element(status("Not in your version yet")).toBeVisible();
    expect(fetch).toHaveBeenCalledTimes(1);
    expectLaptopRequest(fetch.mock.calls[0]?.[0], later);
  });

  const noComparisonCases: ReadonlyArray<{
    name: string;
    data: PullRequestPreview;
    label?: string;
    offline?: boolean;
    missingStamp?: boolean;
  }> = [
    {
      name: "the running build is the merge commit",
      data: { ...preview, mergeCommitSha: build },
      label: "In your version",
    },
    {
      name: "the server predates the merge SHA",
      data: decodePullRequestPreview(preview),
      label: "Can't tell if it's in your version",
    },
    {
      name: "the build server is offline",
      data: { ...preview, mergeCommitSha: later },
      label: "Can't tell if it's in your version",
      offline: true,
    },
    {
      name: "the running build has no source stamp",
      data: { ...preview, mergeCommitSha: later },
      label: "Can't tell if it's in your version",
      missingStamp: true,
    },
    {
      name: "another repository",
      data: { ...preview, repository: "example/example", mergeCommitSha: later },
    },
    { name: "an open pull request", data: { ...preview, state: "open", mergeCommitSha: later } },
    { name: "a closed pull request", data: { ...preview, state: "closed", mergeCommitSha: later } },
    {
      name: "a draft pull request",
      data: { ...preview, state: "open", isDraft: true, mergeCommitSha: later },
    },
  ];

  it.each(noComparisonCases)(
    "skips the ancestry request when $name",
    async ({ data, label, offline, missingStamp }) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      using _fetch = interceptAncestryRequests(fetch);
      await using card = await renderCard(data, {
        offline: offline ?? false,
        missingStamp: missingStamp ?? false,
      });
      await card.open();
      if (label === undefined) {
        await expect
          .element(page.getByText(/(your version|checking your version)/i))
          .not.toBeInTheDocument();
      } else {
        await expect.element(status(label)).toBeVisible();
      }
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});
