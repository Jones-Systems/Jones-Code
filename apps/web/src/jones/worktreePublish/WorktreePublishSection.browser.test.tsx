/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  WORKTREE_PUBLISH_OUTCOME_UNKNOWN,
  WORKTREE_PUBLISH_VERSION,
  type WorktreePublishOwnerDecideInput,
  type WorktreePublishOwnerItem,
  type WorktreePublishOwnerListResult,
  type WorktreePublishPolicySnapshot,
  type WorktreePublishPolicyUpdateInput,
} from "@t3tools/contracts/jones/worktreePublish";
import { describe, expect, it, vi } from "vite-plus/test";

import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { WorktreePublishNotifications } from "./WorktreePublishNotifications";
import { WorktreePublishSection } from "./WorktreePublishSection";
import { WorktreePublishSettings } from "./WorktreePublishSettings";

const laptop = EnvironmentId.make("laptop-env-1");
const sha = "a".repeat(40);
const digest = "b".repeat(64);
const checkoutId = "c".repeat(64);
const repoFp = "d".repeat(64);

const mockState = vi.hoisted(() => ({
  listResult: null as WorktreePublishOwnerListResult | null,
  policySnapshot: null as WorktreePublishPolicySnapshot | null,
  decisions: [] as Array<{
    readonly requestId: string;
    readonly input: WorktreePublishOwnerDecideInput;
  }>,
  policyUpdates: [] as WorktreePublishPolicyUpdateInput[],
  reclaims: [] as Array<{ readonly fenceId: string; readonly fastForward: boolean | undefined }>,
  canWrite: true,
  toasts: new Map<string, { readonly title: string; readonly onClose?: () => void }>(),
  shownToasts: 0,
  reads: 0,
}));

vi.mock(import("~/components/ui/toast"), async (original) => ({
  ...(await original()),
  toastManager: {
    add: (toast: { readonly title: string; readonly onClose?: () => void }) => {
      const id = `toast-${(mockState.shownToasts += 1)}`;
      mockState.toasts.set(id, toast);
      return id;
    },
    close: (id: string) => {
      const toast = mockState.toasts.get(id);
      mockState.toasts.delete(id);
      toast?.onClose?.();
    },
  } as never,
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    serverConfig: {
      environment: {
        capabilities: {
          worktreePublishVersion: WORKTREE_PUBLISH_VERSION,
        },
      },
    },
  })) as never,
  useEnvironments: (() => ({
    environments: [{ environmentId: laptop, displayLabel: "Laptop" }],
  })) as never,
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => mockState.canWrite,
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [
    {
      id: ProjectId.make("proj-1"),
      title: "Website",
      workspaceRoot: "/team/web",
      environmentId: laptop,
    },
    {
      id: ProjectId.make("proj-2"),
      title: "Website",
      workspaceRoot: "/staging/web",
      environmentId: laptop,
    },
    {
      id: ProjectId.make("proj-3"),
      title: "Website",
      workspaceRoot: "/team/web",
      environmentId: laptop,
    },
  ]) as never,
}));

vi.mock(import("~/hooks/useSidebarProjectGroups"), () => ({
  useSidebarProjectGroups: () => [],
}));

vi.mock(import("./api"), () => ({
  worktreePublishApi: {
    listRequests: async (
      _envId: EnvironmentId,
      options?: {
        readonly afterRevision?: number;
        readonly waitMs?: number;
        readonly signal?: AbortSignal;
      },
    ) => {
      mockState.reads += 1;
      if (options?.afterRevision !== undefined) {
        // Hold long-poll until abort in browser test
        await new Promise((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      return mockState.listResult!;
    },
    getRequest: async (_envId: EnvironmentId, requestId: string) =>
      mockState.listResult!.items.find((i) => i.requestId === requestId)!,
    decide: async (
      _envId: EnvironmentId,
      requestId: string,
      input: WorktreePublishOwnerDecideInput,
    ) => {
      mockState.decisions.push({ requestId, input });
      const current = mockState.listResult!.items.find((i) => i.requestId === requestId)!;
      const updated: WorktreePublishOwnerItem = {
        ...current,
        // A server cannot deny what may already have been sent.
        ...(input.decision === "deny" && current.status === "executing"
          ? { status: "failed", failureCode: WORKTREE_PUBLISH_OUTCOME_UNKNOWN }
          : { status: input.decision === "deny" ? "denied" : "published" }),
        revision: current.revision + 1,
        decision: input.decision,
        decidedBy: "owner",
        result:
          input.decision === "deny"
            ? null
            : {
                repository: repoFp,
                remoteName: "origin",
                remoteDisplay: "github.com/jones-systems/jones-code",
                ref: "refs/heads/jones-transfer/feat-demo-wtp1",
                branch: "feat/demo",
                sha,
                baseCommit: sha,
                stagedCommit: sha,
                workingCommit: sha,
                mode: "wip_snapshot",
                ownership: "origin",
                omissionCounts: [{ reason: "secret_suspected", count: 1 }],
                includedUntrackedCount: input.approvedUntrackedPaths?.length ?? 0,
                publishedAt: "2026-12-06T00:00:00.000Z",
                fenceId: null,
                fenceGeneration: null,
                mayHoldUnreviewedCommits: true,
              },
      };
      mockState.listResult = {
        ...mockState.listResult!,
        revision: mockState.listResult!.revision + 1,
        pendingCount: 0,
        items: [updated],
      };
      return { item: updated, stale: false };
    },
    getPolicy: async () => mockState.policySnapshot!,
    updatePolicy: async (_envId: EnvironmentId, input: WorktreePublishPolicyUpdateInput) => {
      mockState.policyUpdates.push(input);
      if (input.kind === "environment") {
        mockState.policySnapshot = {
          ...mockState.policySnapshot!,
          autoPublishEnabled: input.autoPublishEnabled,
          settingsRevision: mockState.policySnapshot!.settingsRevision + 1,
        };
      } else {
        mockState.policySnapshot = {
          ...mockState.policySnapshot!,
          policies: mockState.policySnapshot!.policies.map((p) =>
            p.sessionId === input.sessionId
              ? {
                  ...p,
                  mode: input.mode,
                  excludedProjectIds: input.excludedProjectIds,
                  revision: p.revision + 1,
                }
              : p,
          ),
        };
      }
      return mockState.policySnapshot!;
    },
    reclaimTakeover: async (
      _envId: EnvironmentId,
      fenceId: string,
      input: { readonly fastForward?: boolean },
    ) => {
      mockState.reclaims.push({ fenceId, fastForward: input.fastForward });
      const fence = mockState.listResult!.activeFences.find((f) => f.fenceId === fenceId)!;
      mockState.listResult = { ...mockState.listResult!, activeFences: [] };
      return {
        fence: { ...fence, state: "reclaimed" as const, generation: fence.generation + 1 },
        fastForwarded: input.fastForward === true,
        localDiverged: false,
        warning: null,
      };
    },
  },
}));

const pendingItem: WorktreePublishOwnerItem = {
  requestId: "wtp_test1",
  sessionId: AuthSessionId.make("sess-mini"),
  requesterLabel: "Mac Mini",
  requesterEnvironmentId: EnvironmentId.make("mini-env"),
  requesterThreadId: ThreadId.make("mini-thread-1"),
  threadId: ThreadId.make("laptop-thread-1"),
  projectId: ProjectId.make("proj-1"),
  checkoutId,
  intent: "snapshot",
  content: "commits_and_wip",
  suggestedUntrackedPaths: ["notes.md"],
  reason: "Need dirty changes on Mini for UI check",
  status: "pending",
  revision: 1,
  decision: null,
  decidedBy: null,
  preflight: {
    inspectedAt: "2026-12-06T00:00:00.000Z",
    checkoutId,
    projectId: ProjectId.make("proj-1"),
    projectTitle: "Jones Code",
    branch: "feat/demo",
    headSha: sha,
    remoteName: "origin",
    remoteDisplay: "github.com/jones-systems/jones-code",
    remoteVisibility: "unknown",
    remoteTipSha: null,
    unpushedCount: 2,
    unpushedSubjects: ["abc1234 feat: initial work", "def5678 fix: follow-up"],
    isFastForward: true,
    isDefaultBranch: false,
    hasDirtyTracked: true,
    stagedFiles: [{ path: "src/app.ts", status: "modified", sizeBytes: 120 }],
    unstagedFiles: [{ path: "src/view.tsx", status: "modified", sizeBytes: 240 }],
    untrackedCandidates: [
      { path: "notes.md", status: "untracked", sizeBytes: 80, suggested: true },
    ],
    omittedFiles: [{ path: ".env", reason: "protected_path" }],
    ignoredCount: 1,
    secretWarnings: [],
    blockers: [],
    activeConsumers: [],
    existingFence: null,
    bindingDigest: digest,
  },
  bindingDigest: digest,
  approvedUntrackedPaths: [],
  result: null,
  failureCode: null,
  denyReason: null,
  staleCount: 0,
  createdAt: "2026-12-06T00:00:00.000Z",
  updatedAt: "2026-12-06T00:00:00.000Z",
  expiresAt: "2026-12-07T00:00:00.000Z",
  terminalAt: null,
};

describe("WorktreePublish alert", () => {
  const openAlerts = () => [...mockState.toasts.values()].map((toast) => toast.title);
  const alert = "Worktree publish request on Laptop";

  async function reconnect(screen: Awaited<ReturnType<typeof render>>) {
    mockState.canWrite = false;
    await screen.rerender(<WorktreePublishNotifications key="alerts" />);
    await expect.poll(openAlerts).toEqual([]);
    mockState.canWrite = true;
    await screen.rerender(<WorktreePublishNotifications key="alerts" />);
  }

  it.each([
    { shown: "comes back after a lost connection", dismissed: false, after: [alert] },
    { shown: "stays away when it was dismissed", dismissed: true, after: [] },
  ])("$shown", async ({ dismissed, after }) => {
    mockState.listResult = { revision: 1, pendingCount: 1, items: [], activeFences: [] };
    mockState.canWrite = true;
    mockState.toasts.clear();
    await using screen = await render(<WorktreePublishNotifications key="alerts" />);
    await expect.poll(openAlerts).toEqual([alert]);
    if (dismissed) {
      const [id, toast] = [...mockState.toasts][0]!;
      mockState.toasts.delete(id);
      toast.onClose?.();
    }

    const reads = mockState.reads;
    await reconnect(screen);

    // The second read of a connection waits for the next change, so the first one is handled.
    await expect.poll(() => mockState.reads).toBe(reads + 2);
    expect(openAlerts()).toEqual(after);
  });
});

describe("WorktreePublish UI", () => {
  it("lets the owner end a request whose outcome is not known, and shows it as unknown", async () => {
    mockState.decisions.length = 0;
    mockState.listResult = {
      revision: 1,
      pendingCount: 0,
      items: [{ ...pendingItem, status: "executing", decision: "push_branch", decidedBy: "owner" }],
      activeFences: [],
    };
    await using screen = await render(
      <WorktreePublishSection environmentId={laptop} label="MacBook Pro" />,
    );

    await screen.getByRole("button", { name: "End as unknown" }).click();
    await expect.element(screen.getByText(/Check the remote before you publish/)).toBeVisible();
    await expect.element(screen.getByText("unknown", { exact: true })).toBeVisible();
    expect(mockState.decisions.map(({ input }) => input.decision)).toEqual(["deny"]);
    expect(screen.container.textContent).not.toContain("failed");
  });

  it("lets the owner open every file and commit that is sent", async () => {
    const files = Array.from({ length: 13 }, (_, index) => `src/file-${index + 1}.ts`);
    const commits = Array.from({ length: 9 }, (_, index) => `abc000${index + 1} change`);
    mockState.listResult = {
      revision: 1,
      pendingCount: 1,
      items: [
        {
          ...pendingItem,
          preflight: {
            ...pendingItem.preflight!,
            unpushedCount: commits.length,
            unpushedSubjects: commits,
            stagedFiles: files.map((path) => ({ path, status: "added", sizeBytes: null })),
            stagedCount: files.length,
            unstagedFiles: [],
            unstagedCount: 0,
          },
        },
      ],
      activeFences: [],
    };
    await using screen = await render(
      <WorktreePublishSection environmentId={laptop} label="MacBook Pro" />,
    );

    const lastFile = screen.getByText("[added] src/file-13.ts");
    const lastCommit = screen.getByText("abc0009 change");
    await expect.element(screen.getByText("[added] src/file-12.ts")).toBeVisible();
    await expect.element(lastFile).not.toBeInTheDocument();
    await expect.element(lastCommit).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Show all" }).first().click();
    await expect.element(lastCommit).toBeVisible();
    await screen.getByRole("button", { name: "Show all" }).click();
    await expect.element(lastFile).toBeVisible();
    mockState.decisions.length = 0;
    await screen.getByRole("button", { name: "Push WIP snapshot" }).click();
    await expect.poll(() => mockState.decisions).toHaveLength(1);
    expect(mockState.decisions[0]!.input).toMatchObject({
      decision: "push_wip_snapshot",
      fullListAvailable: true,
    });
  });

  it.each([
    ["files", { stagedCount: 501 }, /changed files are missing/, true],
    ["commits", { unpushedCount: 21 }, /commits are missing/, false],
  ] as const)(
    "does not publish when a list of %s was cut short",
    async (_list, cut, notice, canPushBranch) => {
      mockState.listResult = {
        revision: 1,
        pendingCount: 1,
        items: [{ ...pendingItem, preflight: { ...pendingItem.preflight!, ...cut } }],
        activeFences: [],
      };
      await using screen = await render(
        <WorktreePublishSection environmentId={laptop} label="MacBook Pro" />,
      );

      await expect.element(screen.getByText(notice)).toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: "Push WIP snapshot" }))
        .toBeDisabled();
      expect(screen.getByRole("button", { name: "Push branch" }).element()).toHaveProperty(
        "disabled",
        !canPushBranch,
      );
    },
  );

  it("renders approval card with manifest, lets owner opt in safe untracked file, and submits Push WIP snapshot", async () => {
    mockState.decisions.length = 0;
    mockState.reclaims.length = 0;
    mockState.listResult = {
      revision: 1,
      pendingCount: 1,
      items: [pendingItem],
      activeFences: [
        {
          fenceId: "wtf_1",
          requestId: "wtp_prev",
          projectId: ProjectId.make("proj-1"),
          projectTitle: "Jones Code",
          branchRef: "refs/heads/feat/handed",
          branch: "feat/handed",
          checkoutId,
          holderSessionId: AuthSessionId.make("sess-mini"),
          holderLabel: "Mac Mini",
          state: "release_requested",
          generation: 2,
          handoffSha: sha,
          releaseSha: "e".repeat(40),
          residualLocalChanges: false,
          createdAt: "2026-12-06T00:00:00.000Z",
          updatedAt: "2026-12-06T00:00:00.000Z",
        },
      ],
    };

    await using screen = await render(
      <WorktreePublishSection environmentId={laptop} label="MacBook Pro" />,
    );

    await expect.element(screen.getByText("Worktree publish requests")).toBeVisible();
    await expect.element(screen.getByText("Mac Mini")).toBeVisible();
    await expect.element(screen.getByText("notes.md")).toBeVisible();
    await expect.element(screen.getByText(".env (protected_path)")).toBeVisible();
    await expect.element(screen.getByText(/default branch is checked again/)).toBeVisible();

    // Opt in safe untracked file notes.md and click Push WIP snapshot
    await screen.getByRole("checkbox").click();
    await screen.getByRole("button", { name: "Push WIP snapshot" }).click();

    await expect.poll(() => mockState.decisions.length).toBe(1);
    expect(mockState.decisions[0]).toEqual({
      requestId: "wtp_test1",
      input: {
        decision: "push_wip_snapshot",
        expectedBindingDigest: digest,
        fullListAvailable: true,
        approvedUntrackedPaths: ["notes.md"],
      },
    });
    await expect
      .element(screen.getByText(/refs\/heads\/jones-transfer\/feat-demo-wtp1/))
      .toBeVisible();
    await expect.element(screen.getByText(/commits that the review did not show/)).toBeVisible();

    // Click Reclaim & fast-forward on the active handover row
    await screen.getByRole("button", { name: "Reclaim & fast-forward" }).click();
    await expect.poll(() => mockState.reclaims.length).toBe(1);
    expect(mockState.reclaims[0]).toEqual({ fenceId: "wtf_1", fastForward: true });
  });

  it("renders policy settings and updates environment auto-publish toggle and link mode", async () => {
    mockState.policyUpdates.length = 0;
    mockState.policySnapshot = {
      autoPublishEnabled: false,
      settingsRevision: 0,
      policies: [
        {
          sessionId: AuthSessionId.make("sess-mini"),
          label: "Mac Mini",
          mode: "ask_owner",
          excludedProjectIds: [ProjectId.make("proj-1")],
          revision: 0,
          updatedAt: null,
        },
      ],
      activeFences: [],
    };

    await using screen = await render(
      <div style={{ width: 280 }}>
        <WorktreePublishSettings environmentId={laptop} />
      </div>,
    );
    await expect.element(screen.getByText("Inbound worktree publish requests")).toBeVisible();
    await screen.getByRole("switch", { name: "Allow automatic worktree publishing" }).click();
    await expect.poll(() => mockState.policyUpdates.length).toBe(1);
    expect(mockState.policyUpdates[0]).toEqual({
      kind: "environment",
      autoPublishEnabled: true,
      expectedRevision: 0,
    });
    await screen.getByText("Excluded projects (1)").click();
    await expect.element(screen.getByRole("checkbox", { name: /proj-1/ })).toBeChecked();
    await expect.element(screen.getByRole("checkbox", { name: /proj-3/ })).not.toBeChecked();
    const staging = screen.getByRole("checkbox", { name: /staging/ });
    await staging.click();
    await expect.element(staging).toBeChecked();
    await expect.element(screen.getByText("Excluded projects (2)")).toBeVisible();
    await screen.getByRole("combobox", { name: "Worktree publish policy for Mac Mini" }).click();
    await page.getByRole("option", { name: "Deny all publish requests" }).click();
    await expect
      .poll(() => mockState.policyUpdates[2])
      .toEqual({
        kind: "link",
        sessionId: "sess-mini",
        mode: "deny",
        expectedRevision: 1,
        excludedProjectIds: ["proj-1", "proj-2"],
      });
    await expect.element(staging).toBeEnabled();
    (staging.element() as HTMLElement).focus();
    await userEvent.keyboard(" ");
    await expect.element(staging).not.toBeChecked();
    expect(mockState.policyUpdates[3]).toMatchObject({
      mode: "deny",
      excludedProjectIds: ["proj-1"],
    });
    const section = screen.container.querySelector("section")!;
    expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth);
  });
});
