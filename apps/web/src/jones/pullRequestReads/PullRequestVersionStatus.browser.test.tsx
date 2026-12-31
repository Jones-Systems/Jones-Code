import { RegistryContext } from "@effect/atom-react";
import {
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { PullRequestPreview } from "@t3tools/contracts/pullRequest";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import { PullRequestLinkPreview } from "../../components/pullRequest/PullRequestLinkPreview";
import { connectionAtomRuntime } from "../../connection/runtime";
import { desktopUpdateStateAtom } from "../../state/desktopUpdate";
import { hostEnvironmentIdAtom, primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentPresentations } from "../../state/presentation";
import { pullRequestEnvironment } from "../../state/pullRequests";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import "../../index.css";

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
  const target = {
    environmentId: remote,
    input: { projectId: data.projectId, repository: data.repository, number: data.number },
  };
  const registry = AtomRegistry.make({
    // The hover delay leaves these synthetic observations idle before the popup mounts.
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
      [
        pullRequestEnvironment.previewCard(target),
        AsyncResult.success(data),
        { skipInitialRun: true },
      ],
    ],
  });
  const screen = await render(
    <RegistryContext value={registry}>
      <div className="p-48">
        <PullRequestLinkPreview
          target={target}
          originalUrl={data.url}
          link={<a href={data.url}>PR link</a>}
        />
      </div>
    </RegistryContext>,
  );
  return {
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
  await using _screen = await renderCard({ ...preview, mergeCommitSha: earlier });
  expect(fetch).not.toHaveBeenCalled();
  await page.getByRole("link", { name: "PR link" }).hover();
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
  await using _screen = await renderCard({ ...preview, mergeCommitSha: later }, { desktop: true });
  await page.getByRole("link", { name: "PR link" }).hover();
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
    data: Schema.decodeSync(PullRequestPreview)(preview),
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
    await using _screen = await renderCard(data, {
      offline: offline ?? false,
      missingStamp: missingStamp ?? false,
    });
    await page.getByRole("link", { name: "PR link" }).hover();
    await expect.element(status(preview.title)).toBeVisible();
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
