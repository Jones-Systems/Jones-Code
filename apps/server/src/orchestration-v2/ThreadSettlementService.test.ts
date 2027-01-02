// oxlint-disable t3code/no-mock-soup-in-tests -- Jones settlement coverage kept from the Jones
// version; its fixtures predate this rule and stub only boundary services.
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  EventId,
  NodeId,
  ProviderThreadId,
  MessageId,
  RuntimeRequestId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { GitManagerError } from "@t3tools/contracts/git";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Notification,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  PullRequestUnavailableError,
  type PullRequestSummary,
} from "@t3tools/contracts/pullRequest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ContractServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { assert, describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as GitManager from "../git/GitManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { unusedCorePorts } from "../jones/testing/UnusedCorePorts.testkit.ts";
import * as DependencyChanges from "../jones/threadResultDependencies/DependencyChanges.ts";
import { makeUsageLimitRecoveryStore } from "../jones/usageLimitRecovery/Store.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

type SettlementShell = OrchestrationV2ThreadShell &
  Pick<
    ProjectionStore.ProjectionSettlementCandidate,
    "latestResumingMessageAt" | "latestUserAuthoredMessageAt"
  >;

function shell(overrides: Partial<SettlementShell> = {}): SettlementShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    latestUserAuthoredMessageAt: overrides.latestUserMessageAt ?? null,
    latestResumingMessageAt: overrides.latestUserMessageAt ?? null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

function persistedLink(
  state: "open" | "merged" | null,
  linkedAt: DateTime.Utc,
): NonNullable<SettlementShell["pullRequests"]>[number] {
  return {
    host: "example.test",
    repository: "owner/repository",
    number: 42,
    url: "https://example.test/owner/repository/pull/42",
    source: "manual",
    linkedAt: DateTime.formatIso(linkedAt),
    snapshot:
      state === null
        ? null
        : {
            state,
            title: "Pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: DateTime.formatIso(linkedAt),
            syncedAt: DateTime.formatIso(linkedAt),
            ...(state === "merged" && { mergedAt: DateTime.formatIso(at(-1_000)) }),
          },
    stack: null,
  };
}

describe("isAutoSettlementCandidate", () => {
  it("settles a thread whose only background work is a command left running", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "dev", kind: "command", description: "vp run dev --share" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(true);
    // A pull request watch whose checks finished holds nothing, yet still keeps the thread.
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("keeps snoozed threads snoozed until a fresh failure or timer wake", () => {
    const snoozed = shell({
      snoozedUntil: at(60 * 60 * 1_000),
      snoozedAt: at(-60 * 60 * 1_000),
    });
    expect(ThreadSettlementService.isSnoozed(snoozed, NOW_MS)).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-30 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-2 * 60 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: snoozed.snoozedAt }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: null }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(shell({ ...snoozed, snoozedUntil: at(-1) }), NOW_MS),
    ).toBe(false);
  });
});

describe("resolveAutoSettlementAt", () => {
  it("holds a finished PR for a live monitor without changing inactivity settlement", () => {
    const input = {
      thread: shell({ pendingBackgroundTasks: [{ taskId: "progress", kind: "monitor" }] }),
      nowMs: NOW_MS,
      autoSettleOnMerge: true,
      autoSettleAfterDays: 7,
    };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "closed", closedAt: DateTime.formatIso(at(-1)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, pullRequest: null }),
    ).toEqual(input.thread.createdAt);
  });

  it("keeps a planning thread active when the agent merges a PR from another checkout", () => {
    const link = { ...persistedLink("merged", at(-5 * 60_000)), source: "agent" as const };
    const thread = shell({
      branch: "planning",
      latestUserMessageAt: at(-6 * 60_000),
      latestRunCompletedAt: at(-100),
      pullRequests: [link],
    });
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 7,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();

    const upper = {
      ...link,
      number: 43,
      url: "https://example.test/owner/repository/pull/43",
      snapshot: {
        ...link.snapshot!,
        baseBranch: "feature",
        headBranch: "follow-up",
        mergedAt: DateTime.formatIso(at(-500)),
      },
    };
    const optedOut = {
      ...thread,
      pullRequests: [link, upper],
      settleOnMerge: { "example.test/owner/repository#42": false },
    };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: optedOut }),
    ).toBeNull();

    const requested = { ...thread, settleOnMerge: { "example.test/owner/repository#42": true } };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: requested }),
    ).toEqual(thread.latestRunCompletedAt);
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: requested,
        autoSettleOnMerge: false,
      }),
    ).toBeNull();

    const review = { ...link, reviewTarget: true };
    const worktree = {
      ...thread,
      branch: "review/pr-42",
      worktreePath: "/reviews/pr-42",
      branchPullRequest: null,
    };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review] },
      }),
    ).toEqual(thread.latestRunCompletedAt);
    const open = { ...persistedLink("open", at(-60_000)), number: 43 };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review, open] },
      }),
    ).toBeNull();

    // A checked-out fork can have a different local branch name.
    const branchPullRequest = { ...link, projectId: thread.projectId };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...thread, branchPullRequest },
      }),
    ).toEqual(thread.latestRunCompletedAt);
  });

  it("keeps threads with a PR from inactivity settlement only when asked", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        linkedPullRequest: {
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          number: 1,
          url: "https://example.test/owner/repo/pull/1",
        },
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: false,
      }),
    ).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
      }),
    ).toEqual(at(-4 * DAY_MS));
  });

  it("settles an idle thread with an open persisted link only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [{ ...persistedLink("open", at(-5 * DAY_MS)), source: "agent" }],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
    // Even a PR from another checkout keeps the thread's own merge from settling it.
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        autoSettleAfterDays: null,
      }),
    ).toBeNull();
  });

  it("settles an idle thread whose link was never synced only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [persistedLink(null, at(-5 * DAY_MS))],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
  });

  it("uses the latest activity time when the inactivity window elapses", () => {
    const idle = shell({
      latestUserMessageAt: at(-4 * DAY_MS),
      latestRunRequestedAt: at(-4 * DAY_MS),
      latestRunStartedAt: at(-4 * DAY_MS),
      latestRunCompletedAt: at(-3 * DAY_MS),
    });
    const input = {
      thread: idle,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: 5 }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: null }),
    ).toBeNull();
  });

  it("anchors an empty thread's inactivity at its creation time", () => {
    const input = {
      thread: shell({ createdAt: at(-3 * DAY_MS) }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell({ createdAt: at(-DAY_MS) }),
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...input.thread, lastSnoozeWakeAt: at(-DAY_MS) },
      }),
    ).toBeNull();
  });

  it.each(["manual", "timer"])("restarts inactivity on a %s snooze wake", (wake) => {
    const thread = {
      ...shell({ latestRunCompletedAt: at(-4 * DAY_MS) }),
      ...(wake === "manual"
        ? { lastSnoozeWakeAt: at(-1_000) }
        : { snoozedAt: at(-3 * DAY_MS), snoozedUntil: at(-1_000) }),
    };
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 1,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, nowMs: NOW_MS + DAY_MS }),
    ).toEqual(at(-1_000));
  });

  it("settles on merge only after the user's last action and preserves the activity time", () => {
    const thread = shell({
      latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunCompletedAt: at(-90 * 60 * 1_000),
    });
    const input = {
      thread,
      pullRequest: {
        state: "merged" as const,
        mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)),
      },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-90 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleOnMerge: false }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * 60 * 60 * 1_000)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell(),
        pullRequest: { state: "closed", closedAt: DateTime.formatIso(at(-1)) },
        autoSettleOnMerge: false,
      }),
    ).toEqual(shell().createdAt);
  });
});

const NOW = "2026-08-28T12:00:00.000Z";
const PROJECT_ID = ProjectId.make("settlement-project");

type AutoSettleCommand = Extract<OrchestrationV2Command, { readonly type: "thread.auto-settle" }>;

const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(1));

function makeProject(
  id: ProjectId = PROJECT_ID,
  workspaceRoot = "/workspace/project",
): OrchestrationProjectShell {
  return {
    id,
    title: `Project ${id}`,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: NOW,
  };
}

function makeThread(id: string, overrides: Partial<SettlementShell> = {}): SettlementShell {
  return shell({
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title: id,
    createdAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    latestUserMessageAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    ...overrides,
  });
}

type SettlementSnapshot = Omit<OrchestrationV2ShellSnapshot, "threads"> & {
  readonly threads: ReadonlyArray<SettlementShell>;
};

function makeSnapshot(
  threads: ReadonlyArray<SettlementShell>,
  projects: ReadonlyArray<OrchestrationProjectShell> = [makeProject()],
): SettlementSnapshot {
  return {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects,
    threads,
    archivedThreads: [],
  };
}

function makePullRequestSummary(input: {
  readonly projectId: ProjectId;
  readonly repository: string;
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  readonly updatedAt?: string;
}): PullRequestSummary {
  return {
    provider: SourceControlProviderKind.make("github"),
    projectId: input.projectId,
    repository: input.repository,
    number: input.number,
    title: "Pull request",
    url: `https://example.test/${input.repository}/pull/${input.number}`,
    state: input.state,
    headBranch: "feature",
    baseBranch: "main",
    updatedAt: input.updatedAt ?? NOW,
  };
}

function makeBranchPullRequest(state: "open" | "closed" | "merged") {
  return {
    number: 42,
    title: "Pull request",
    url: "https://example.test/owner/repository/pull/42",
    baseRef: "main",
    headRef: "feature",
    state,
    repositoryKey: "example.test/owner/repository",
    updatedAt: NOW,
    closedAt: state === "closed" ? NOW : null,
    mergedAt: state === "merged" ? NOW : null,
  } satisfies GitManager.GitBranchPullRequest;
}

// GitManager rereads git state on request, and by default whenever its
// remembered answer is merged or closed.
function readsFreshGitState(
  options: Parameters<GitManager.GitManager["Service"]["branchPullRequest"]>[1],
): boolean {
  return (
    options?.refresh === true ||
    options?.freshGitState === true ||
    options?.confirmTerminal !== false
  );
}

interface HarnessOptions {
  readonly snapshot: SettlementSnapshot;
  readonly settings?: ContractServerSettings;
  readonly branchPullRequest?: GitManager.GitManager["Service"]["branchPullRequest"];
  readonly pullRequestSummary?: PullRequestService.PullRequestService["Service"]["summary"];
  readonly resolveRepositoryIdentity?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]["resolve"];
  readonly existingWorktreePaths?: ReadonlyArray<string>;
  readonly unreadablePaths?: ReadonlyArray<string>;
  readonly onExists?: (path: string) => Effect.Effect<void>;
  readonly onDispatch?: (command: AutoSettleCommand) => Effect.Effect<void>;
  readonly getThreadEventSequence?: Orchestrator.OrchestratorV2Shape["getThreadEventSequence"];
  readonly onScriptRun?: (
    input: ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput,
  ) => Effect.Effect<ProjectSetupScriptRunner.ProjectSetupScriptRunnerResult | void>;
  readonly onCloseIdle?: () => Effect.Effect<void>;
  readonly acquireDomainEvents?: Orchestrator.OrchestratorV2Shape["acquireDomainEvents"];
  readonly onMerges?: Effect.Effect<void>;
  readonly onSettingsChanges?: Effect.Effect<void>;
  readonly onRefreshes?: Effect.Effect<void>;
  readonly dependencyChanges?: DependencyChanges.DependencyChanges["Service"];
  readonly hasActiveSubprocess?: (input: { readonly threadId: string }) => Effect.Effect<boolean>;
  readonly currentThreads?: ReadonlyArray<OrchestrationV2AppThread>;
  readonly projections?: ProjectionStore.ProjectionStoreV2Shape;
  readonly useRecoveryStore?: boolean;
}

const makeHarness = Effect.fn("makeThreadSettlementHarness")(function* (options: HarnessOptions) {
  const activation = yield* Deferred.make<void>();
  const snapshots = yield* Ref.make(options.snapshot);
  const snapshotReadCount = yield* Ref.make(0);
  const snapshotReads = yield* Queue.unbounded<number>();
  const candidateReads = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
  const settings = yield* Ref.make(options.settings ?? DEFAULT_SERVER_SETTINGS);
  const settingsReadCount = yield* Ref.make(0);
  const settingsChanges = yield* PubSub.unbounded<ContractServerSettings>();
  const mergedPullRequests = yield* PubSub.unbounded<PullRequestService.PullRequestMergeEvent>();
  const pullRequestRefreshes = yield* PubSub.unbounded<number>();
  const commands = yield* Ref.make<ReadonlyArray<AutoSettleCommand>>([]);
  const branchCalls = yield* Ref.make<
    ReadonlyArray<{ readonly cwd: string; readonly branch: string }>
  >([]);
  const summaryCalls = yield* Ref.make<
    ReadonlyArray<{
      readonly projectId: ProjectId;
      readonly repository: string;
      readonly number: number;
    }>
  >([]);
  const summaryRecovery = yield* Ref.make<ReadonlyArray<boolean | undefined>>([]);
  const invalidatedCwds = yield* Ref.make<ReadonlyArray<string>>([]);
  const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
  const scope = yield* Effect.scope;
  const observedEvents = yield* Queue.unbounded<EventId>();
  const closedIdle = yield* Queue.unbounded<{ readonly threadId: string }>();
  const scriptRuns =
    yield* Queue.unbounded<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput>();

  const updateSettings = (patch: ServerSettingsPatch) =>
    Effect.gen(function* () {
      const next = applyServerSettingsPatch(yield* Ref.get(settings), patch);
      yield* Ref.set(settings, next);
      yield* PubSub.publish(settingsChanges, next);
      return next;
    });

  const branchPullRequest: GitManager.GitManager["Service"]["branchPullRequest"] = (
    input,
    lookupOptions,
  ) =>
    Ref.update(branchCalls, (calls) => [...calls, input]).pipe(
      Effect.andThen(options.branchPullRequest?.(input, lookupOptions) ?? Effect.succeed(null)),
    );
  const pullRequestSummary: PullRequestService.PullRequestService["Service"]["summary"] = (
    input,
    readOptions,
  ) =>
    Effect.gen(function* () {
      yield* Ref.update(summaryCalls, (calls) => [...calls, input]);
      yield* Ref.update(summaryRecovery, (values) => [
        ...values,
        readOptions?.recoverTransientFailure,
      ]);
      return yield* (
        options.pullRequestSummary?.(input, readOptions) ??
        Effect.succeed(
          makePullRequestSummary({
            ...input,
            state: "open",
          }),
        )
      );
    });

  const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) => {
    if (command.type !== "thread.auto-settle") {
      return Effect.die(new Error(`Unexpected command: ${command.type}`));
    }
    return Ref.update(commands, (recorded) => [...recorded, command]).pipe(
      Effect.andThen(options.onDispatch?.(command) ?? Effect.void),
      Effect.as({ sequence: 1, storedEvents: [] }),
    );
  };

  const serverSettings = ServerSettings.ServerSettingsService.of({
    start: Effect.void,
    ready: Effect.void,
    getSettings: Ref.update(settingsReadCount, (count) => count + 1).pipe(
      Effect.andThen(Ref.get(settings)),
    ),
    updateSettings,
    updateProviderInstance: () => Effect.die("Unexpected provider mutation"),
    updateProjectSettingsOverrides: () => Effect.die("Unexpected project overrides"),
    updateProjectMcpServer: () => Effect.die("Unexpected MCP server update"),
    withSettingsSnapshot: (use) => Ref.get(settings).pipe(Effect.flatMap(use)),
    streamChanges: Stream.fromPubSub(settingsChanges),
    subscribeChanges: PubSub.subscribe(settingsChanges).pipe(
      Effect.map((subscription) =>
        Stream.unwrap(
          Effect.as(
            options.onSettingsChanges ?? Effect.void,
            Stream.fromSubscription(subscription),
          ),
        ),
      ),
    ),
  });

  const layerDependencies = Layer.mergeAll(
    PendingSettleScripts.layer,
    Layer.mock(ProjectStore.ProjectStoreV2)({
      listShells: () => Ref.get(snapshots).pipe(Effect.map((snapshot) => snapshot.projects)),
      getShell: (projectId) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            Option.fromNullishOr(snapshot.projects.find((project) => project.id === projectId)),
          ),
        ),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadRecords: (id) =>
        Effect.succeed(
          ProjectionStore.emptyProjection({
            payload: appThread(id, null),
            occurredAt: DateTime.makeUnsafe(NOW),
          }),
        ),
      getThreadsWithPullRequests: (_threadId, readOptions) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            snapshot.threads
              .filter(
                (thread) => readOptions?.includeArchived === true || thread.archivedAt === null,
              )
              .map((thread) => ({ ...thread, pullRequests: thread.pullRequests ?? [] })),
          ),
        ),
      ...options.projections,
      getSettlementCandidates: (threadId) =>
        Ref.update(candidateReads, (reads) => [...reads, threadId]).pipe(
          Effect.andThen(Ref.updateAndGet(snapshotReadCount, (count) => count + 1)),
          Effect.tap((count) => Queue.offer(snapshotReads, count)),
          Effect.andThen(
            options.projections?.getSettlementCandidates(threadId) ??
              Ref.get(snapshots).pipe(
                Effect.map((snapshot) =>
                  threadId === undefined
                    ? snapshot.threads
                    : snapshot.threads.filter((thread) => thread.id === threadId),
                ),
              ),
          ),
        ),
      // Upstream holds a settle script while another open thread shares its worktree; these
      // fixtures' current threads are the worktree's only occupants.
      getShellSnapshot: (snapshotOptions) =>
        options.projections
          ? options.projections.getShellSnapshot(snapshotOptions)
          : Effect.succeed({
              snapshotSequence: 0,
              threads: (options.currentThreads ?? []).filter(
                (thread) =>
                  thread.archivedAt === null &&
                  thread.worktreePath === snapshotOptions?.worktreePath,
              ),
              archivedThreads: (options.currentThreads ?? []).filter(
                (thread) =>
                  thread.archivedAt !== null &&
                  thread.worktreePath === snapshotOptions?.worktreePath,
              ),
            } as never),
      getThread: (threadId) => {
        if (options.projections) return options.projections.getThread(threadId);
        const thread = options.currentThreads?.find((candidate) => candidate.id === threadId);
        return thread
          ? Effect.succeed(thread)
          : Effect.die(new Error(`Unexpected thread read: ${threadId}`));
      },
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      ...unusedCorePorts(),
      getThreadEventSequence: options.getThreadEventSequence ?? (() => Effect.succeed(0)),
      acquireDomainEvents:
        options.acquireDomainEvents ??
        PubSub.subscribe(domainEvents).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.map((subscription) =>
            Stream.fromSubscription(subscription).pipe(
              Stream.tap((event) => Queue.offer(observedEvents, event.id)),
            ),
          ),
        ),
      dispatch,
    }),
    Layer.mock(TerminalManager.TerminalManager)({
      closeOnSettle: (input) =>
        Queue.offer(closedIdle, input).pipe(Effect.andThen(options.onCloseIdle?.() ?? Effect.void)),
      hasActiveSubprocess: (input) => options.hasActiveSubprocess?.(input) ?? Effect.succeed(false),
    }),
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
      runForThread: (input) =>
        Queue.offer(scriptRuns, input).pipe(
          Effect.andThen(options.onScriptRun?.(input) ?? Effect.void),
          Effect.map((result) => result ?? ({ status: "no-script" } as const)),
        ),
    }),
    Layer.mock(GitManager.GitManager)({
      branchPullRequest,
      invalidateStatus: (cwd) => Ref.update(invalidatedCwds, (cwds) => [...cwds, cwd]),
    }),
    Layer.mock(PullRequestService.PullRequestService)({
      pollsChecks: () => false,
      summary: pullRequestSummary,
      subscribeMerges: PubSub.subscribe(mergedPullRequests).pipe(
        Effect.map((subscription) =>
          Stream.unwrap(
            Effect.as(options.onMerges ?? Effect.void, Stream.fromSubscription(subscription)),
          ),
        ),
      ),
      subscribeRefreshes: Stream.unwrap(
        Effect.as(options.onRefreshes ?? Effect.void, Stream.fromPubSub(pullRequestRefreshes)),
      ),
    }),
    Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
      resolve: options.resolveRepositoryIdentity ?? (() => Effect.succeed(null)),
    }),
    Layer.succeed(ServerSettings.ServerSettingsService, serverSettings),
    ...(options.dependencyChanges === undefined
      ? []
      : [Layer.succeed(DependencyChanges.DependencyChanges, options.dependencyChanges)]),
    Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
    FileSystem.layerNoop({
      exists: (path) =>
        options.unreadablePaths?.includes(path)
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "exists",
                pathOrDescriptor: path,
              }),
            )
          : (options.onExists?.(path) ?? Effect.void).pipe(
              Effect.as(options.existingWorktreePaths?.includes(path) ?? false),
            ),
    }),
    Path.layer,
  ).pipe(
    // Reuse the test's database, so what a harness stores outlives it as across a restart.
    Layer.provideMerge(
      Layer.unwrap(
        Effect.serviceOption(SqlClient.SqlClient).pipe(
          Effect.map(
            Option.match({
              onNone: () => SqlitePersistence.layerMemory,
              onSome: (sql) => Layer.succeed(SqlClient.SqlClient, sql),
            }),
          ),
        ),
      ),
    ),
  );
  // Retirement receipts need settlement intents written by the event store. The retirement
  // suites cover that path, so the other harnesses only use SQL for the queue.
  const settlement = options.useRecoveryStore
    ? ThreadSettlementService.make
    : ThreadSettlementService.make.pipe(
        Effect.updateContext(
          (context: Context.Context<Effect.Services<typeof ThreadSettlementService.make>>) =>
            Context.omit(SqlClient.SqlClient)(context),
        ),
      );

  return {
    activation,
    settings,
    snapshots,
    snapshotReadCount,
    settingsReadCount,
    snapshotReads,
    candidateReads,
    commands,
    branchCalls,
    summaryCalls,
    summaryRecovery,
    invalidatedCwds,
    closedIdle,
    scriptRuns,
    observedEvents,
    publishEvent: (event: OrchestrationV2DomainEvent) => PubSub.publish(domainEvents, event),
    updateSettings,
    publishRefresh: PubSub.publish(pullRequestRefreshes, 1),
    publishMerge: PubSub.publish(mergedPullRequests, {
      projectId: PROJECT_ID,
      repository: "owner/repository",
      number: 42,
      mergedAt: NOW,
    }),
    layer: Layer.effect(ThreadSettlementService.ThreadSettlementServiceV2, settlement).pipe(
      Layer.provideMerge(layerDependencies),
    ),
  };
});

const startHarness = Effect.fn("startThreadSettlementHarness")(function* (
  reactor: ThreadSettlementService.ThreadSettlementServiceV2["Service"],
  activation: Deferred.Deferred<void>,
  snapshotReads: Queue.Queue<number>,
) {
  yield* reactor.start();
  yield* Deferred.succeed(activation, undefined);
  yield* Queue.take(snapshotReads);
  yield* reactor.drain;
});

const projectionStoreSql = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const appThread = (
  id: string,
  settledOverride: OrchestrationV2AppThread["settledOverride"],
  worktreePath: string | null = null,
): OrchestrationV2AppThread => {
  const threadId = ThreadId.make(id);
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: PROJECT_ID,
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride,
    settledAt: settledOverride === "settled" ? DateTime.makeUnsafe(NOW) : null,
    lastVisitedAt: null,
    deletedAt: null,
  };
};
const settledEvent = (thread: OrchestrationV2AppThread): OrchestrationV2DomainEvent => ({
  type: "thread.settled",
  id: EventId.make(`event:settled:${thread.id}`),
  threadId: thread.id,
  occurredAt: DateTime.makeUnsafe(NOW),
  payload: thread,
});

describe("ThreadSettlementServiceV2 worker", () => {
  it.effect("settles a merged pull request stored only in the thread links", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("merged-link", {
        pullRequests: [
          {
            host: "example.test",
            repository: "owner/repository",
            number: 42,
            url: "https://example.test/owner/repository/pull/42",
            source: "manual",
            linkedAt: "2026-08-20T00:00:00.000Z",
            snapshot: {
              state: "merged",
              title: "Pull request",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: NOW,
              syncedAt: NOW,
              mergedAt: NOW,
            },
            stack: null,
          },
        ],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          thread.id,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("rechecks open recovery before settling a merged PR or a linked-environment task", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const recovery = makeUsageLimitRecoveryStore(sql);
      const linkedAt = DateTime.makeUnsafe("2026-08-20T00:00:00.000Z");
      const openLink = persistedLink("open", linkedAt);
      const mergedLink = {
        ...openLink,
        snapshot: { ...openLink.snapshot!, state: "merged" as const, mergedAt: NOW },
      };
      const ordinary = makeThread("recovery-with-pr", {
        status: "failed",
        pullRequests: [mergedLink],
      });
      const delegated = makeThread("recovery-delegated", {
        status: "failed",
        delegatedFrom: {
          environmentId: EnvironmentId.make("environment-elsewhere"),
          threadId: ThreadId.make("parent-elsewhere"),
          title: "Parent",
        },
      });
      const control = makeThread("pr-only", { pullRequests: [mergedLink] });
      const reset = DateTime.makeUnsafe(NOW);
      const exhausted = DateTime.add(reset, { hours: -1 });
      for (const thread of [ordinary, delegated, control]) {
        yield* projections.apply({
          type: "thread.created",
          id: EventId.make(`created:${thread.id}`),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload: {
            ...appThread(thread.id, null),
            createdAt: thread.createdAt,
            updatedAt: thread.updatedAt,
            ...(thread.pullRequests === undefined ? {} : { pullRequests: thread.pullRequests }),
            ...(thread.delegatedFrom === undefined ? {} : { delegatedFrom: thread.delegatedFrom }),
          },
        });
      }
      for (const [thread, resetAt] of [
        [ordinary, null],
        [delegated, reset],
      ] as const) {
        const origin = {
          threadId: thread.id,
          runId: RunId.make(`run:${thread.id}`),
          attemptId: RunAttemptId.make(`attempt:${thread.id}`),
          rootNodeId: NodeId.make(`root:${thread.id}`),
        };
        const providerThreadId = ProviderThreadId.make(`provider:${thread.id}`);
        yield* projections.apply({
          type: "run.updated",
          id: EventId.make(`failed-run:${thread.id}`),
          threadId: thread.id,
          occurredAt: exhausted,
          payload: {
            id: origin.runId,
            threadId: thread.id,
            ordinal: 1,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: thread.modelSelection,
            userMessageId: MessageId.make(`message:${thread.id}`),
            providerThreadId,
            rootNodeId: origin.rootNodeId,
            activeAttemptId: origin.attemptId,
            status: "failed",
            requestedAt: exhausted,
            startedAt: exhausted,
            completedAt: exhausted,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        yield* projections.apply({
          type: "run-attempt.updated",
          id: EventId.make(`failed:${thread.id}`),
          threadId: thread.id,
          occurredAt: exhausted,
          payload: {
            id: origin.attemptId,
            runId: origin.runId,
            attemptOrdinal: 1,
            rootNodeId: origin.rootNodeId,
            providerInstanceId: thread.providerInstanceId,
            providerThreadId,
            providerTurnId: null,
            reason: "initial",
            status: "failed",
            startedAt: exhausted,
            completedAt: exhausted,
          },
        });
        assert.isTrue(
          yield* recovery.recordFailure({
            ...origin,
            evidenceId: `error:${thread.id}`,
            observedAt: exhausted,
            resetAt,
          }),
        );
        if (resetAt !== null) {
          assert.isTrue(
            yield* recovery.arm({
              ...origin,
              generation: 1,
              at: exhausted,
              nextEligibleAt: resetAt,
            }),
          );
        }
      }
      expect((yield* projections.getSettlementCandidates()).map((thread) => thread.id)).toEqual([
        control.id,
      ]);
      expect(yield* projections.getSettlementCandidates(delegated.id)).toEqual([]);

      const terminals: string[] = [];
      const fixture = yield* makeHarness({
        // The candidate snapshot predates the recovery rows. The decision must recheck them.
        snapshot: makeSnapshot([ordinary, delegated, control]),
        useRecoveryStore: true,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: true,
        },
        hasActiveSubprocess: ({ threadId }) =>
          Effect.sync(() => {
            terminals.push(threadId);
            return false;
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          control.id,
        ]);
        expect(terminals).toEqual([control.id]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("settles an idle thread with an open persisted link on the inactivity sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("open-link", {
        pullRequests: [persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"))],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: 3,
          sidebarAutoSettleKeepPullRequests: false,
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          thread.id,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("keeps idle unlinked branch threads with an open PR under retention", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const earlier = "2026-08-19T00:00:00.000Z";
      const openPr = makeThread("idle-open", {
        branch: "open",
        latestUserMessageAt: DateTime.makeUnsafe(earlier),
      });
      const reused = makeThread("idle-reused", { branch: "reused" });
      const link = persistedLink("open", DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"));
      const reusedOwner = makeThread("archived-reused-owner", {
        branch: "reused",
        archivedAt: DateTime.makeUnsafe("2026-07-02T00:00:00.000Z"),
        pullRequests: [
          {
            ...link,
            snapshot: { ...link.snapshot!, state: "merged", mergedAt: "2026-07-01T00:00:00.000Z" },
          },
        ],
      });
      const noPr = makeThread("idle-none", { branch: "none" });
      const merged = makeThread("idle-merged", { branch: "merged" });
      const failed = makeThread("idle-failed", { branch: "failed" });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([openPr, reused, reusedOwner, noPr, merged, failed]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: 3,
          sidebarAutoSettleKeepPullRequests: true,
        },
        branchPullRequest: ({ branch, cwd }, options) =>
          branch === "open"
            ? Effect.succeed(makeBranchPullRequest("open"))
            : branch === "reused"
              ? Effect.succeed(
                  options?.freshGitState === true
                    ? { ...makeBranchPullRequest("open"), number: 43 }
                    : { ...makeBranchPullRequest("merged"), mergedAt: "2026-07-01T00:00:00.000Z" },
                )
              : branch === "merged"
                ? Effect.succeed({ ...makeBranchPullRequest("merged"), mergedAt: earlier })
                : branch === "failed"
                  ? Effect.fail(
                      new GitManagerError({
                        operation: "branchPullRequest",
                        cwd,
                        detail: "failed",
                      }),
                    )
                  : Effect.succeed(null),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId).toSorted(),
        ).toEqual([failed.id, merged.id, noPr.id]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("does not auto-settle a thread whose terminal has an active subprocess", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("active-terminal");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: 3,
        },
        hasActiveSubprocess: ({ threadId }) => Effect.succeed(threadId === thread.id),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("keeps a thread open when its terminal becomes busy during forge confirmation", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const busy = yield* Ref.make(false);
      const link = persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"));
      const thread = makeThread("busy-during-read", {
        pullRequests: [
          { ...link, snapshot: { ...link.snapshot!, state: "merged", mergedAt: NOW } },
        ],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
        pullRequestSummary: (input) =>
          Ref.set(busy, true).pipe(
            Effect.as({ ...makePullRequestSummary({ ...input, state: "merged" }), mergedAt: NOW }),
          ),
        hasActiveSubprocess: () => Ref.get(busy),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect(yield* Ref.get(busy)).toBe(true);
        expect(yield* Ref.get(fixture.commands)).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles only the project opted in while environment settlement is disabled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("project-opt-in", {
        latestRunCompletedAt: DateTime.makeUnsafe("2026-08-25T00:00:00.000Z"),
      });
      const other = makeThread("environment-off", { projectId: ProjectId.make("other-project") });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread, other]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
          projectSettingsOverrides: { [PROJECT_ID]: { sidebarAutoSettleAfterDays: 2 } },
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        const commands = yield* Ref.get(fixture.commands);
        expect(commands.map((command) => command.threadId)).toEqual([thread.id]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "drains idle subagents of a settled parent and retries busy children without PR lookups",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const parent = appThread("subagent-parent", "settled");
        const child = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) => ({
          ...appThread(id, null),
          branch: "feature",
          lineage: {
            rootThreadId: parent.id,
            parentThreadId: parent.id,
            relationshipToParent: "subagent" as const,
          },
          ...overrides,
        });
        const empty = child("empty");
        const recent = child("recent");
        const busy = child("busy");
        const marker = appThread("marker", "settled");
        for (const thread of [
          parent,
          empty,
          recent,
          busy,
          marker,
          child("pinned", { pinnedAt: DateTime.makeUnsafe(NOW) }),
          child("opted-out", { autoSettleDisabledAt: DateTime.makeUnsafe(NOW) }),
        ]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        const run = (threadId: ThreadId, status: "running" | "completed"): OrchestrationV2Run => ({
          id: RunId.make(`run:${threadId}`),
          threadId,
          ordinal: 1,
          providerInstanceId: parent.providerInstanceId,
          modelSelection: parent.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message:${threadId}`),
          rootNodeId: null,
          activeAttemptId: null,
          status,
          requestedAt: DateTime.makeUnsafe(NOW),
          startedAt: DateTime.makeUnsafe(NOW),
          completedAt: status === "completed" ? DateTime.makeUnsafe(NOW) : null,
          checkpointId: null,
          contextHandoffId: null,
        });
        for (const payload of [run(recent.id, "completed"), run(busy.id, "running")]) {
          yield* store.apply({
            type: "run.created",
            id: EventId.make(`created:${payload.id}`),
            threadId: payload.threadId,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload,
          });
        }
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
          onDispatch: (command) =>
            store.getThread(command.threadId).pipe(
              Effect.flatMap((thread) =>
                store.apply(
                  settledEvent({
                    ...thread,
                    settledOverride: "settled",
                    settledAt: DateTime.makeUnsafe(NOW),
                  }),
                ),
              ),
              Effect.orDie,
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          const commands = yield* Ref.get(fixture.commands);
          expect(commands.map((command) => command.threadId).toSorted()).toEqual([
            empty.id,
            recent.id,
          ]);
          for (const command of commands) {
            expect(command.snapshotAt).toEqual(DateTime.makeUnsafe(NOW));
            expect(command.settledAt).toBeUndefined();
          }
          const finished: OrchestrationV2DomainEvent = {
            type: "run.updated",
            id: EventId.make("busy:completed"),
            threadId: busy.id,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload: run(busy.id, "completed"),
          };
          yield* store.apply(finished);
          yield* fixture.publishEvent(finished);
          // Cleanup of the following event marks delivery of the run event before draining.
          yield* fixture.publishEvent(settledEvent(marker));
          expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: marker.id });
          yield* service.drain;
          expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
            empty.id,
            recent.id,
            busy.id,
          ]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          expect(yield* Ref.get(fixture.summaryCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("settles a finished subagent whose pinned parent never settles", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const parent = { ...appThread("pinned-parent", null), pinnedAt: DateTime.makeUnsafe(NOW) };
      const child = {
        ...appThread("finished-child", null),
        lineage: {
          rootThreadId: parent.id,
          parentThreadId: parent.id,
          relationshipToParent: "subagent" as const,
        },
      };
      for (const thread of [parent, child]) {
        yield* store.apply({
          type: "thread.created",
          id: EventId.make(`created:${thread.id}`),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload: thread,
        });
      }
      const run: OrchestrationV2Run = {
        id: RunId.make(`run:${child.id}`),
        threadId: child.id,
        ordinal: 1,
        providerInstanceId: parent.providerInstanceId,
        modelSelection: parent.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${child.id}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: DateTime.makeUnsafe(NOW),
        startedAt: DateTime.makeUnsafe(NOW),
        completedAt: DateTime.makeUnsafe(NOW),
        checkpointId: null,
        contextHandoffId: null,
      };
      yield* store.apply({
        type: "run.created",
        id: EventId.make(`created:${run.id}`),
        threadId: child.id,
        occurredAt: DateTime.makeUnsafe(NOW),
        payload: run,
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        projections: store,
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* service.drain;
        expect(yield* Ref.get(fixture.commands)).toEqual([
          expect.objectContaining({ type: "thread.auto-settle", threadId: child.id }),
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect(
    "manual parent settlement drains hidden children with automatic settlement disabled",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const parent = appThread("manual-parent", null);
        const child = {
          ...appThread("manual-child", null),
          branch: "feature",
          lineage: {
            rootThreadId: parent.id,
            parentThreadId: parent.id,
            relationshipToParent: "subagent" as const,
          },
        };
        const marker = appThread("marker", "settled");
        for (const thread of [parent, child, marker]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
          onDispatch: (command) =>
            store.getThread(command.threadId).pipe(
              Effect.flatMap((thread) =>
                store.apply(
                  settledEvent({
                    ...thread,
                    settledOverride: "settled",
                    settledAt: DateTime.makeUnsafe(NOW),
                  }),
                ),
              ),
              Effect.orDie,
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect(yield* Ref.get(fixture.commands)).toEqual([]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          // Avoid a settings-change sweep: the parent event must trigger the child dispatch.
          yield* Ref.set(fixture.settings, {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleOnMerge: false,
          });
          const event = settledEvent({
            ...parent,
            settledOverride: "settled",
            settledAt: DateTime.makeUnsafe(NOW),
          });
          yield* store.apply(event);
          yield* fixture.publishEvent(event);
          yield* fixture.publishEvent(settledEvent(marker));
          expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: parent.id });
          expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: marker.id });
          yield* service.drain;
          expect(yield* Ref.get(fixture.commands)).toEqual([
            expect.objectContaining({
              type: "thread.auto-settle",
              threadId: child.id,
              snapshotAt: child.updatedAt,
            }),
          ]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          expect(yield* Ref.get(fixture.summaryCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("rechecks each thread's live work after a shared PR lookup", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const linkedPullRequest = {
        projectId: PROJECT_ID,
        repository: "owner/repository",
        number: 42,
        url: "https://example.test/owner/repository/pull/42",
      };
      const parent = makeThread("parent", { linkedPullRequest });
      const monitored = makeThread("monitored", { linkedPullRequest });
      const watched = makeThread("watched", { linkedPullRequest });
      const gone = makeThread("no-longer-eligible", { linkedPullRequest });
      const idle = makeThread("idle", { linkedPullRequest });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([parent, monitored, watched, gone, idle]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
        pullRequestSummary: (input): Effect.Effect<PullRequestSummary> =>
          Ref.set(
            fixture.snapshots,
            makeSnapshot([
              {
                ...parent,
                pendingBackgroundTasks: [
                  { taskId: "delegate", kind: "subagent", childThreadId: ThreadId.make("child") },
                ],
              },
              { ...monitored, pendingBackgroundTasks: [{ taskId: "progress", kind: "monitor" }] },
              {
                ...watched,
                pendingBackgroundTasks: [{ taskId: "checks", kind: "monitor", awaited: true }],
              },
              { ...idle, pendingBackgroundTasks: [{ taskId: "dev", kind: "command" }] },
            ]),
          ).pipe(
            Effect.as({ ...makePullRequestSummary({ ...input, state: "merged" }), mergedAt: NOW }),
          ),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect(yield* Ref.get(fixture.summaryCalls)).toHaveLength(1);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          idle.id,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  const mergedParent = Effect.fn("mergedParent")(function* (wake: "watch" | "delegate" | null) {
    yield* TestClock.setTime(Date.parse(NOW));
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const earlier = DateTime.makeUnsafe("2026-08-20T00:00:00.000Z");
    const link = persistedLink("open", earlier);
    const merged = {
      ...link,
      snapshot: { ...link.snapshot!, state: "merged" as const, mergedAt: NOW },
    };
    const thread = {
      ...appThread("result-parent", null),
      createdAt: earlier,
      updatedAt: earlier,
      pullRequests: [merged],
    };
    const threadId = thread.id;
    const runId = RunId.make("parent-run");
    const taskId = NodeId.make("delegate");
    const messageId = MessageId.make("result-wake");
    yield* store.apply({
      id: EventId.make("created"),
      type: "thread.created",
      threadId,
      occurredAt: earlier,
      payload: thread,
    });
    const run: OrchestrationV2Run = {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: thread.providerInstanceId,
      modelSelection: thread.modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make("parent-message"),
      rootNodeId: NodeId.make("parent-node"),
      activeAttemptId: null,
      status: "completed",
      requestedAt: earlier,
      startedAt: earlier,
      completedAt: earlier,
      checkpointId: null,
      contextHandoffId: null,
      delegatedCompletion:
        wake === "delegate"
          ? {
              disposition: "open",
              nextGeneration: 2,
              delivery: { generation: 1, messageId, taskIds: [taskId] },
            }
          : undefined,
    };
    yield* store.apply({
      id: EventId.make("completed"),
      type: "run.updated",
      threadId,
      occurredAt: earlier,
      payload: run,
    });
    const wakeAt = DateTime.add(earlier, { hours: 3 });
    const queueWake = Effect.fn("queueWake")(function* (
      ordinal = 2,
      notification?: OrchestrationV2Notification,
      delegatedCompletion?: OrchestrationV2ConversationMessage["delegatedCompletion"],
    ) {
      const wakeId = RunId.make(`wake-${ordinal}`);
      const userMessageId =
        ordinal === 2 || delegatedCompletion
          ? messageId
          : MessageId.make(`wake-message-${ordinal}`);
      yield* store.apply({
        id: EventId.make(`wake-message-${ordinal}`),
        type: "message.updated",
        threadId,
        occurredAt: wakeAt,
        payload: {
          id: userMessageId,
          threadId,
          runId: wakeId,
          nodeId: null,
          role: "user",
          createdBy: "agent",
          creationSource: "server",
          text: "Background update",
          notification,
          delegatedCompletion,
          attachments: [],
          streaming: false,
          createdAt: wakeAt,
          updatedAt: wakeAt,
        },
      });
      const queued: OrchestrationV2Run = {
        ...run,
        id: wakeId,
        ordinal,
        userMessageId,
        rootNodeId: null,
        delegatedCompletion: undefined,
        status: "queued",
        requestedAt: wakeAt,
        startedAt: null,
        completedAt: null,
      };
      yield* store.apply({
        id: EventId.make(`queued-wake-${ordinal}`),
        type: "run.updated",
        threadId,
        occurredAt: wakeAt,
        payload: queued,
      });
      return queued;
    });
    const task = {
      threadId,
      runId,
      origin: "app_owned" as const,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: thread.providerInstanceId,
      providerThreadId: null,
      childThreadId: ThreadId.make("result-child"),
      prompt: "Check the result",
      title: null,
      status: "completed" as const,
      result: "done",
      startedAt: earlier,
      completedAt: earlier,
      updatedAt: earlier,
    };
    const delegate = {
      ...task,
      id: taskId,
      parentNodeId: NodeId.make("parent-node"),
      createdBy: "agent" as const,
      nativeTaskRef: null,
      model: null,
    };
    const resultItem = {
      ...task,
      type: "subagent" as const,
      id: TurnItemId.make("result-item"),
      nodeId: taskId,
      subagentId: taskId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
    };
    const laterAt = DateTime.add(earlier, { hours: 1 });
    const laterRun = {
      ...run,
      id: RunId.make("later"),
      ordinal: 2,
      userMessageId: MessageId.make("later-message"),
      rootNodeId: NodeId.make("later-root"),
      requestedAt: laterAt,
      startedAt: laterAt,
      completedAt: laterAt,
      delegatedCompletion: undefined,
    };
    const rewindLaterRun = Effect.gen(function* () {
      yield* store.apply({
        id: EventId.make("later-completed"),
        type: "run.updated",
        threadId,
        occurredAt: laterAt,
        payload: laterRun,
      });
      const rewind = DateTime.add(laterAt, { hours: 1 });
      yield* store.apply({
        id: EventId.make("later-rewound"),
        type: "run.updated",
        threadId,
        occurredAt: rewind,
        payload: { ...laterRun, status: "rolled_back", completedAt: rewind },
      });
    });
    const settlements = Effect.gen(function* () {
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        projections: store,
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
      });
      return yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        return (yield* Ref.get(fixture.commands)).map((command) => command.threadId);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped);
    return {
      store,
      earlier,
      merged,
      thread,
      threadId,
      run,
      messageId,
      resultItem,
      delegate,
      laterRun,
      rewindLaterRun,
      queueWake,
      settlements,
    };
  });

  const finishedWatch = (startedAt: string) => ({
    startedAt,
    headSha: null,
    failedChecks: [],
    passed: true,
    passedChecks: [],
    checksPending: false,
    remarksThrough: startedAt,
    remarkIds: [],
    conflicting: false,
    wakes: 1,
  });

  it.effect("a queued wake past grace cannot hide a persisted PR watch from settlement", () =>
    Effect.gen(function* () {
      const { store, earlier, merged, thread, threadId, queueWake, settlements } =
        yield* mergedParent("watch");
      const watch = finishedWatch(merged.linkedAt);
      yield* store.apply({
        id: EventId.make("watching"),
        type: "thread.pull-request-synced",
        threadId,
        occurredAt: earlier,
        payload: { ...thread, pullRequests: [{ ...merged, watch }] },
      });
      yield* queueWake();
      expect(yield* store.getSettlementCandidates(threadId)).toMatchObject([
        { status: "queued", pendingBackgroundTasks: [], pullRequests: [{ watch }] },
      ]);
      expect(yield* settlements).toEqual([]);
      yield* store.apply({
        id: EventId.make("watch-ended"),
        type: "thread.pull-request-synced",
        threadId,
        occurredAt: earlier,
        payload: {
          ...thread,
          pullRequests: [
            { ...merged, endedWatch: watch },
            { ...merged, number: 43, source: "stack-dismissed", watch },
          ],
        },
      });
      expect(yield* settlements).toEqual([threadId]);
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect.each(["cancelled", "replaced"] as const)(
    "a merged PR waits past grace for a held final watch notice until %s",
    (release) =>
      Effect.gen(function* () {
        const { store, earlier, merged, thread, threadId, laterRun, queueWake, settlements } =
          yield* mergedParent("watch");
        const mergedAt = DateTime.add(earlier, { hours: 2 });
        const ended = {
          ...merged,
          snapshot: { ...merged.snapshot, mergedAt: DateTime.formatIso(mergedAt) },
          endedWatch: finishedWatch(merged.linkedAt),
        };
        const dismissed = { ...ended, number: 43, source: "stack-dismissed" as const };
        yield* store.apply({
          id: EventId.make("watch-ended"),
          type: "thread.pull-request-synced",
          threadId,
          occurredAt: mergedAt,
          payload: { ...thread, pullRequests: [ended, dismissed] },
        });
        const stamp = {
          host: ended.host,
          repository: ended.repository,
          number: ended.number,
          watchStartedAt: ended.endedWatch.startedAt,
          headSha: null,
          watchEnded: true,
        };
        const stale = yield* queueWake(3, {
          source: { kind: "monitor", pullRequest: { ...stamp, watchEnded: false } },
          outcome: "updated",
          summary: "Checks passed",
        });
        const notice = yield* queueWake(4, {
          source: {
            kind: "monitor",
            ...(release === "cancelled"
              ? { pullRequest: stamp }
              : {
                  pullRequest: { ...stamp, number: dismissed.number },
                  otherPullRequests: [stamp],
                }),
          },
          outcome: "completed",
          summary: "Merged, stopped watching",
        });
        const other = yield* queueWake(5);
        const failedAt = DateTime.add(notice.requestedAt, { minutes: 1 });
        yield* store.apply({
          id: EventId.make("provider-failed"),
          type: "run.updated",
          threadId,
          occurredAt: failedAt,
          payload: { ...laterRun, status: "failed", completedAt: failedAt },
        });
        for (const queued of [stale, notice, other]) {
          yield* store.apply({
            id: EventId.make(`held-${queued.id}`),
            type: "run.updated",
            threadId,
            occurredAt: failedAt,
            payload: { ...queued, queueHeld: true },
          });
        }
        expect(yield* settlements).toEqual([]);
        // The latest run can leave the queue while the final notice is still held.
        yield* store.apply({
          id: EventId.make("other-cancelled"),
          type: "run.updated",
          threadId,
          occurredAt: failedAt,
          payload: { ...other, status: "cancelled", completedAt: failedAt },
        });
        expect(yield* settlements).toEqual([]);
        const releasedAt = DateTime.add(failedAt, { hours: 1 });
        if (release === "cancelled") {
          yield* store.apply({
            id: EventId.make("notice-cancelled"),
            type: "run.updated",
            threadId,
            occurredAt: releasedAt,
            payload: { ...notice, status: "cancelled", completedAt: releasedAt },
          });
        } else {
          const replacement = finishedWatch(DateTime.formatIso(releasedAt));
          yield* store.apply({
            id: EventId.make("watch-replaced"),
            type: "thread.pull-request-synced",
            threadId,
            occurredAt: releasedAt,
            payload: {
              ...thread,
              pullRequests: [{ ...ended, endedWatch: replacement }, dismissed],
            },
          });
        }
        expect(yield* settlements).toEqual([threadId]);
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect.each(["running", "pending", "claimed"] as const)(
    "a partial rewind keeps earlier delegated work from settling with the PR (%s)",
    (state) =>
      Effect.gen(function* () {
        const { store, earlier, threadId, delegate, resultItem, rewindLaterRun, settlements } =
          yield* mergedParent(state === "running" ? null : "delegate");
        const active = { status: "running" as const, completedAt: null, result: null };
        yield* store.apply({
          id: EventId.make("original-task"),
          type: "subagent.updated",
          threadId,
          occurredAt: earlier,
          payload: {
            ...delegate,
            ...(state === "running"
              ? active
              : { completionDelivery: { state, observedByRunId: null } }),
          },
        });
        yield* store.apply({
          id: EventId.make("original-item"),
          type: "turn-item.updated",
          threadId,
          occurredAt: earlier,
          payload: { ...resultItem, ...(state === "running" ? active : {}) },
        });
        expect(yield* store.getSettlementCandidates(threadId)).toMatchObject([
          { status: "completed", pendingBackgroundTasks: [{ kind: "subagent" }] },
        ]);
        yield* rewindLaterRun;
        expect(yield* store.getSettlementCandidates(threadId)).toMatchObject([
          { status: "rolled_back", pendingBackgroundTasks: [] },
        ]);
        expect(yield* settlements).toEqual([]);

        const endedAt = DateTime.add(earlier, { hours: 3 });
        yield* store.apply({
          id: EventId.make("original-ended"),
          type: "subagent.updated",
          threadId,
          occurredAt: endedAt,
          payload: {
            ...delegate,
            ...(state === "running"
              ? { ...active, cancelledRunId: RunId.make("cancelled-child") }
              : { completionDelivery: { state: "delivered", observedByRunId: null } }),
            updatedAt: endedAt,
          },
        });
        expect(yield* settlements).toEqual([threadId]);
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("a partial rewind preserves an earlier monitor and drops the rewound one", () =>
    Effect.gen(function* () {
      const { store, threadId, run, laterRun, rewindLaterRun, settlements } =
        yield* mergedParent(null);
      const monitor = (owner: OrchestrationV2Run) => ({
        id: TurnItemId.make(`monitor-${owner.id}`),
        threadId,
        runId: owner.id,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "command_execution" as const,
        status: "running" as const,
        monitor: true,
        input: "watch progress",
        title: null,
        startedAt: owner.startedAt,
        completedAt: null,
        updatedAt: owner.requestedAt,
      });
      for (const owner of [run, laterRun]) {
        yield* store.apply({
          id: EventId.make(`started-${owner.id}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: owner.requestedAt,
          payload: monitor(owner),
        });
      }
      yield* rewindLaterRun;
      expect(yield* settlements).toEqual([]);
      const endedAt = DateTime.add(laterRun.requestedAt, { hours: 2 });
      yield* store.apply({
        id: EventId.make("monitor-ended"),
        type: "turn-item.updated",
        threadId,
        occurredAt: endedAt,
        payload: { ...monitor(run), status: "completed", completedAt: endedAt, updatedAt: endedAt },
      });
      expect(yield* settlements).toEqual([threadId]);
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect.each(["running", "pending", "claimed"] as const)(
    "a merged PR waits for a follow-up after rewind (%s)",
    (state) =>
      Effect.gen(function* () {
        const { store, earlier, threadId, run, delegate, queueWake, settlements } =
          yield* mergedParent("delegate");
        const rewind = DateTime.add(earlier, { hours: 1 });
        const startedAt = state === "running" ? rewind : DateTime.add(rewind, { hours: 1 });
        // A rewind leaves the old cohort in storage. Its earlier pending sibling is obsolete.
        yield* store.apply({
          id: EventId.make("obsolete-task"),
          type: "subagent.updated",
          threadId,
          occurredAt: earlier,
          payload: {
            ...delegate,
            id: NodeId.make("before-rewind"),
            completionDelivery: { state: "pending", observedByRunId: null },
          },
        });
        yield* store.apply({
          id: EventId.make("rewind"),
          type: "run.updated",
          threadId,
          occurredAt: rewind,
          payload: { ...run, status: "rolled_back", completedAt: rewind },
        });
        const task = {
          ...delegate,
          completionWake: "always" as const,
          startedAt,
          updatedAt: startedAt,
        };
        yield* store.apply({
          id: EventId.make("follow-up"),
          type: "subagent.updated",
          threadId,
          occurredAt: startedAt,
          payload: {
            ...task,
            status: state === "running" ? "running" : "completed",
            result: state === "running" ? null : "done",
            completedAt: state === "running" ? null : startedAt,
            completionDelivery: {
              state: state === "claimed" ? "claimed" : "pending",
              observedByRunId: null,
            },
          },
        });
        if (state === "claimed") yield* queueWake();
        if (state === "pending") {
          // A later parent turn does not make the rewound run's items visible again.
          yield* store.apply({
            id: EventId.make("later-turn"),
            type: "run.updated",
            threadId,
            occurredAt: startedAt,
            payload: {
              ...run,
              id: RunId.make("later"),
              ordinal: 2,
              userMessageId: MessageId.make("later-message"),
              rootNodeId: NodeId.make("later-root"),
              requestedAt: startedAt,
              startedAt,
              completedAt: startedAt,
              delegatedCompletion: undefined,
            },
          });
        }
        expect(yield* settlements).toEqual([]);
        yield* store.apply({
          id: EventId.make("follow-up-ended"),
          type: "subagent.updated",
          threadId,
          occurredAt: startedAt,
          payload: {
            ...task,
            status: state === "running" ? "cancelled" : "completed",
            result: state === "running" ? null : "done",
            completedAt: startedAt,
            completionDelivery: {
              state: state === "running" ? "disposed" : "delivered",
              observedByRunId: null,
            },
          },
        });
        expect(yield* settlements).toEqual([threadId]);
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  const queueResultAfterRewind = Effect.fn("queueResultAfterRewind")(function* () {
    const {
      store,
      earlier,
      threadId,
      run,
      laterRun,
      delegate,
      resultItem,
      messageId,
      queueWake,
      settlements,
    } = yield* mergedParent(null);
    const updateRun = (id: string, occurredAt: DateTime.Utc, payload: OrchestrationV2Run) =>
      store.apply({ id: EventId.make(id), type: "run.updated", threadId, occurredAt, payload });
    const updateTask = (id: string, payload: OrchestrationV2Subagent) =>
      store.apply({
        id: EventId.make(id),
        type: "subagent.updated",
        threadId,
        occurredAt: payload.updatedAt,
        payload,
      });
    const pending = { state: "pending" as const, observedByRunId: null };
    yield* updateTask("child-started", {
      ...delegate,
      status: "running",
      completedAt: null,
      result: null,
      completionDelivery: pending,
    });
    yield* updateTask("obsolete-sibling", {
      ...delegate,
      id: NodeId.make("obsolete"),
      childThreadId: ThreadId.make("obsolete-child"),
      completionDelivery: pending,
    });
    const rewind = DateTime.add(earlier, { minutes: 30 });
    const owner = { ...run, status: "rolled_back" as const, completedAt: rewind };
    yield* updateRun("rewound", rewind, owner);
    yield* updateRun("running", laterRun.requestedAt, {
      ...laterRun,
      status: "running",
      completedAt: null,
    });

    // The child finishes during the next turn, retaining its pre-rewind start and parent.
    const finished = DateTime.add(earlier, { hours: 3 });
    const task = {
      ...delegate,
      completedAt: finished,
      updatedAt: finished,
      completionDelivery: { state: "claimed" as const, observedByRunId: null },
    };
    yield* updateTask("child-finished", task);
    const delivery = { messageId, generation: 1, taskIds: [task.id] };
    const cohort = { disposition: "open" as const, nextGeneration: 2, delivery };
    yield* updateRun("reserved", finished, { ...owner, delegatedCompletion: cohort });
    yield* store.apply({
      id: EventId.make("child-result"),
      type: "turn-item.updated",
      threadId,
      occurredAt: finished,
      payload: { ...resultItem, completedAt: finished, updatedAt: finished },
    });
    const queued = yield* queueWake(3, undefined, {
      parentRunId: owner.id,
      generation: delivery.generation,
      taskIds: delivery.taskIds,
    });
    const failedAt = DateTime.add(finished, { minutes: 1 });
    yield* updateRun("failed", failedAt, { ...laterRun, status: "failed", completedAt: failedAt });
    yield* updateRun("held", failedAt, { ...queued, queueHeld: true });
    expect(yield* store.getSettlementCandidates(threadId)).toMatchObject([
      { status: "queued", latestRunId: queued.id, pendingBackgroundTasks: [] },
    ]);
    return {
      store,
      threadId,
      task,
      owner,
      queued,
      cohort,
      failedAt,
      updateRun,
      updateTask,
      settlements,
    };
  });

  it.effect.each(["delivered", "disposed", "acknowledged"] as const)(
    "a merged PR waits past grace for a pre-rewind child's queued result until %s",
    (state) =>
      Effect.gen(function* () {
        const { threadId, task, failedAt, updateTask, settlements } =
          yield* queueResultAfterRewind();
        expect(yield* settlements).toEqual([]);
        // Even a matching queue entry no longer owns a result once the task is accounted for.
        yield* updateTask(state, {
          ...task,
          updatedAt: DateTime.add(failedAt, { hours: 1 }),
          completionDelivery: { state, observedByRunId: null },
        });
        expect(yield* settlements).toEqual([threadId]);
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("a stale queued wake cannot revive a rewound child's claim", () =>
    Effect.gen(function* () {
      const { store, threadId, owner, queued, cohort, failedAt, updateRun, settlements } =
        yield* queueResultAfterRewind();
      const { delivery } = cohort;
      for (const [reason, stale] of [
        ["disposed", { ...cohort, disposition: "disposed" }],
        ["generation", { ...cohort, delivery: { ...delivery, generation: 2 } }],
        ["message", { ...cohort, delivery: { ...delivery, messageId: MessageId.make("other") } }],
        ["task", { ...cohort, delivery: { ...delivery, taskIds: [NodeId.make("obsolete")] } }],
      ] as const) {
        yield* updateRun(reason, failedAt, { ...owner, delegatedCompletion: stale });
        expect(yield* settlements, reason).toEqual([threadId]);
      }
      yield* updateRun("restored", failedAt, { ...owner, delegatedCompletion: cohort });
      const message = (yield* store.getMessagesById(threadId, [queued.userMessageId])).get(
        queued.userMessageId,
      )!;
      const wake = message.delegatedCompletion!;
      for (const [reason, stale] of [
        ["wrong-run", { ...message, runId: owner.id }],
        ["wrong-parent", { ...message, delegatedCompletion: { ...wake, parentRunId: queued.id } }],
        [
          "wrong-task",
          { ...message, delegatedCompletion: { ...wake, taskIds: [NodeId.make("obsolete")] } },
        ],
      ] as const) {
        yield* store.apply({
          id: EventId.make(reason),
          type: "message.updated",
          threadId,
          occurredAt: failedAt,
          payload: stale,
        });
        expect(yield* settlements, reason).toEqual([threadId]);
      }
      yield* store.apply({
        id: EventId.make("restored-message"),
        type: "message.updated",
        threadId,
        occurredAt: failedAt,
        payload: message,
      });
      expect(yield* settlements).toEqual([]);
      yield* updateRun("cancelled", failedAt, {
        ...queued,
        status: "cancelled",
        completedAt: failedAt,
      });
      expect(yield* settlements).toEqual([threadId]);
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("a merged PR waits for a delegated result even when its wake is queued", () =>
    Effect.gen(function* () {
      const { store, earlier, threadId, resultItem, delegate, queueWake, settlements } =
        yield* mergedParent("delegate");
      yield* store.apply({
        id: EventId.make("result-item"),
        type: "turn-item.updated",
        threadId,
        occurredAt: earlier,
        payload: resultItem,
      });
      for (const state of ["pending", "claimed", "delivered"] as const) {
        yield* store.apply({
          id: EventId.make(`result-${state}`),
          type: "subagent.updated",
          threadId,
          occurredAt: earlier,
          payload: {
            ...delegate,
            completionDelivery: { state, observedByRunId: null },
          },
        });
        if (state === "claimed") yield* queueWake();
        // Keep the queue in place as a control. Once the result is accounted for, the
        // existing queued-turn grace period, which has expired here, still applies.
        expect(yield* settlements, state).toEqual(state === "delivered" ? [threadId] : []);
      }
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  const timelineRuntime = ProviderReplayHarness.layerWithRegistryAndServices(
    { name: "pr-settlement-timeline" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { runEffectWorker: false },
  );

  it.effect.each([
    { reason: "open", evidence: { state: "open", closedAt: null } },
    { reason: "unreadable", evidence: null },
    { reason: "wrong host", evidence: { url: "https://other.test/owner/repository/pull/42" } },
    { reason: "wrong repository", evidence: { repository: "other/repository" } },
    { reason: "wrong number", evidence: { number: 43 } },
    { reason: "different outcome", evidence: { state: "merged", mergedAt: NOW } },
    { reason: "different time", evidence: { closedAt: "2026-08-27T12:00:00.000Z" } },
    { reason: "missing time", evidence: { closedAt: null } },
  ] as const)(
    "withholds a client-synced settlement claim when the forge reports $reason",
    ({ evidence }) =>
      Effect.gen(function* () {
        const { store, threadId, merged } = yield* mergedParent(null);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* orchestrator.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make("server:pr-sync:lookalike"),
          threadId,
          host: merged.host,
          repository: merged.repository,
          number: merged.number,
          snapshot: { ...merged.snapshot, state: "closed", mergedAt: null, closedAt: NOW },
          stack: null,
        });
        expect((yield* store.getThread(threadId)).pullRequests?.[0]?.snapshot?.state).toBe(
          "closed",
        );
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
          getThreadEventSequence: orchestrator.getThreadEventSequence,
          pullRequestSummary: (input) => {
            if (evidence === null)
              return Effect.fail(
                new PullRequestUnavailableError({ reason: "cli-unauthenticated" }),
              );
            return Effect.succeed({
              ...makePullRequestSummary({ ...input, state: "closed" }),
              closedAt: NOW,
              ...evidence,
            });
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        }).pipe(Effect.provide(fixture.layer));
        const commands = yield* Ref.get(fixture.commands);
        expect(commands).toHaveLength(1);
        const result = yield* orchestrator.dispatch(commands[0]!);
        expect(result.storedEvents.map(({ event }) => event.type)).toEqual(["thread.settled"]);
        expect((yield* store.getThreadProjection(threadId)).turnItems).toEqual([]);
        expect(yield* Ref.get(fixture.summaryCalls)).toMatchObject([
          {
            projectId: PROJECT_ID,
            host: merged.host,
            repository: merged.repository,
            number: merged.number,
          },
        ]);
      }).pipe(Effect.provide(timelineRuntime)),
  );

  it.effect.each(["linked", "branch", "revalidated", "rollback"] as const)(
    "records the server's final PR settlement reason in the timeline (%s)",
    (kind) =>
      Effect.gen(function* () {
        const { store, thread, threadId, earlier, merged, resultItem } = yield* mergedParent(null);
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const event = { threadId, occurredAt: earlier };
        if (kind === "branch")
          yield* store.apply({
            ...event,
            id: EventId.make("branch-only"),
            type: "thread.metadata-updated",
            payload: { ...thread, branch: "feature", pullRequests: [] },
          });
        yield* sink.write({
          events: [
            {
              ...event,
              id: EventId.make("history"),
              type: "turn-item.updated",
              payload: resultItem,
            },
          ],
        });
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
          projections: store,
          pullRequestSummary: (input, options) => {
            if (input.host !== merged.host || !options?.bypassCache)
              return Effect.succeed(makePullRequestSummary({ ...input, state: "open" }));
            const state = kind === "revalidated" ? "closed" : "merged";
            return Effect.succeed({
              ...makePullRequestSummary({ ...input, state }),
              mergedAt: state === "merged" ? NOW : null,
              closedAt: state === "closed" ? NOW : null,
            });
          },
          branchPullRequest: (_, options) =>
            Effect.succeed(
              makeBranchPullRequest(readsFreshGitState(options) ? "closed" : "merged"),
            ),
          getThreadEventSequence: (id) =>
            Effect.gen(function* () {
              // A same-millisecond link update before the final reads changes which reason won.
              if (kind === "revalidated")
                yield* store
                  .apply({
                    ...event,
                    id: EventId.make("changed-link"),
                    type: "thread.pull-request-synced",
                    payload: {
                      ...thread,
                      pullRequests: [
                        {
                          ...merged,
                          snapshot: {
                            ...merged.snapshot,
                            state: "closed",
                            mergedAt: null,
                            closedAt: NOW,
                          },
                        },
                      ],
                    },
                  })
                  .pipe(Effect.orDie);
              return yield* orchestrator.getThreadEventSequence(id);
            }),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        }).pipe(Effect.provide(fixture.layer));
        const commands = yield* Ref.get(fixture.commands);
        expect(commands).toHaveLength(1);
        const command = commands[0]!;
        if (kind === "rollback") {
          yield* sql`CREATE TEMP TRIGGER fail_settlement BEFORE INSERT ON jones_settlement_restores
            WHEN EXISTS (SELECT 1 FROM orchestration_events
              WHERE command_id = NEW.settle_command_id AND event_type = 'turn-item.updated')
            BEGIN SELECT RAISE(ABORT, 'settlement write failed'); END`;
          expect(yield* orchestrator.dispatch(command).pipe(Effect.flip)).toBeDefined();
          expect((yield* store.getThread(threadId)).settledOverride).toBeNull();
          expect(
            yield* sql`SELECT ordinal FROM orchestration_v2_turn_item_positions
            WHERE thread_id = ${threadId}`,
          ).toHaveLength(1);
          expect(Array.from(yield* sink.readByCommandId(command).pipe(Stream.runCollect))).toEqual(
            [],
          );
          return;
        }
        const result = yield* orchestrator.dispatch(command);
        expect(result.storedEvents.map(({ event }) => event.type)).toEqual([
          "turn-item.updated",
          "thread.settled",
        ]);
        const reason = kind === "linked" ? "merged" : "closed";
        const now = DateTime.makeUnsafe(NOW);
        const notice = result.storedEvents[0]!.event;
        assert(notice.type === "turn-item.updated");
        expect(notice).toMatchObject({
          occurredAt: now,
          payload: {
            type: "system_notice",
            status: "completed",
            level: "info",
            runId: null,
            nodeId: null,
            message: `Jones Code automatically settled this thread because the pull request ${reason}.`,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
        expect(result.sequence).toBe(result.storedEvents[1]!.sequence);
        expect((yield* store.getThread(threadId)).settledAt).toEqual(earlier);
        expect((yield* orchestrator.dispatch(command)).replayed).toBe(true);
        if (kind === "linked") {
          const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
          yield* maintenance.pruneEventStore();
          yield* TestClock.adjust("2 days");
          yield* maintenance.pruneEventStore();
          const replay = yield* orchestrator.dispatch(command);
          expect(replay.replayed).toBe(true);
          expect(replay.storedEvents.map(({ event }) => event.type)).toEqual(["thread.settled"]);
        }
        const projection = yield* store.getThreadProjection(threadId);
        expect(projection.visibleTurnItems.map(({ item }) => item.id)).toEqual([
          resultItem.id,
          notice.payload.id,
        ]);
        const window = yield* store.getThreadSnapshotWindow(threadId, {
          rowLimit: 1,
          deferWork: true,
        });
        expect(window.projection.visibleTurnItems.at(-1)?.item).toEqual(notice.payload);
        const activity = yield* store.getTimelinePage(threadId, {
          view: "activity",
          beforePosition: Number.POSITIVE_INFINITY,
          limit: 1,
        });
        expect(activity.items.map(({ item }) => item)).toEqual([notice.payload]);
        expect(yield* orchestrator.getThreadEventSequence(threadId)).toBe(result.sequence);
        yield* orchestrator.dispatch({
          type: "thread.settlement.restore",
          commandId: CommandId.make("undo"),
          threadId,
          settleCommandId: command.commandId,
        });
        expect((yield* store.getThread(threadId)).settledOverride).toBe("active");
      }).pipe(
        Effect.provide(ProjectionMaintenance.layer.pipe(Layer.provideMerge(timelineRuntime))),
      ),
  );

  it.effect.each(["thread.auto-settle", "thread.settle"] as const)(
    "does not attribute a lookalike %s command to a merged PR",
    (type) =>
      Effect.gen(function* () {
        const { store, threadId, earlier } = yield* mergedParent(null);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const command = {
          type,
          threadId,
          commandId: CommandId.make(`server:auto-settle:${threadId}:lookalike`),
          snapshotAt: earlier,
          pullRequestSettlementSequence: 0,
          pullRequestSettlement: { sequence: 0, state: "merged", verifiedState: "merged" },
        };
        yield* orchestrator.dispatch(command);
        expect((yield* store.getThread(threadId)).settledOverride).toBe("settled");
        expect((yield* store.getThreadProjection(threadId)).turnItems).toEqual([]);
      }).pipe(Effect.provide(timelineRuntime)),
  );

  it.effect.each(["goal", "delegate", "claimed", "monitor", "idle", "inactivity"] as const)(
    "preserves work arriving between the PR check and commit at the same timestamp (%s)",
    (kind) => {
      const at = DateTime.makeUnsafe("2026-08-20T00:00:00.000Z");
      const link = persistedLink("open", at);
      const thread = {
        ...appThread(kind, null),
        createdAt: at,
        updatedAt: at,
        pullRequests:
          kind === "inactivity"
            ? []
            : [
                {
                  ...link,
                  snapshot: { ...link.snapshot!, state: "merged" as const, mergedAt: NOW },
                },
              ],
      };
      const threadId = thread.id;
      // Exercise both an ordinary finished turn and a queued automatic wake outside the grace period.
      const queued = kind !== "goal";
      const event = { threadId, occurredAt: at };
      const driver = ProviderDriverKind.make("codex");
      const providerInstanceId = thread.providerInstanceId;
      const work: OrchestrationV2DomainEvent =
        kind === "delegate" || kind === "claimed"
          ? {
              ...event,
              id: EventId.make("delegate"),
              type: "subagent.updated",
              payload: {
                id: NodeId.make("task"),
                threadId,
                runId: null,
                parentNodeId: NodeId.make("parent"),
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId,
                providerThreadId: null,
                childThreadId: ThreadId.make("child"),
                nativeTaskRef: null,
                prompt: "Check",
                title: null,
                model: null,
                startedAt: at,
                updatedAt: at,
                ...(kind === "delegate"
                  ? { status: "running", completedAt: null, result: null }
                  : {
                      status: "completed",
                      completedAt: at,
                      result: "done",
                      completionDelivery: { state: "claimed", observedByRunId: null },
                    }),
              },
            }
          : {
              ...event,
              id: EventId.make("provider"),
              type: "provider-thread.updated",
              payload: {
                id: ProviderThreadId.make("provider"),
                appThreadId: threadId,
                ownerNodeId: null,
                driver,
                providerInstanceId,
                providerSessionId: null,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: at,
                updatedAt: at,
                ...(kind === "goal"
                  ? { goal: { objective: "Finish the work", status: "active" } }
                  : { pendingBackgroundTasks: [{ taskId: "monitor", kind: "monitor" }] }),
              },
            };
      const runtime = ProviderReplayHarness.layerWithRegistryAndServices(
        { name: "pr-settlement" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        {
          runEffectWorker: false,
          // A provider write can commit after the thread-locked command has planned its events.
          wrapEventSink: (sink) => ({
            ...sink,
            commitCommand: (input) =>
              input.commandType === "thread.auto-settle" &&
              (kind === "monitor" || kind === "inactivity")
                ? sink.write({ events: [work] }).pipe(Effect.andThen(sink.commitCommand(input)))
                : sink.commitCommand(input),
          }),
        },
      );
      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const runId = RunId.make("wake");
        const messageId = MessageId.make("wake");
        yield* sink.write({
          events: [
            { ...event, id: EventId.make("created"), type: "thread.created", payload: thread },
            {
              ...event,
              id: EventId.make("message"),
              type: "message.updated",
              payload: {
                id: messageId,
                threadId,
                runId,
                nodeId: null,
                role: "user",
                text: "Background wake",
                createdBy: "agent",
                creationSource: "provider",
                notification: {
                  source: { kind: "background_task" },
                  outcome: "updated",
                  summary: "Background wake",
                },
                attachments: [],
                streaming: false,
                createdAt: at,
                updatedAt: at,
              },
            },
            {
              ...event,
              id: EventId.make("run"),
              type: "run.created",
              payload: {
                id: runId,
                threadId,
                ordinal: 1,
                providerInstanceId,
                modelSelection: thread.modelSelection,
                providerThreadId: null,
                userMessageId: messageId,
                rootNodeId: null,
                activeAttemptId: null,
                status: queued ? "queued" : "completed",
                requestedAt: at,
                startedAt: queued ? null : at,
                completedAt: queued ? null : at,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: kind === "inactivity" ? 1 : null,
          },
          projections,
          getThreadEventSequence: orchestrator.getThreadEventSequence,
          // Exercise the commit guard with and without a verified notice.
          pullRequestSummary: (input) =>
            Effect.succeed(
              kind === "monitor"
                ? makePullRequestSummary({ ...input, state: "open" })
                : { ...makePullRequestSummary({ ...input, state: "merged" }), mergedAt: NOW },
            ),
          onDispatch: (command) =>
            Effect.gen(function* () {
              if (kind === "goal" || kind === "delegate" || kind === "claimed")
                yield* sink.write({ events: [work] });
              yield* orchestrator.dispatch(command).pipe(Effect.result);
            }).pipe(Effect.orDie),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          // A fresh sweep must still see the blocker, even though its event is now in the snapshot.
          yield* TestClock.adjust("1 minute");
          yield* service.drain;
        }).pipe(Effect.provide(fixture.layer));
        const commands = yield* Ref.get(fixture.commands);
        expect(commands).toHaveLength(1);
        expect(DateTime.toEpochMillis(commands[0]!.snapshotAt)).toBe(DateTime.toEpochMillis(at));
        const after = yield* projections.getThreadRecords(threadId, [
          "runs",
          "providerThreads",
          "subagents",
          "turnItems",
        ]);
        expect(after.turnItems.filter((item) => item.type === "system_notice")).toHaveLength(
          kind === "idle" ? 1 : 0,
        );
        if (kind !== "idle") expect([...after.providerThreads, ...after.subagents]).toHaveLength(1);
        if (kind === "idle" || kind === "inactivity") {
          expect(after.thread.settledOverride).toBe("settled");
          expect(after.runs[0]?.status).toBe("cancelled");
        } else {
          expect(after.thread.settledOverride).toBeNull();
          expect(after.runs[0]?.status).toBe(queued ? "queued" : "completed");
          const stored = yield* sink
            .readByCommandId({ commandId: commands[0]!.commandId })
            .pipe(Stream.runCollect);
          expect(Array.from(stored)).toEqual([]);
        }
      }).pipe(Effect.provide(runtime));
    },
  );

  it.effect("reevaluates immediately after a pull request merge", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const periodicLookupStarted = yield* Deferred.make<void>();
      const releasePeriodicLookup = yield* Deferred.make<void>();
      const mergedThreadSettled = yield* Deferred.make<void>();
      const branchLookupCount = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("merged-in-app", {
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "Owner/Repository",
              number: 42,
              url: "https://example.test/owner/repository/pull/42",
            },
          }),
          makeThread("slow-periodic-lookup", {
            branch: "another-feature",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
          }),
        ]),
        branchPullRequest: () =>
          Ref.updateAndGet(branchLookupCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.succeed(makeBranchPullRequest("open"))
                : Deferred.succeed(periodicLookupStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releasePeriodicLookup)),
                    Effect.as(makeBranchPullRequest("open")),
                  ),
            ),
          ),
        onDispatch: () => Deferred.succeed(mergedThreadSettled, undefined),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.updateSettings({ sidebarAutoSettleAfterDays: 4 });
        yield* Deferred.await(periodicLookupStarted);

        yield* fixture.publishMerge;
        yield* Deferred.await(mergedThreadSettled);

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-in-app")],
        );
        yield* Deferred.succeed(releasePeriodicLookup, undefined);
        yield* reactor.drain;
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "settles branch threads on a pull request merge without waiting for the next sweep",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const state = yield* Ref.make<"open" | "merged">("open");
        const mergedThreadSettled = yield* Deferred.make<void>();
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([
            makeThread("branch-thread", {
              branch: "saved-feature",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            }),
          ]),
          branchPullRequest: () => Ref.get(state).pipe(Effect.map(makeBranchPullRequest)),
          onDispatch: () => Deferred.succeed(mergedThreadSettled, undefined),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
          assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
          assert.deepStrictEqual(yield* Ref.get(fixture.invalidatedCwds), []);

          yield* Ref.set(state, "merged");
          yield* fixture.publishMerge;
          yield* Deferred.await(mergedThreadSettled);

          assert.deepStrictEqual(
            (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
            [ThreadId.make("branch-thread")],
          );
          assert.deepStrictEqual(yield* Ref.get(fixture.invalidatedCwds), ["/workspace/project"]);
          yield* reactor.drain;
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("reads a quiet open branch pull request every 5 minutes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("active-branch", {
            branch: "feature",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            branchPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 42,
              url: "https://example.test/owner/repository/pull/42",
            },
          }),
        ]),
        pullRequestSummary: (input) =>
          Effect.succeed(
            makePullRequestSummary({
              ...input,
              state: "open",
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS)),
            }),
          ),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);

        for (let minute = 0; minute < 4; minute++) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);

        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);

        // An app merge the host completes later sends only a refresh; reads stay on the minute
        // cadence while the pull request still reads open.
        yield* fixture.publishRefresh;
        for (const expected of [3, 4]) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, expected);
        }
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("rereads a branch without a pull request less often the longer its thread idles", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const recent = makeThread("recent-branch", {
        branch: "recent-feature",
        latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - 30 * 60 * 1_000),
      });
      const old = makeThread("old-branch", {
        branch: "old-feature",
        latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS),
      });
      const fixture = yield* makeHarness({ snapshot: makeSnapshot([recent, old]) });
      const branches = Ref.get(fixture.branchCalls).pipe(
        Effect.map((calls) => calls.map((call) => call.branch).sort()),
      );

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        for (let minute = 1; minute <= 29; minute += 1) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.deepStrictEqual(yield* branches, ["old-feature", "recent-feature"]);

        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* branches, [
          "old-feature",
          "recent-feature",
          "recent-feature",
        ]);

        // Work ending in the thread reads its branch at once.
        yield* fixture.publishEvent({
          type: "run.background-work-cancelled",
          id: EventId.make("event:old-branch:run-ended"),
          threadId: old.id,
          occurredAt: DateTime.makeUnsafe(NOW),
          payload: { runId: RunId.make("run:old-branch"), restartCancelledBackgroundWork: [] },
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* branches, [
          "old-feature",
          "old-feature",
          "recent-feature",
          "recent-feature",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a remembered merged branch PR settles only after fresh git state agrees", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const freshState = yield* Ref.make<"open" | "merged">("open");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([makeThread("merged-branch", { branch: "merged-feature" })]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
        branchPullRequest: (_input, lookupOptions) =>
          readsFreshGitState(lookupOptions)
            ? Ref.get(freshState).pipe(Effect.map(makeBranchPullRequest))
            : Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

        yield* Ref.set(freshState, "merged");
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-branch")],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a merge does not settle threads linked to an unrelated pull request", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const mergedThreadSettled = yield* Deferred.make<void>();
      const mergeLookupStarted = yield* Deferred.make<void>();
      const releaseMergeLookup = yield* Deferred.make<void>();
      const lookupCount = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("merged-in-app", {
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 42,
              url: "https://example.test/owner/repository/pull/42",
            },
          }),
          makeThread("unrelated-linked", {
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 99,
              url: "https://example.test/owner/repository/pull/99",
            },
          }),
        ]),
        pullRequestSummary: (input) =>
          Ref.updateAndGet(lookupCount, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 3 ? Deferred.succeed(mergeLookupStarted, undefined) : Effect.void,
            ),
            Effect.tap((count) => (count === 3 ? Deferred.await(releaseMergeLookup) : Effect.void)),
            Effect.map(() => makePullRequestSummary({ ...input, state: "open" })),
          ),
        onDispatch: () => Deferred.succeed(mergedThreadSettled, undefined),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

        yield* fixture.publishMerge;
        yield* Deferred.await(mergeLookupStarted);
        yield* Deferred.await(mergedThreadSettled);
        yield* Deferred.succeed(releaseMergeLookup, undefined);
        yield* reactor.drain;

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-in-app")],
        );
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.summaryCalls))
            .map((call) => call.number)
            .toSorted((left, right) => left - right),
          [42, 99, 99],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a merge does not settle a local thread on the branch of another thread's PR", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const mergedLink = {
        ...persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z")),
        snapshot: {
          ...persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z")).snapshot!,
          state: "merged" as const,
          mergedAt: NOW,
        },
      };
      const owner = makeThread("pr-owner", { branch: "feature", pullRequests: [mergedLink] });
      const sibling = makeThread("local-sibling", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      });
      const cachedSibling = makeThread("cached-sibling", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        branchPullRequest: {
          projectId: PROJECT_ID,
          repository: "owner/repository",
          number: 42,
          url: "https://example.test/owner/repository/pull/42",
        },
      });
      const legacyOwner = makeThread("legacy-owner", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        linkedPullRequest: cachedSibling.branchPullRequest,
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([owner, sibling, legacyOwner, cachedSibling]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleOnMerge: true,
          sidebarAutoSettleAfterDays: null,
        },
        branchPullRequest: () => Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishMerge;
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        expect(
          [
            ...new Set((yield* Ref.get(fixture.commands)).map((command) => command.threadId)),
          ].toSorted(),
        ).toEqual([legacyOwner.id, owner.id].toSorted());
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
  it.effect(
    "keeps a thread whose reused branch has a new open pull request in its project's repository",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const identity = (owner: string) => ({
          canonicalKey: `example.test/${owner}/repository`,
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: `https://example.test/${owner}/repository.git`,
          },
          provider: SourceControlProviderKind.make("github"),
          owner,
          name: "repository",
        });
        const project = (id: ProjectId, workspaceRoot: string): OrchestrationProjectShell => ({
          ...makeProject(id, workspaceRoot),
          repositoryIdentity: null,
        });
        const sameProject = project(PROJECT_ID, "/workspace/same");
        const otherProject = project(ProjectId.make("other-project"), "/workspace/other");
        const unknownProject = project(ProjectId.make("unknown-project"), "/workspace/unknown");
        const reusedThread = (id: string, projectId: ProjectId, repository: string) =>
          makeThread(id, {
            projectId,
            branch: "feature",
            branchPullRequest: {
              projectId,
              repository,
              number: 41,
              url: `https://example.test/${repository}/pull/41`,
            },
          });
        const sameThread = reusedThread("reused-same-repo", sameProject.id, "owner/repository");
        const otherThread = reusedThread("reused-other-repo", otherProject.id, "other/repository");
        const unknownThread = reusedThread(
          "reused-unknown-repo",
          unknownProject.id,
          "unknown/repository",
        );
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot(
            [sameThread, otherThread, unknownThread],
            [sameProject, otherProject, unknownProject],
          ),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
          pullRequestSummary: (input) =>
            Effect.succeed({
              ...makePullRequestSummary({ ...input, state: "merged" }),
              mergedAt: NOW,
            }),
          branchPullRequest: () => Effect.succeed(makeBranchPullRequest("open")),
          resolveRepositoryIdentity: (cwd, options) => {
            if (options?.refresh !== true) {
              return Effect.succeed(cwd === sameProject.workspaceRoot ? identity("other") : null);
            }
            if (cwd === sameProject.workspaceRoot) return Effect.succeed(identity("owner"));
            if (cwd === otherProject.workspaceRoot) return Effect.succeed(identity("other"));
            return Effect.succeed(null);
          },
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
          expect(
            (yield* Ref.get(fixture.commands)).map((command) => command.threadId).toSorted(),
          ).toEqual([otherThread.id]);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );
});

describe("ThreadSettlementServiceV2 terminals", () => {
  it.effect("keeps consuming settlements when one cleanup inherits an interrupt", () =>
    Effect.gen(function* () {
      const first = appThread("first", "settled");
      const next = appThread("next", "settled");
      let closes = 0;
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [first, next],
        onCloseIdle: () => (++closes === 1 ? Effect.interrupt : Effect.void),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(first));
        yield* fixture.publishEvent(settledEvent(next));
        yield* TestClock.adjust("0 seconds");
        assert.strictEqual(closes, 2);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each(["ready", "interrupted"] as const)(
    "resumes an interrupted settlement stream without replaying cleanup (startup baseline %s)",
    (baseline) =>
      Effect.gen(function* () {
        const first = appThread("first", "settled");
        const next = appThread("next", "settled");
        const firstStream = baseline === "ready" ? 1 : 2;
        let acquisitions = 0;
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [first, next],
          acquireDomainEvents: Effect.suspend(() => {
            if (++acquisitions < firstStream) return Effect.interrupt;
            return Effect.succeed(
              acquisitions === firstStream
                ? Stream.concat(
                    Stream.succeed(settledEvent(first)),
                    Stream.fromEffect(Effect.interrupt),
                  )
                : Stream.concat(Stream.succeed(settledEvent(next)), Stream.never),
            );
          }),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* service.start();
          assert.strictEqual(acquisitions, 1);
          assert.strictEqual(yield* Queue.size(fixture.closedIdle), 0);
          yield* Deferred.succeed(fixture.activation, undefined);
          yield* TestClock.adjust("1 second");
          assert.deepStrictEqual(yield* Queue.clear(fixture.closedIdle), [
            { threadId: first.id },
            { threadId: next.id },
          ]);
        }).pipe(Effect.scoped, Effect.provide(fixture.layer));
        yield* TestClock.adjust("10 minutes");
        assert.strictEqual(acquisitions, firstStream + 1);
      }),
  );

  it.effect.each(["re-engaged"] as const)(
    "skips settlement actions for a thread %s before the event ran",
    (state) =>
      Effect.gen(function* () {
        const settled = appThread("stale-thread", "settled", "/worktrees/stale");
        const current =
          state === "re-engaged"
            ? { ...settled, settledOverride: "active" as const }
            : { ...settled, deletedAt: DateTime.makeUnsafe(NOW) };
        const marker = appThread("marker-thread", "settled", "/worktrees/marker");
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [current, marker],
          existingWorktreePaths: ["/worktrees/stale", "/worktrees/marker"],
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* fixture.publishEvent(settledEvent(settled));
          yield* fixture.publishEvent(settledEvent(marker));
          assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: marker.id });
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("runs the settle script in the thread's own worktree", () =>
    Effect.gen(function* () {
      const warnings: string[] = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(JSON.stringify(message));
      });
      const shared = appThread("shared-checkout-thread", "settled");
      const missing = appThread("removed-worktree-thread", "settled", "/worktrees/removed");
      const worktree = appThread("worktree-thread", "settled", "/worktrees/thread");
      const scriptless = makeProject(ProjectId.make("scriptless-project"));
      const missingScriptless = {
        ...appThread("removed-worktree-scriptless-thread", "settled", "/worktrees/scriptless"),
        projectId: scriptless.id,
      };
      const teardown = {
        id: "teardown",
        name: "Teardown",
        command: "docker compose down",
        icon: "configure",
        runOnWorktreeCreate: false,
        runOnSettle: true,
      } as const;
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([], [{ ...makeProject(), scripts: [teardown] }, scriptless]),
        currentThreads: [shared, missing, missingScriptless, worktree],
        existingWorktreePaths: ["/worktrees/thread"],
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(shared));
        yield* fixture.publishEvent(settledEvent(missing));
        yield* fixture.publishEvent(settledEvent(missingScriptless));
        yield* fixture.publishEvent(settledEvent(worktree));
        const run = yield* Queue.take(fixture.scriptRuns);
        assert.strictEqual(run.threadId, worktree.id);
        assert.strictEqual(run.worktreePath, "/worktrees/thread");
        assert.strictEqual(run.trigger, "settle");
        // A removed worktree skips a configured settle script; the log is its only trace.
        assert.strictEqual(warnings.length, 1);
        assert.include(warnings[0], missing.id);
        assert.include(warnings[0], "/worktrees/removed");
      }).pipe(
        Effect.provide(
          fixture.layer.pipe(
            Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
          ),
        ),
      );
    }),
  );

  it.effect("skips the settle script for a subagent in its parent's worktree", () =>
    Effect.gen(function* () {
      const parent = appThread("subagent-parent", "settled", "/worktrees/parent");
      const subagent = (id: string, worktreePath: string) => ({
        ...appThread(id, "settled", worktreePath),
        lineage: {
          parentThreadId: parent.id,
          relationshipToParent: "subagent" as const,
          rootThreadId: parent.id,
        },
      });
      const shared = subagent("subagent-shared", "/worktrees/parent");
      const own = subagent("subagent-own", "/worktrees/own");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [parent, shared, own],
        existingWorktreePaths: ["/worktrees/parent", "/worktrees/own"],
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        // Events run in order, so the first run belongs to the second event
        // only if the shared-worktree child was skipped. Both still close.
        yield* fixture.publishEvent(settledEvent(shared));
        yield* fixture.publishEvent(settledEvent(own));
        assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: shared.id });
        assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: own.id });
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, own.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("runs one settle script at a time", () =>
    Effect.gen(function* () {
      const first = appThread("first-thread", "settled", "/worktrees/first");
      const second = appThread("second-thread", "settled", "/worktrees/second");
      const marker = appThread("marker-thread", "settled");
      const firstFinished = yield* Deferred.make<void>();
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [first, second, marker],
        existingWorktreePaths: ["/worktrees/first", "/worktrees/second"],
        onScriptRun: (input) =>
          Effect.succeed({
            status: "started",
            scriptId: "clean",
            scriptName: "Clean",
            scriptCommand: "clean",
            terminalId: `settle-${input.threadId}`,
            cwd: input.worktreePath,
            async: true,
            writeCompletion: Effect.void,
            completion: (input.threadId === first.id
              ? Deferred.await(firstFinished)
              : Effect.void
            ).pipe(Effect.as({ exitCode: 0, durationMs: 0 })),
          } as const),
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(first));
        yield* fixture.publishEvent(settledEvent(second));
        yield* fixture.publishEvent(settledEvent(marker));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, first.id);
        // Events run in order, so the second thread's settlement was handled before the marker's.
        for (const thread of [first, second, marker]) {
          assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: thread.id });
        }
        // A long first script keeps the slot, and storage cleanup still sees the queued thread.
        yield* TestClock.adjust("4 minutes");
        assert.strictEqual(yield* Queue.size(fixture.scriptRuns), 0);
        const pending = yield* PendingSettleScripts.PendingSettleScripts;
        assert.isTrue(pending.has(second.id));
        // A script that never finishes stops holding back the queue after five minutes.
        yield* TestClock.adjust("2 minutes");
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, second.id);
        yield* Deferred.succeed(firstFinished, undefined);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("runs a queued teardown after the server restarts", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const first = appThread("first-teardown", "settled", "/worktrees/first");
      const second = appThread("second-teardown", "settled", "/worktrees/second");
      const marker = appThread("settlement-marker", "settled");
      // Created already settled, as an imported agent session is, so it never queued a script.
      const imported = appThread("imported-session", "settled", "/worktrees/imported");
      for (const thread of [first, second, marker, imported]) {
        yield* projections.apply({
          type: "thread.created",
          id: EventId.make(`create:${thread.id}`),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload:
            thread === imported ? thread : { ...thread, settledOverride: null, settledAt: null },
        });
      }
      const finishFirst = yield* Deferred.make<void>();
      const resourceRunning = yield* Ref.make(true);
      const options = {
        snapshot: makeSnapshot(
          [],
          [
            {
              ...makeProject(),
              scripts: [
                {
                  id: "teardown",
                  name: "Teardown",
                  command: "node teardown.cjs",
                  icon: "configure",
                  runOnWorktreeCreate: false,
                  runOnSettle: true,
                },
              ],
            },
          ],
        ),
        existingWorktreePaths: ["/worktrees/first", "/worktrees/second", "/worktrees/imported"],
        projections,
        onScriptRun: (input) =>
          Effect.succeed({
            status: "started",
            scriptId: "teardown",
            scriptName: "Teardown",
            scriptCommand: "node teardown.cjs",
            terminalId: `teardown:${input.threadId}`,
            cwd: input.worktreePath,
            async: true,
            writeCompletion: Effect.void,
            completion: (input.threadId === first.id
              ? Deferred.await(finishFirst)
              : Ref.set(resourceRunning, false)
            ).pipe(Effect.as({ exitCode: 0, durationMs: 0 })),
          }),
      } satisfies HarnessOptions;
      const beforeRestart = yield* makeHarness(options);
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, beforeRestart.activation, beforeRestart.snapshotReads);
        for (const thread of [first, second, marker]) {
          const event = settledEvent(thread);
          yield* projections.apply(event);
          yield* beforeRestart.publishEvent(event);
        }
        for (const thread of [first, second, marker]) {
          assert.equal((yield* Queue.take(beforeRestart.closedIdle)).threadId, thread.id);
        }
        assert.equal((yield* Queue.take(beforeRestart.scriptRuns)).threadId, first.id);
        assert.isTrue((yield* PendingSettleScripts.PendingSettleScripts).has(second.id));
      }).pipe(Effect.provide(beforeRestart.layer), Effect.scoped);
      yield* Deferred.succeed(finishFirst, undefined);

      const afterRestart = yield* makeHarness(options);
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, afterRestart.activation, afterRestart.snapshotReads);
        yield* TestClock.adjust("0 seconds");
        assert.equal((yield* projections.getThread(second.id)).settledOverride, "settled");
        assert.isFalse(yield* Ref.get(resourceRunning));
        assert.deepEqual(
          (yield* Queue.takeAll(afterRestart.scriptRuns)).map((run) => run.threadId),
          [second.id],
        );
      }).pipe(Effect.provide(afterRestart.layer));
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("releases a settle script that fails to start", () =>
    Effect.gen(function* () {
      const failing = appThread("failing-start-thread", "settled", "/worktrees/failing");
      const next = appThread("next-thread", "settled", "/worktrees/next");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [failing, next],
        existingWorktreePaths: ["/worktrees/failing", "/worktrees/next"],
        onScriptRun: (input) =>
          input.threadId === failing.id ? Effect.die(new Error("unsupported shell")) : Effect.void,
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        const pending = yield* PendingSettleScripts.PendingSettleScripts;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(failing));
        yield* fixture.publishEvent(settledEvent(next));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, failing.id);
        // Scripts run one at a time, so the failed one is handled once the next one starts.
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, next.id);
        assert.isFalse(pending.has(failing.id));
        assert.deepEqual(
          (yield* Effect.service(PendingSettleScripts.PendingSettleScripts).pipe(
            Effect.provide(PendingSettleScripts.layer),
          )).unstarted
            .map((script) => script.threadId)
            .filter((id) => id === failing.id),
          [],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
});

describe("isSnoozed", () => {
  const snoozed = { snoozedAt: at(-2 * DAY_MS), snoozedUntil: at(DAY_MS) };
  it("defers existing input while new questions and approvals wake the thread", () => {
    const request = {
      id: RuntimeRequestId.make("question"),
      kind: "user_input" as const,
      createdAt: snoozed.snoozedAt,
    };
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, createdAt: at(-DAY_MS) } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, kind: "command" } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, snoozedAt: null, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(false);
  });
  it("defers existing user-action waits while newly marked ones wake the thread", () => {
    const waiting = (markedAt: DateTime.Utc) =>
      shell({
        ...snoozed,
        pendingBackgroundTasks: [
          {
            taskId: "login",
            kind: "command",
            awaited: true,
            needsUserAction: true,
            needsUserActionAt: DateTime.formatIso(markedAt),
          },
        ],
      });
    expect(ThreadSettlementService.isSnoozed(waiting(snoozed.snoozedAt), NOW_MS)).toBe(true);
    expect(ThreadSettlementService.isSnoozed(waiting(at(-DAY_MS)), NOW_MS)).toBe(false);
  });
  it("keeps a run completed after snoozing parked until the timer or a merge", () => {
    const thread = shell({
      ...snoozed,
      status: "completed",
      latestRunRequestedAt: at(-2 * DAY_MS + 1),
      latestRunStartedAt: at(-DAY_MS - 1),
      latestRunCompletedAt: at(-DAY_MS),
    });

    const input = {
      thread,
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-1)) },
      nowMs: NOW_MS,
      autoSettleAfterDays: 0,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.isSnoozed(thread, NOW_MS)).toBe(true);
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-DAY_MS));
    const reopened = { ...thread, settledOverride: "active" as const };
    expect(ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: reopened })).toEqual(
      at(-DAY_MS),
    );
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: reopened,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * DAY_MS)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, pullRequest: null }),
    ).toBeNull();
  });
});

describe("worktreeUsedByOtherThread", () => {
  it("waits for the last open thread in the worktree, not for children of a thread there", () => {
    const settling = ThreadId.make("thread-1");
    const sibling = (id: string, overrides: Partial<SettlementShell> = {}) =>
      shell({ id: ThreadId.make(id), ...overrides });
    const childOf = (parentThreadId: ThreadId) =>
      sibling("child", {
        lineage: { rootThreadId: parentThreadId, parentThreadId, relationshipToParent: "subagent" },
      });
    const used = (
      others: ReadonlyArray<SettlementShell>,
      archivedThreads: ReadonlyArray<SettlementShell> = [],
    ) =>
      ThreadSettlementService.worktreeUsedByOtherThread(settling, {
        threads: [shell(), ...others],
        archivedThreads,
      });

    expect(used([sibling("open")])).toBe(true);
    expect(used([sibling("settled", { settledOverride: "settled" })])).toBe(false);
    expect(used([childOf(settling)])).toBe(false);
    const archivedParent = sibling("archived-parent", { archivedAt: at(-1) });
    expect(used([childOf(archivedParent.id)], [archivedParent])).toBe(false);
  });
});

it.effect("resumes a merge stream that inherits an interrupt without losing queued merges", () =>
  Effect.gen(function* () {
    let starts = 0;
    const fixture = yield* makeHarness({
      snapshot: makeSnapshot([]),
      onMerges: Effect.suspend(() => (++starts === 1 ? Effect.interrupt : Effect.void)),
    });
    yield* Effect.gen(function* () {
      const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
      yield* startHarness(service, fixture.activation, fixture.snapshotReads);
      yield* fixture.publishMerge;
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Ref.get(fixture.snapshotReadCount), 2);
    }).pipe(Effect.scoped, Effect.provide(fixture.layer));
    yield* fixture.publishMerge;
    yield* TestClock.adjust("10 minutes");
    assert.strictEqual(starts, 2);
    assert.strictEqual(yield* Ref.get(fixture.snapshotReadCount), 2);
  }),
);

it.effect("settles later merges after a merge sweep inherits an interrupt, until shutdown", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    let interrupts = 0;
    const thread = makeThread("merged-in-app", {
      latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      linkedPullRequest: {
        projectId: PROJECT_ID,
        repository: "Owner/Repository",
        number: 42,
        url: "https://example.test/owner/repository/pull/42",
      },
    });
    const snapshot = makeSnapshot([thread]);
    const fixture = yield* makeHarness({
      snapshot,
      projections: {
        getSettlementCandidates: () =>
          Effect.suspend(() =>
            interrupts-- > 0 ? Effect.interrupt : Effect.succeed(snapshot.threads),
          ),
        getShellSnapshot: () => Effect.die("unused"),
        getThread: () => Effect.die("unused"),
      } as never,
    });
    yield* Effect.gen(function* () {
      const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
      yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
      interrupts = 1;
      yield* fixture.publishMerge;
      yield* Queue.take(fixture.snapshotReads);
      assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

      yield* fixture.publishMerge;
      yield* TestClock.adjust("1 second");
      yield* reactor.drain;
      assert.deepStrictEqual(
        (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
        [thread.id],
      );
    }).pipe(Effect.scoped, Effect.provide(fixture.layer));

    yield* Queue.clear(fixture.snapshotReads);
    yield* fixture.publishMerge;
    yield* TestClock.adjust("10 minutes");
    assert.strictEqual(yield* Queue.size(fixture.snapshotReads), 0);
  }),
);

it.effect.each(["ready", "interrupted"] as const)(
  "resumes dependency changes after an inherited interrupt and stops on shutdown (startup %s)",
  (startup) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const firstThread = makeThread("dep-first", {
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      });
      const nextThread = makeThread("dep-next", {
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      });
      const firstPubSub = yield* PubSub.unbounded<DependencyChanges.Change>();
      const livePubSub = yield* PubSub.unbounded<DependencyChanges.Change>();
      let subscribes = 0;
      const dependencyChanges: DependencyChanges.DependencyChanges["Service"] = {
        generation: () => 0,
        beginSend: () => {},
        endSend: () => {},
        isSending: () => false,
        subscribe: Effect.suspend(() => {
          subscribes += 1;
          if (startup === "interrupted" && subscribes === 1) {
            return Effect.interrupt;
          }
          if (startup === "ready" && subscribes === 1) {
            return PubSub.subscribe(firstPubSub);
          }
          return PubSub.subscribe(livePubSub);
        }),
        publish: (change) => PubSub.publish(livePubSub, change).pipe(Effect.asVoid),
      };
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([firstThread, nextThread]),
        dependencyChanges,
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* service.start();
        if (startup === "ready") {
          assert.strictEqual(subscribes, 1);
          // Publish before activation to verify the initial subscription is preserved.
          yield* PubSub.publish(firstPubSub, { threadIds: [firstThread.id], sequence: 1 });
        }
        yield* Deferred.succeed(fixture.activation, undefined);
        yield* Queue.take(fixture.snapshotReads);
        if (startup === "ready") {
          yield* Queue.take(fixture.snapshotReads);
          yield* service.drain;
          assert.isTrue((yield* Ref.get(fixture.candidateReads)).includes(firstThread.id));
          // End the first subscription so the stream exits and must re-subscribe.
          yield* PubSub.shutdown(firstPubSub);
          yield* TestClock.adjust("1 second");
          assert.strictEqual(subscribes, 2);
        } else {
          yield* TestClock.adjust("1 second");
          assert.strictEqual(subscribes, 2);
        }

        yield* PubSub.publish(livePubSub, { threadIds: [nextThread.id], sequence: 2 });
        yield* Queue.take(fixture.snapshotReads);
        yield* service.drain;
        assert.isTrue((yield* Ref.get(fixture.candidateReads)).includes(nextThread.id));
      }).pipe(Effect.scoped, Effect.provide(fixture.layer));

      yield* Queue.clear(fixture.snapshotReads);
      yield* PubSub.publish(livePubSub, { threadIds: [nextThread.id], sequence: 3 });
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual(subscribes, 2);
      assert.strictEqual(yield* Queue.size(fixture.snapshotReads), 0);
    }),
);

it.effect("resumes periodic full sweeps after an inherited interrupt, until shutdown", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    const baseClock = yield* Clock.Clock;
    const sleepInterrupted = yield* Deferred.make<void>();
    let interruptedPeriodicSleep = false;
    const interruptingClock: Clock.Clock = Object.assign(Object.create(baseClock), {
      sleep: (duration: Duration.Duration) =>
        Duration.toMillis(duration) === 60_000 && !interruptedPeriodicSleep
          ? Effect.sync(() => {
              interruptedPeriodicSleep = true;
            }).pipe(
              Effect.andThen(Deferred.succeed(sleepInterrupted, undefined)),
              Effect.andThen(Effect.interrupt),
            )
          : baseClock.sleep(duration),
    });
    const fixture = yield* makeHarness({
      snapshot: makeSnapshot([]),
    });
    yield* Effect.gen(function* () {
      const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
      yield* startHarness(service, fixture.activation, fixture.snapshotReads);
      yield* Deferred.await(sleepInterrupted);
      assert.strictEqual(yield* Ref.get(fixture.snapshotReadCount), 1);

      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Ref.get(fixture.snapshotReadCount), 2);
      yield* Queue.take(fixture.snapshotReads);
      yield* service.drain;

      yield* TestClock.adjust("1 minute");
      assert.strictEqual(yield* Ref.get(fixture.snapshotReadCount), 3);
      yield* Queue.take(fixture.snapshotReads);
      yield* service.drain;
    }).pipe(
      Effect.scoped,
      Effect.provide(fixture.layer),
      Effect.provideService(Clock.Clock, interruptingClock),
    );

    yield* Queue.clear(fixture.snapshotReads);
    yield* TestClock.adjust("10 minutes");
    assert.strictEqual(yield* Queue.size(fixture.snapshotReads), 0);
  }),
);

it.effect("resumes settings changes after an inherited interrupt, until shutdown", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    let starts = 0;
    const fixture = yield* makeHarness({
      snapshot: makeSnapshot([]),
      onSettingsChanges: Effect.suspend(() => (++starts === 1 ? Effect.interrupt : Effect.void)),
    });
    yield* Effect.gen(function* () {
      const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
      yield* startHarness(service, fixture.activation, fixture.snapshotReads);
      yield* TestClock.adjust("1 second");
      assert.strictEqual(starts, 2);

      yield* fixture.updateSettings({ sidebarAutoSettleAfterDays: 4 });
      yield* Queue.take(fixture.snapshotReads);
      yield* service.drain;
      assert.strictEqual(yield* Ref.get(fixture.snapshotReadCount), 2);
    }).pipe(Effect.scoped, Effect.provide(fixture.layer));

    yield* Queue.clear(fixture.snapshotReads);
    yield* fixture.updateSettings({ sidebarAutoSettleAfterDays: 5 });
    yield* TestClock.adjust("10 minutes");
    assert.strictEqual(starts, 2);
    assert.strictEqual(yield* Queue.size(fixture.snapshotReads), 0);
  }),
);

it.effect("resumes pull request refresh stream after an inherited interrupt, until shutdown", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    let starts = 0;
    const thread = makeThread("quiet-refresh", {
      latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      linkedPullRequest: {
        projectId: PROJECT_ID,
        repository: "owner/repository",
        number: 42,
        url: "https://example.test/owner/repository/pull/42",
      },
    });
    const fixture = yield* makeHarness({
      snapshot: makeSnapshot([thread]),
      pullRequestSummary: (input) =>
        Effect.succeed(
          makePullRequestSummary({
            ...input,
            state: "open",
            updatedAt: "2026-08-27T00:00:00.000Z",
          }),
        ),
      onRefreshes: Effect.suspend(() => (++starts === 1 ? Effect.interrupt : Effect.void)),
    });
    yield* Effect.gen(function* () {
      const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
      yield* startHarness(service, fixture.activation, fixture.snapshotReads);
      assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);

      yield* TestClock.adjust("1 second");
      assert.strictEqual(starts, 2);

      // Refresh clears quiet throttling so the next 1-minute sweep rereads immediately.
      yield* fixture.publishRefresh;
      yield* TestClock.adjust("1 minute");
      yield* Queue.take(fixture.snapshotReads);
      yield* service.drain;
      assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);
    }).pipe(Effect.scoped, Effect.provide(fixture.layer));

    yield* Queue.clear(fixture.snapshotReads);
    yield* fixture.publishRefresh;
    yield* TestClock.adjust("10 minutes");
    assert.strictEqual(starts, 2);
    assert.strictEqual(yield* Queue.size(fixture.snapshotReads), 0);
  }),
);
