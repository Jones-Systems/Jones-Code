import { pendingGuardHolds } from "../jones/destructiveGuardHold/threadState.ts";
import * as RetirementReceipts from "../jones/workspaceRetirement/Receipts.ts";
import * as RetirementRuntime from "../jones/workspaceRetirement/Runtime.ts";
import * as SettlementRecovery from "../jones/workspaceRetirement/SettlementRecovery.ts";
import * as RetirementConfig from "../config.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as Scope from "effect/Scope";
import * as ConversationPolicy from "../jones/conversationWorkspace/ConversationPolicy.ts";
import { backgroundRead } from "../jones/serverParallelism/readClassification.ts";
import { keepRunning } from "../jones/liveness/keepRunning.ts";
import * as DependencyChanges from "../jones/threadResultDependencies/DependencyChanges.ts";
import { makeUsageLimitRecoveryStore } from "../jones/usageLimitRecovery/Store.ts";
import { LifecycleError } from "../jones/workspaceLifecycle/Protocol.ts";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveProjectSettings, resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { CommandId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  isOrchestrationV2WorkActive,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestSnapshot } from "@t3tools/contracts/threadPullRequest";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as GitManager from "../git/GitManager.ts";
import { withOperation } from "../jones/workspaceLifecycle/NativeOperation.ts";
import { beforeCleanup } from "../jones/workspaceLifecycle/NativeBoundary.ts";
import { workModeSettlementActivity } from "../jones/workMode/Settlement.ts";
import {
  pullRequestSettlement,
  verifyLinkedSettlement,
} from "../jones/orchestration/PullRequestSettlement.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makeForegroundWorkTracker } from "./foregroundWork.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  legacyThreadPullRequestKey,
  resolveThreadPullRequestChains,
  threadPullRequestKeysEqual,
  threadPullRequestKeyOf,
} from "../sourceControl/threadPullRequests.ts";
import { makeNoPullRequestRechecks } from "./noPullRequestRechecks.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { PendingSettleScripts } from "./PendingSettleScripts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { QUIET_AFTER_MS, QUIET_SYNC_INTERVAL_MS } from "./PullRequestSyncReactor.ts";
import { settleProjectScript, resolveProjectScripts } from "@t3tools/shared/projectScripts";

const isRetirementError = Schema.is(RetirementReceipts.RetirementError);

type SettlementPullRequest = Pick<ThreadPullRequestSnapshot, "state" | "closedAt" | "mergedAt"> & {
  readonly key?: string;
  readonly explicitlyLinked?: boolean;
};

const DAY_MS = 24 * 60 * 60 * 1_000;

function toMillis(value: DateTime.Utc | null | undefined): number | null {
  return value == null ? null : DateTime.toEpochMillis(value);
}

function latestMillis(values: ReadonlyArray<number | null>): number | null {
  let latest: number | null = null;
  for (const value of values) {
    if (value === null) continue;
    if (latest === null || value > latest) latest = value;
  }
  return latest;
}

function threadActivityAtMs(thread: ProjectionStore.ProjectionSettlementCandidate): number {
  return (
    latestMillis([
      toMillis(thread.latestUserMessageAt),
      toMillis(thread.latestRunRequestedAt),
      toMillis(thread.latestRunStartedAt),
      toMillis(thread.latestRunCompletedAt),
    ]) ?? DateTime.toEpochMillis(thread.createdAt)
  );
}

function pullRequestMatchesProject(
  pullRequest: GitManager.GitBranchPullRequest,
  project: {
    readonly repositoryIdentity?: { readonly canonicalKey: string } | null | undefined;
  },
): boolean {
  return (
    pullRequest.repositoryKey !== null &&
    project.repositoryIdentity != null &&
    sourceControlDefinitions.canonicalRepositoryKey(pullRequest.repositoryKey) ===
      sourceControlDefinitions.canonicalRepositoryKey(project.repositoryIdentity.canonicalKey)
  );
}

function branchPullRequestKey(pullRequest: GitManager.GitBranchPullRequest): string | null {
  const parsed = sourceControlDefinitions.parseChangeRequestUrl(pullRequest.url)?.link;
  if (parsed !== undefined && parsed.number === pullRequest.number) {
    return threadPullRequestKeyOf(parsed);
  }
  const separator = pullRequest.repositoryKey?.indexOf("/") ?? -1;
  if (pullRequest.repositoryKey == null || separator <= 0) return null;
  return threadPullRequestKeyOf({
    host: pullRequest.repositoryKey.slice(0, separator),
    repository: pullRequest.repositoryKey.slice(separator + 1),
    number: pullRequest.number,
  });
}

const branchSettlementResult = <E, R>(
  pullRequest: GitManager.GitBranchPullRequest | null,
  explicitlyLinked: Effect.Effect<ReadonlySet<string>, E, R>,
): Effect.Effect<SettlementPullRequest | null, E, R> => {
  if (pullRequest === null || pullRequest.state === "open") return Effect.succeed(pullRequest);
  const key = branchPullRequestKey(pullRequest);
  if (key === null) return Effect.succeed(pullRequest);
  return Effect.map(explicitlyLinked, (linked) => ({
    ...pullRequest,
    key,
    explicitlyLinked: linked.has(key),
  }));
};

type SettlementPullRequestLink = NonNullable<
  ProjectionStore.ProjectionSettlementCandidate["pullRequests"]
>[number];

function terminalTimeMs(value: string | null | undefined): number {
  if (value == null) return Number.NEGATIVE_INFINITY;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? Number.NEGATIVE_INFINITY : timestamp;
}

/** When the linked pull request merged or closed, or -Infinity if it has not. */
function linkTerminalAtMs({ snapshot }: SettlementPullRequestLink): number {
  return terminalTimeMs(snapshot?.state === "merged" ? snapshot.mergedAt : snapshot?.closedAt);
}

/** Exclude links added after merge or close; they record completed work rather than outcomes this thread awaits. */
function settlementPullRequestLinks(
  links: ReadonlyArray<SettlementPullRequestLink>,
): ReadonlyArray<SettlementPullRequestLink> {
  return links.filter((link) => {
    if (link.snapshot === null || link.snapshot.state === "open") return true;
    const linkedAtMs = Date.parse(link.linkedAt);
    return Number.isNaN(linkedAtMs) || linkTerminalAtMs(link) >= linkedAtMs;
  });
}

// Agents also link PRs they handle from another checkout. A branch name alone
// can match a different repository or a fork.
function threadOwnsPullRequest(
  thread: ProjectionStore.ProjectionSettlementCandidate,
  branchLink?: SettlementPullRequestLink,
) {
  const branch = thread.branchPullRequest && legacyThreadPullRequestKey(thread.branchPullRequest);
  return (link: SettlementPullRequestLink) =>
    link === branchLink ||
    link.source === "created" ||
    link.source === "manual" ||
    link.reviewTarget === true ||
    (link.snapshot?.state === "merged" &&
      thread.settleOnMerge?.[threadPullRequestKeyOf(link)] === true) ||
    (branch != null && threadPullRequestKeysEqual(link, branch));
}

// Jones returns the link, not its snapshot: the settlement records which link settled it.
function latestOwnedPullRequestLink(
  thread: ProjectionStore.ProjectionSettlementCandidate,
  links: ReadonlyArray<SettlementPullRequestLink>,
  branchLink: SettlementPullRequestLink | undefined,
): SettlementPullRequestLink | null {
  const owns = threadOwnsPullRequest(thread, branchLink);
  if (!links.some(owns)) return null;
  const candidates = links.every(owns)
    ? links
    : resolveThreadPullRequestChains(links).flatMap(({ layers }) =>
        layers.some(owns) ? layers : [],
      );
  const latest = candidates.reduce((current, candidate) =>
    linkTerminalAtMs(candidate) > linkTerminalAtMs(current) ? candidate : current,
  );
  return latest;
}

function needsPullRequestLookup(thread: ProjectionStore.ProjectionSettlementCandidate): boolean {
  const links = visibleThreadPullRequests(thread.pullRequests ?? []);
  if (links.length === 0) return true;
  // Never look up a legacy link again after the link-time check excluded it.
  if (thread.linkedPullRequest != null) return false;
  const owns = threadOwnsPullRequest(thread);
  return links.every(
    (link) => link.snapshot !== null && link.snapshot.state !== "open" && !owns(link),
  );
}

/** Absolute age bounds clock skew in both directions and expires stale pre-adoption data. */
export function threadHasQueuedTurnStart(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "latestUserMessageAt"
    | "latestRunRequestedAt"
    | "latestRunStartedAt"
    | "latestRunCompletedAt"
    | "latestRunId"
    | "status"
  >,
  nowMs: number,
): boolean {
  const messageAtMs = toMillis(thread.latestUserMessageAt);
  if (messageAtMs === null || thread.status === "failed") return false;
  const age = nowMs - messageAtMs;
  if (Number.isNaN(age) || Math.abs(age) > Orchestrator.QUEUED_TURN_START_GRACE_MS) return false;
  if (thread.latestRunId === null) return true;
  return [
    toMillis(thread.latestRunRequestedAt),
    toMillis(thread.latestRunStartedAt),
    toMillis(thread.latestRunCompletedAt),
  ].every((value) => value === null || value < messageAtMs);
}

function settlingPullRequestState(
  thread: Pick<
    ProjectionStore.ProjectionSettlementCandidate,
    "createdAt" | "latestResumingMessageAt" | "settledOverride" | "snoozedAt" | "settleOnMerge"
  >,
  pullRequest: SettlementPullRequest,
  autoSettleOnMerge: boolean,
): "merged" | "closed" | null {
  if (
    pullRequest.state !== "closed" &&
    (pullRequest.state !== "merged" ||
      !autoSettleOnMerge ||
      (pullRequest.key !== undefined && thread.settleOnMerge?.[pullRequest.key] === false))
  ) {
    return null;
  }
  const terminalAt = pullRequest.state === "merged" ? pullRequest.mergedAt : pullRequest.closedAt;
  if (terminalAt == null) return null;
  const userAnchorMs = latestMillis([
    toMillis(thread.createdAt),
    toMillis(thread.latestResumingMessageAt),
    thread.settledOverride === "active" ? toMillis(thread.snoozedAt) : null,
  ]);
  if (userAnchorMs === null) return null;
  const pullRequestAtMs = Date.parse(terminalAt);
  return pullRequestAtMs >= userAnchorMs ? pullRequest.state : null;
}

export function isAutoSettlementCandidate(
  thread: Omit<ProjectionStore.ProjectionSettlementCandidate, "latestResumingMessageAt">,
  nowMs: number,
): boolean {
  if (thread.archivedAt !== null || thread.settledOverride === "settled") return false;
  if (
    thread.settledOverride === "active" &&
    (thread.snoozedAt == null || !isSnoozed(thread, nowMs))
  ) {
    return false;
  }
  if (thread.pinnedAt != null || thread.autoSettleDisabledAt != null) return false;
  if (thread.pendingRuntimeRequest !== null) return false;
  // Blocked tool calls wait until the user has seen them. A delegated thread's outcome goes to
  // its parent instead.
  if (thread.hasUnseenPermissionDenial === true && !isDelegatedAppThread(thread)) return false;
  // A guest is waiting on the owner; settling would hide the Request.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return false;
  if (thread.activityRunStatus != null) return false;
  const pendingTasks = thread.pendingBackgroundTasks ?? [];
  if (backgroundWorkHoldsCompletion(pendingTasks)) return false;
  // Settling ends a watch, which would silently drop a reviewer's later comments.
  if (pendingTasks.some(isPullRequestWatchTask)) return false;
  return !threadHasQueuedTurnStart(thread, nowMs);
}

export const isSnoozed = ProjectionStore.isSnoozed;

/**
 * Another open thread in the worktree may still need what a settle script tears down, so only the
 * last one to leave runs it. Children that leave cleanup to a parent there, archived or not, don't
 * hold it back.
 */
export function worktreeUsedByOtherThread(
  threadId: ThreadId,
  worktree: {
    readonly threads: ReadonlyArray<
      Pick<OrchestrationV2ThreadShell, "id" | "settledOverride" | "lineage">
    >;
    readonly archivedThreads: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id">>;
  },
): boolean {
  const ids = new Set([...worktree.threads, ...worktree.archivedThreads].map(({ id }) => id));
  return worktree.threads.some(
    (other) =>
      other.id !== threadId &&
      other.settledOverride !== "settled" &&
      (other.lineage.parentThreadId === null || !ids.has(other.lineage.parentThreadId)),
  );
}

interface AutoSettlementInput {
  readonly thread: ProjectionStore.ProjectionSettlementCandidate;
  readonly pullRequest: SettlementPullRequest | null;
  readonly nowMs: number;
  readonly autoSettleAfterDays: number | null;
  readonly autoSettleOnMerge: boolean;
  readonly autoSettleKeepPullRequests?: boolean;
}

export function resolveAutoSettlementAt(input: AutoSettlementInput): DateTime.Utc | null {
  return resolveAutoSettlement(input)?.settledAt ?? null;
}

function resolveAutoSettlement(input: AutoSettlementInput) {
  const { thread } = input;
  let pullRequest = input.pullRequest;
  let settlingLink: SettlementPullRequestLink | null = null;
  let visibleLinks = visibleThreadPullRequests(thread.pullRequests ?? []);
  let branchLink: SettlementPullRequestLink | undefined;
  if (pullRequest?.explicitlyLinked) {
    // Threads share a branch lookup, not its ownership. Use the lookup's terminal
    // time before filtering late links: the saved snapshot may not have it yet.
    const key = pullRequest.key;
    const index = visibleLinks.findIndex((link) => threadPullRequestKeyOf(link) === key);
    const link = visibleLinks[index];
    if (!link?.snapshot || link.snapshot.state === "open") return null;
    // Either read can predate a reopen. A merge is final; otherwise use the latest close.
    const { snapshot } = link;
    branchLink = {
      ...link,
      snapshot: {
        ...snapshot,
        state: snapshot.state === "merged" ? "merged" : pullRequest.state,
        mergedAt: snapshot.mergedAt ?? pullRequest.mergedAt,
        closedAt:
          terminalTimeMs(snapshot.closedAt) > terminalTimeMs(pullRequest.closedAt)
            ? snapshot.closedAt
            : pullRequest.closedAt,
      },
    };
    visibleLinks = visibleLinks.with(index, branchLink);
  }
  const links = settlementPullRequestLinks(visibleLinks);
  if (branchLink && !links.includes(branchLink)) return null;
  // An open or never-synced link means the pull request may not have finished,
  // so only inactivity can settle the thread, never a merged or closed lookup.
  const hasUnfinishedLink = links.some(
    (link) => link.snapshot === null || link.snapshot.state === "open",
  );
  if (hasUnfinishedLink) {
    pullRequest = null;
  } else if (links.length > 0) {
    // Upstream: the latest link the thread owns settles it; with none owned, its branch lookup does.
    const latest = latestOwnedPullRequestLink(thread, links, branchLink);
    settlingLink = latest;
    pullRequest =
      latest === null || latest.snapshot === null
        ? input.pullRequest
        : {
            key: threadPullRequestKeyOf(latest),
            state: latest.snapshot.state,
            mergedAt: latest.snapshot.mergedAt ?? null,
            closedAt: latest.snapshot.closedAt ?? null,
          };
  }
  if (!isAutoSettlementCandidate(thread, input.nowMs)) return null;
  const activityAtMs = threadActivityAtMs(thread);
  const state =
    pullRequest && settlingPullRequestState(thread, pullRequest, input.autoSettleOnMerge);
  if (state !== null) {
    // A queued run hides the watch from the shell even while its final notification is owed.
    if (visibleLinks.some((link) => link.watch !== undefined)) return null;
    // A live monitor keeps Jones threads waiting even without an explicit awaited flag.
    if (thread.pendingBackgroundTasks?.some((task) => task.kind === "monitor")) return null;
    return { settledAt: DateTime.makeUnsafe(activityAtMs), pullRequestState: state, settlingLink };
  }
  // Snooze defers inactivity settlement only; a finished pull request still settles the thread.
  if (isSnoozed(thread, input.nowMs)) return null;
  const hasPullRequest =
    links.length > 0 ||
    pullRequest !== null ||
    thread.linkedPullRequest != null ||
    thread.branchPullRequest != null;
  if (input.autoSettleKeepPullRequests === true && hasPullRequest) return null;
  if (input.autoSettleAfterDays === null) return null;
  const snoozedUntilMs = toMillis(thread.snoozedUntil);
  const timerWakeAtMs =
    snoozedUntilMs !== null && snoozedUntilMs <= input.nowMs ? snoozedUntilMs : null;
  const inactivityAtMs =
    latestMillis([activityAtMs, toMillis(thread.lastSnoozeWakeAt), timerWakeAtMs]) ?? activityAtMs;
  return inactivityAtMs < input.nowMs - input.autoSettleAfterDays * DAY_MS
    ? { settledAt: DateTime.makeUnsafe(inactivityAtMs), pullRequestState: null, settlingLink: null }
    : null;
}

// Jones: exported for the retained service-level settlement suite.
export class ThreadSettlementServiceV2 extends Context.Service<
  ThreadSettlementServiceV2,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadSettlementService/ThreadSettlementServiceV2") {}

function autoSettlementConfigured(
  settings: import("@t3tools/contracts/settings").ServerSettings,
): boolean {
  if (settings.sidebarAutoSettleOnMerge || settings.sidebarAutoSettleAfterDays !== null) {
    return true;
  }
  return Object.values(settings.projectSettingsOverrides).some(
    (entry) =>
      entry.sidebarAutoSettleOnMerge === true ||
      (entry.sidebarAutoSettleAfterDays !== undefined && entry.sidebarAutoSettleAfterDays !== null),
  );
}

function autoSettlementSettingsKey(
  settings: import("@t3tools/contracts/settings").ServerSettings,
): string {
  return JSON.stringify([
    settings.sidebarAutoSettleOnMerge,
    settings.sidebarAutoSettleAfterDays,
    settings.sidebarAutoSettleKeepPullRequests,
    Object.entries(settings.projectSettingsOverrides)
      .filter(
        ([, entry]) =>
          entry.sidebarAutoSettleOnMerge !== undefined ||
          entry.sidebarAutoSettleAfterDays !== undefined ||
          entry.sidebarAutoSettleKeepPullRequests !== undefined,
      )
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([projectId, entry]) => [
        projectId,
        entry.sidebarAutoSettleOnMerge ?? "inherit",
        entry.sidebarAutoSettleAfterDays === undefined
          ? "inherit"
          : entry.sidebarAutoSettleAfterDays,
        entry.sidebarAutoSettleKeepPullRequests ?? "inherit",
      ]),
  ]);
}

export const make = Effect.gen(function* () {
  const guardState = yield* pendingGuardHolds;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const git = yield* GitManager.GitManager;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // A shell merge or close sends no event, and the branch lookup caches an open pull request for
  // a minute, so these threads' next lookup reads the host fresh.
  const shellClosedThreads = new Set<ThreadId>();
  // Each summary read can be a host CLI process (one `az` per read on Azure DevOps), so a quiet
  // open pull request is read on the sync reactor's quiet cadence rather than every sweep.
  const quietOpenReadAt = new Map<string, number>();
  const quietReadKey = (reference: {
    readonly projectId: string;
    readonly repository: string;
    readonly number: number;
  }) => `${reference.projectId}\0${reference.repository.toLowerCase()}\0${reference.number}`;
  // A host can finish a merge minutes after the app's merge action and its refresh, and Azure's
  // updatedAt never moves while open, so pull requests stay on the fast cadence for a while after.
  // Sweeps that started before the pause fail the same check, so their reads record nothing.
  let quietPausedAtMs = Number.NEGATIVE_INFINITY;
  const pauseQuietReads = Effect.fn("ThreadSettlementServiceV2.pauseQuietReads")(function* () {
    quietPausedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
    quietOpenReadAt.clear();
  });
  const terminals = yield* TerminalManager.TerminalManager;
  const projectScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const pendingSettleScripts = yield* PendingSettleScripts;
  const settleScriptRuns = yield* FiberSet.make<void>();
  const settleScriptSlot = yield* Semaphore.make(1);
  // Repeated thread.settled retains settledAt; run the action only once per settlement.
  // After a slot timeout several shells can cover the same settlement. Zero means completed.
  const settleActions = new Map<
    ThreadId,
    { at: number; pendingWrites: number; waiting: boolean }
  >();
  const noPullRequestRechecks = makeNoPullRequestRechecks();
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const usageLimitRecovery = Option.isSome(sql)
    ? makeUsageLimitRecoveryStore(sql.value)
    : undefined;
  const retirementConfig = yield* Effect.serviceOption(RetirementConfig.ServerConfig);
  const retirementScope = yield* Effect.scope;
  const retirement = Option.isSome(sql)
    ? yield* RetirementReceipts.Receipts.pipe(
        Effect.provide(RetirementReceipts.layer),
        Effect.provideService(SqlClient.SqlClient, sql.value),
      )
    : null;
  const recordRetirementProposal = Effect.fn("ThreadSettlementServiceV2.recordRetirementProposal")(
    function* (thread: Pick<OrchestrationV2ThreadShell, "id" | "projectId">, worktreePath: string) {
      if (Option.isNone(sql) || Option.isNone(retirementConfig)) return;
      const project = yield* projectStore.get(thread.projectId);
      if (Option.isNone(project)) return;
      const rules = resolveWorktreeCleanup(yield* settingsService.getSettings, thread.projectId);
      yield* RetirementRuntime.evaluate({
        cause: "settlement",
        worktree: worktreePath,
        projectRoot: project.value.workspaceRoot,
        threadId: thread.id,
        rules,
        execute: false,
        admit: Effect.void,
        revalidate: Effect.void,
      }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql.value),
        Effect.provideService(RetirementConfig.ServerConfig, retirementConfig.value),
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        Effect.catch(() => Effect.void),
      );
    },
  );

  const revalidatePullRequest = Effect.fn("ThreadSettlementServiceV2.revalidatePullRequest")(
    function* (input: AutoSettlementInput) {
      // Capture before revalidation so the transaction also catches same-millisecond writes.
      const sequence = yield* orchestrator
        .getThreadEventSequence(input.thread.id)
        .pipe(backgroundRead);
      // Links and work can change during a shared forge lookup. Use the final winning link.
      const [current] = yield* projections
        .getSettlementCandidates(input.thread.id)
        .pipe(backgroundRead);
      if (current === undefined || toMillis(current.updatedAt) !== toMillis(input.thread.updatedAt))
        return null;
      const decision = resolveAutoSettlement({ ...input, thread: current });
      if (decision?.pullRequestState == null) return null;
      // Settlement candidates omit provider goals regardless of the latest run's status.
      // A queued or rolled-back latest run hides work from earlier runs too.
      // Later summaries still omit follow-ups bound to a rewound run.
      const latestRolledBack = current.status === "rolled_back";
      const hidesBackgroundWork = current.status === "queued" || latestRolledBack;
      const endedWatches = new Map<string, string>();
      for (const link of visibleThreadPullRequests(current.pullRequests ?? [])) {
        if (link.endedWatch)
          endedWatches.set(threadPullRequestKeyOf(link), link.endedWatch.startedAt);
      }
      const records = yield* projections
        .getThreadRecords(
          current.id,
          hidesBackgroundWork
            ? ["subagents", "providerThreads", "turnItems", "runs"]
            : ["subagents", "providerThreads", "runs"],
          {
            omitSettledSubagents: true,
            omitSettledSubagentRecords: true,
            turnItemTypes: ["command_execution"],
            turnItemStatuses: ["pending", "running", "waiting"],
            runStatuses: ["rolled_back", "queued"],
          },
        )
        .pipe(backgroundRead);
      const rolledBack = new Map(
        records.runs.filter((run) => run.status === "rolled_back").map((run) => [run.id, run]),
      );
      // A provider failure can hold a wake past grace, even behind other queued runs.
      // Without an ended watch, only read messages reserved by a rewound owner.
      const queued = new Map(
        records.runs
          .filter((run) => run.status === "queued")
          .map((run) => [run.userMessageId, run.id]),
      );
      const queuedIds =
        endedWatches.size > 0
          ? [...queued.keys()]
          : [...rolledBack.values()].flatMap((run) => {
              const cohort = run.delegatedCompletion;
              const id = cohort?.delivery?.messageId;
              return cohort?.disposition === "open" && id !== undefined && queued.has(id)
                ? [id]
                : [];
            });
      const messages =
        queuedIds.length > 0
          ? yield* projections.getMessagesById(current.id, queuedIds).pipe(backgroundRead)
          : undefined;
      if (messages && endedWatches.size > 0) {
        // Match queue delivery: any still-current stamp keeps a grouped notice deliverable.
        for (const message of messages.values()) {
          const source = message.notification?.source;
          if (source?.kind !== "monitor" || !source.pullRequest) continue;
          const stamps = [source.pullRequest, ...(source.otherPullRequests ?? [])];
          if (
            stamps.some(
              (stamp) =>
                stamp.watchEnded === true &&
                endedWatches.get(threadPullRequestKeyOf(stamp)) === stamp.watchStartedAt,
            )
          )
            return null;
        }
      }
      const hasHiddenDelegate = records.subagents.some((task) => {
        if (task.origin !== "app_owned") return false;
        const owner = task.runId === null ? undefined : rolledBack.get(task.runId);
        // Otherwise the summary already accounts for runs with a reserved delivery.
        if (!hidesBackgroundWork && owner === undefined) return false;
        if (
          (latestRolledBack || owner !== undefined) &&
          (task.cancelledRunId !== undefined || task.completionDelivery?.state === "disposed")
        )
          return false;
        // A child can finish after its owner rolls back and keep its original start time.
        // Only a current queued claim distinguishes it from obsolete pre-rewind siblings.
        if (
          owner?.completedAt != null &&
          DateTime.isLessThan(task.startedAt ?? task.updatedAt, owner.completedAt)
        ) {
          const cohort = owner.delegatedCompletion;
          const delivery = cohort?.delivery;
          if (
            task.completionDelivery?.state !== "claimed" ||
            cohort?.disposition !== "open" ||
            !delivery
          )
            return false;
          const message = messages?.get(delivery.messageId);
          const wake = message?.delegatedCompletion;
          return (
            message?.runId === queued.get(delivery.messageId) &&
            wake?.parentRunId === owner.id &&
            wake.generation === delivery.generation &&
            wake.taskIds.includes(task.id) &&
            delivery.taskIds.includes(task.id)
          );
        }
        return (
          isOrchestrationV2WorkActive(task.status) ||
          task.completionDelivery?.state === "pending" ||
          task.completionDelivery?.state === "claimed"
        );
      });
      if (hasHiddenDelegate) return null;
      const activeProvider = records.thread.activeProviderThreadId;
      if (
        records.providerThreads.some(
          (provider) =>
            (activeProvider === null || provider.id === activeProvider) &&
            ((provider.goal != null && provider.goal.status !== "complete") ||
              provider.pendingBackgroundTasks?.some((task) => task.kind === "monitor")),
        )
      )
        return null;
      if (
        hidesBackgroundWork &&
        records.turnItems.some(
          (item) =>
            item.type === "command_execution" &&
            item.monitor === true &&
            (item.runId === null || !rolledBack.has(item.runId)),
        )
      )
        return null;
      const verifiedState =
        decision.settlingLink === null
          ? decision.pullRequestState
          : yield* verifyLinkedSettlement(
              current.projectId,
              decision.settlingLink,
              pullRequests.summary,
            );
      return { sequence, verifiedState };
    },
  );
  // A run seen completing, kept only until the thread's next targeted sweep. A quiet check settles
  // its thread then or never, so a guard lifted later or a restart does not settle it.
  const completedRunIds = new Map<ThreadId, RunId>();

  const sweep = Effect.fn("ThreadSettlementServiceV2.sweep")(function* (
    mergedPullRequest: PullRequestService.PullRequestMergeEvent | null,
    threadId?: ThreadId,
  ) {
    // Consume before any yield; a completion that arrives during this sweep queues a rerun.
    const completedRunId = threadId === undefined ? undefined : completedRunIds.get(threadId);
    if (threadId !== undefined) completedRunIds.delete(threadId);
    const settlesWithoutTimer = (thread: ProjectionStore.ProjectionSettlementCandidate) =>
      isDelegatedAppThread(thread) ||
      (thread.latestRunQuiet === true && thread.latestRunId === completedRunId);
    // A thread that is not a candidate now (still running) must not keep a merged PR's quiet entry.
    if (mergedPullRequest !== null) yield* pauseQuietReads();
    const settings = yield* settingsService.getSettings;
    const automaticSettlementEnabled = autoSettlementConfigured(settings);
    const threads = yield* projections.getSettlementCandidates(threadId).pipe(backgroundRead);
    if (threads.length === 0) return;
    let projectShells =
      threadId === undefined ? yield* projectStore.listShells().pipe(backgroundRead) : [];
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    for (const [key, readAtMs] of quietOpenReadAt) {
      if (nowMs - readAtMs >= QUIET_SYNC_INTERVAL_MS) quietOpenReadAt.delete(key);
    }
    // Merge events resweep all candidates because unlinked threads settle through branch lookup.
    const candidates = threads.filter(
      (thread) =>
        (automaticSettlementEnabled || settlesWithoutTimer(thread)) &&
        isAutoSettlementCandidate(thread, nowMs),
    );
    const settlementActivity = yield* workModeSettlementActivity(
      { getThreadRecords: (...args) => projections.getThreadRecords(...args).pipe(backgroundRead) },
      settings,
      candidates,
      nowMs,
    );

    // Runs per candidate thread, thousands per sweep on busy servers; the sweep owns the span.
    const settleThread = Effect.fnUntraced(
      function* (thread: (typeof candidates)[number], pullRequest: SettlementPullRequest | null) {
        // Delegated threads qualify through their own and their parent's lifecycle in the store,
        // and a quiet run seen completing settles without a timer. A task delegated from a linked
        // environment has no local parent or PR lookup.
        const delegated = settlesWithoutTimer(thread);
        if (delegated && isSnoozed(thread, nowMs)) return null;
        let settledAt: DateTime.Utc | undefined;
        let prDecision: AutoSettlementInput | undefined;
        if (!delegated) {
          // thread.auto-settle does not recheck settings, so read them per decision; reads are cached.
          const serverSettings = yield* settingsService.getSettings;
          const currentSettings = resolveProjectSettings(serverSettings, thread.projectId).settings;
          const decisionNow = yield* DateTime.now;
          const input = {
            thread: settlementActivity(thread, serverSettings),
            pullRequest,
            nowMs: DateTime.toEpochMillis(decisionNow),
            autoSettleAfterDays: currentSettings.sidebarAutoSettleAfterDays,
            autoSettleOnMerge: currentSettings.sidebarAutoSettleOnMerge,
            autoSettleKeepPullRequests: currentSettings.sidebarAutoSettleKeepPullRequests,
          };
          const decision = resolveAutoSettlement(input);
          if (decision === null) return thread;
          if (decision.pullRequestState !== null) prDecision = input;
          settledAt = decision.settledAt;
        }
        // A recovery obligation can arrive after the candidate read, including during a PR lookup.
        const recovery = yield* (
          usageLimitRecovery?.getOpenForThread(thread.id).pipe(backgroundRead) ??
          Effect.succeed(null)
        );
        if (recovery != null) {
          yield* Effect.logDebug(
            "automatic thread settlement held by provider usage-limit recovery",
            {
              threadId: thread.id,
              reason: recovery.reason ?? recovery.state,
            },
          );
          return null;
        }
        const settlement = prDecision ? yield* revalidatePullRequest(prDecision) : undefined;
        if (settlement === null) return null;
        // Terminal activity during a forge read need not advance the thread event sequence.
        if (yield* terminals.hasActiveSubprocess({ threadId: thread.id })) return null;
        if ((yield* guardState(thread.id).pipe(backgroundRead)).pendingGuardHoldCount) return null;
        const uuid = yield* random.uuidV4();
        yield* orchestrator.dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make(`server:auto-settle:${thread.id}:${uuid}`),
          threadId: thread.id,
          snapshotAt: thread.updatedAt,
          ...(settlement === undefined ? {} : { [pullRequestSettlement]: settlement }),
          ...(settledAt === undefined ? {} : { settledAt }),
        });
        return null;
      },
      (effect, thread) =>
        effect.pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("automatic thread settlement skipped", {
                threadId: thread.id,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(null)),
          ),
        ),
    );

    const deferred = new Set<ThreadId>();
    const lookupCandidates = (yield* Effect.forEach(
      candidates,
      (thread) => {
        if (settlesWithoutTimer(thread)) return settleThread(thread, null);
        const projectSettings = resolveProjectSettings(settings, thread.projectId).settings;
        // Skip no-op decisions; actual settlement still reads fresh settings before dispatch.
        const settledAt = resolveAutoSettlementAt({
          thread: settlementActivity(thread, settings),
          pullRequest: null,
          nowMs,
          autoSettleAfterDays: projectSettings.sidebarAutoSettleAfterDays,
          autoSettleOnMerge: projectSettings.sidebarAutoSettleOnMerge,
          autoSettleKeepPullRequests: projectSettings.sidebarAutoSettleKeepPullRequests,
        });
        if (settledAt === null) return Effect.succeed(thread);
        if (
          projectSettings.sidebarAutoSettleKeepPullRequests &&
          thread.branch !== null &&
          visibleThreadPullRequests(thread.pullRequests ?? []).length === 0
        ) {
          // Retention needs the branch lookup to see whether an open PR keeps this thread.
          deferred.add(thread.id);
          return Effect.succeed(thread);
        }
        return settleThread(thread, null);
      },
      { concurrency: 8 },
    ))
      .filter((thread) => thread !== null)
      .filter(needsPullRequestLookup)
      .filter(
        (thread) =>
          thread.branch !== null ||
          thread.linkedPullRequest != null ||
          thread.branchPullRequest != null,
      );
    const [lookup] = lookupCandidates;
    if (threadId !== undefined && lookup !== undefined) {
      // The checkout belongs to the thread, but its pull request can belong to another project.
      const reference = lookup.linkedPullRequest ?? lookup.branchPullRequest;
      const projectIds = [lookup.projectId];
      if (reference != null && reference.projectId !== lookup.projectId) {
        projectIds.push(reference.projectId);
      }
      projectShells = yield* projectStore.listShells({ projectIds }).pipe(backgroundRead);
    }
    const projects = new Map(projectShells.map((project) => [project.id, project]));
    const lookupCwdByThreadId = new Map<string, string>();
    yield* Effect.forEach(
      lookupCandidates,
      (thread) =>
        Effect.gen(function* () {
          const project = projects.get(thread.projectId);
          if (project === undefined || thread.branch === null) return;
          // A worktree folder can outlive its .git, and git there fails with not_a_repository.
          // An unreadable .git keeps the worktree, so git fails there and the thread is skipped.
          lookupCwdByThreadId.set(
            thread.id,
            thread.worktreePath !== null &&
              (yield* fileSystem
                .exists(path.join(thread.worktreePath, ".git"))
                .pipe(Effect.orElseSucceed(() => true)))
              ? thread.worktreePath
              : project.workspaceRoot,
          );
        }),
      { concurrency: 8, discard: true },
    );
    if (mergedPullRequest !== null) {
      // Invalidate checkout caches on merge; cached open branches would delay settlement beyond this sweep.
      const cwds = [...new Set(lookupCwdByThreadId.values())];
      yield* Effect.forEach(cwds, (cwd) => git.invalidateStatus(cwd), {
        concurrency: 8,
        discard: true,
      });
    }
    const lookupKey = (thread: (typeof lookupCandidates)[number]) => {
      const reference = thread.linkedPullRequest ?? thread.branchPullRequest;
      if (reference != null) {
        return JSON.stringify([
          thread.linkedPullRequest != null ? "linked" : "branch-reference",
          reference.projectId,
          reference.repository,
          reference.number,
          lookupCwdByThreadId.get(thread.id),
          thread.branch,
        ]);
      }
      if (thread.branch === null) return JSON.stringify(["none", thread.id]);
      const cwd = lookupCwdByThreadId.get(thread.id);
      return JSON.stringify(
        cwd === undefined ? ["missing-project", thread.id] : ["branch", cwd, thread.branch],
      );
    };
    const groups = Map.groupBy(lookupCandidates, lookupKey);
    // A thread with no link of its own does not settle from a pull request another thread links,
    // archived threads included. This reads every thread's links, and most lookups find no
    // finished pull request to compare, so only the first one that does pays for it.
    const explicitlyLinked = yield* Effect.cached(
      projections
        .getThreadsWithPullRequests(undefined, { includeArchived: true })
        .pipe(
          Effect.map(
            (threads): ReadonlySet<string> =>
              new Set(
                threads.flatMap((thread) =>
                  visibleThreadPullRequests(thread.pullRequests ?? []).map(threadPullRequestKeyOf),
                ),
              ),
          ),
        ),
    );

    // wouldSettle and pullRequestFor run per lookup group; the git and pull request reads they make carry the spans.
    const wouldSettle = Effect.fnUntraced(function* (
      group: ReadonlyArray<(typeof lookupCandidates)[number]>,
      pullRequest: SettlementPullRequest,
    ) {
      const currentSettings = yield* settingsService.getSettings;
      const decisionNow = yield* DateTime.now;
      return group.some((thread) => {
        const { settings } = resolveProjectSettings(currentSettings, thread.projectId);
        return (
          resolveAutoSettlementAt({
            thread: settlementActivity(thread, currentSettings),
            pullRequest,
            nowMs: DateTime.toEpochMillis(decisionNow),
            autoSettleAfterDays: settings.sidebarAutoSettleAfterDays,
            autoSettleOnMerge: settings.sidebarAutoSettleOnMerge,
            autoSettleKeepPullRequests: settings.sidebarAutoSettleKeepPullRequests,
          }) !== null
        );
      });
    });

    const pullRequestFor = Effect.fnUntraced(function* (
      group: ReadonlyArray<(typeof lookupCandidates)[number]>,
    ) {
      const thread = group[0]!;
      const reference = thread.linkedPullRequest ?? thread.branchPullRequest;
      if (
        thread.linkedPullRequest == null &&
        reference != null &&
        (yield* explicitlyLinked).has(threadPullRequestKeyOf(legacyThreadPullRequestKey(reference)))
      ) {
        return undefined;
      }
      if (reference != null) {
        // Only matching PR links settle from this merge event; unrelated links require fresh lookup.
        const matchesMerge =
          mergedPullRequest !== null &&
          reference.projectId === mergedPullRequest.projectId &&
          reference.repository.toLowerCase() === mergedPullRequest.repository.toLowerCase() &&
          reference.number === mergedPullRequest.number;
        if (!matchesMerge && !projects.has(reference.projectId)) {
          return yield* Effect.die(new Error("linked pull request project not found"));
        }
        const readKey = quietReadKey(reference);
        const shellClosed =
          group.filter((member) => shellClosedThreads.delete(member.id)).length > 0;
        if (shellClosed) quietOpenReadAt.delete(readKey);
        else if (!matchesMerge && quietOpenReadAt.has(readKey)) {
          return { state: "open", closedAt: null, mergedAt: null } satisfies SettlementPullRequest;
        }
        const summary = matchesMerge
          ? ({
              state: "merged",
              closedAt: null,
              mergedAt: mergedPullRequest.mergedAt,
            } satisfies SettlementPullRequest)
          : yield* pullRequests.summary(
              {
                projectId: reference.projectId,
                repository: reference.repository,
                number: reference.number,
              },
              { recoverTransientFailure: false, bypassCache: shellClosed },
            );
        if (
          "updatedAt" in summary &&
          summary.state === "open" &&
          nowMs - quietPausedAtMs >= QUIET_SYNC_INTERVAL_MS &&
          nowMs - Date.parse(summary.updatedAt) >= QUIET_AFTER_MS
        ) {
          quietOpenReadAt.set(readKey, nowMs);
        }
        const terminal = {
          key: threadPullRequestKeyOf(legacyThreadPullRequestKey(reference)),
          state: summary.state,
          closedAt: summary.closedAt ?? null,
          mergedAt: summary.mergedAt ?? null,
        } satisfies SettlementPullRequest;
        const cwd = lookupCwdByThreadId.get(thread.id);
        if (summary.state !== "open" && thread.branch !== null && cwd !== undefined) {
          if (!(yield* wouldSettle(group, terminal))) return undefined;
          const current = yield* git.branchPullRequest(
            { cwd, branch: thread.branch },
            { refresh: true },
          );
          const project = projects.get(thread.projectId);
          if (current?.state === "open" && project !== undefined) {
            const repositoryIdentity = yield* repositoryIdentities
              .resolve(project.workspaceRoot, { refresh: true })
              .pipe(Effect.orElseSucceed(() => null));
            if (repositoryIdentity === null) return undefined;
            if (pullRequestMatchesProject(current, { repositoryIdentity })) {
              return current;
            }
          }
        }
        return terminal;
      }
      if (thread.branch === null) return null;
      const cwd = lookupCwdByThreadId.get(thread.id);
      if (cwd === undefined) {
        return yield* Effect.die(new Error("thread project not found"));
      }
      const refresh = group.filter((member) => shellClosedThreads.delete(member.id)).length > 0;
      const key = lookupKey(thread);
      const hasDeferred = group.some((member) => deferred.has(member.id));
      if (scheduledLookups !== null && !refresh && !hasDeferred && !scheduledLookups.has(key)) {
        return undefined;
      }
      // Remembered git state is enough to rule a thread out; only an answer
      // that would settle it is confirmed against fresh git state.
      const remembered = yield* git.branchPullRequest(
        { cwd, branch: thread.branch },
        { refresh, confirmTerminal: false },
      );
      noPullRequestRechecks.record(key, nowMs, remembered !== null);
      const result = yield* branchSettlementResult(remembered, explicitlyLinked);
      if (refresh || result === null || result.state === "open") return result;
      // A deferred thread confirms first: a reused branch can have a new open PR.
      if (!hasDeferred && !(yield* wouldSettle(group, result))) {
        return undefined;
      }
      const fresh = yield* git.branchPullRequest(
        { cwd, branch: thread.branch },
        { freshGitState: true },
      );
      return yield* branchSettlementResult(fresh, explicitlyLinked);
    });

    // A merge, a shell close and a thread's own events read at once; only scheduled sweeps wait.
    const scheduledLookups =
      mergedPullRequest !== null || threadId !== undefined
        ? null
        : noPullRequestRechecks.select(
            nowMs,
            [...groups]
              .filter(
                ([key, group]) =>
                  key.startsWith('["branch",') && !group.some((member) => deferred.has(member.id)),
              )
              .map(([key, group]) => ({
                key,
                activityAtMs: Math.max(...group.map(threadActivityAtMs)),
              })),
          );

    const settleDeferred = (group: ReadonlyArray<(typeof lookupCandidates)[number]>) =>
      Effect.forEach(
        group.filter((thread) => deferred.has(thread.id)),
        (thread) => settleThread(thread, null),
        { discard: true },
      );

    yield* Effect.forEach(
      groups.values(),
      (group) =>
        Effect.gen(function* () {
          // A thread of a project whose folder is not a repository has no branch pull request.
          const pullRequest = yield* pullRequestFor(group).pipe(
            Effect.catchIf(
              (error) => error._tag === "GitCommandError" && error.reason === "not_a_repository",
              () => Effect.void,
            ),
          );
          if (pullRequest === undefined) return yield* settleDeferred(group);
          yield* Effect.forEach(
            group,
            (thread) =>
              settleThread(
                thread,
                deferred.has(thread.id) && pullRequest?.state !== "open" ? null : pullRequest,
              ),
            { discard: true },
          );
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("automatic thread settlement skipped", {
                threadIds: group.map((thread) => thread.id),
                cause: Cause.pretty(cause),
              }).pipe(Effect.andThen(settleDeferred(group))),
          ),
        ),
      { concurrency: 8, discard: true },
    );
    if (threadId === undefined) noPullRequestRechecks.retain(groups);
  });

  const runSweep = (
    mergedPullRequest: PullRequestService.PullRequestMergeEvent | null,
    threadId?: ThreadId,
  ) =>
    sweep(mergedPullRequest, threadId).pipe(
      Effect.provideService(GitVcsDriver.BackgroundGitWork, true),
      Effect.provideService(VcsProcess.Background, true),
      // A handler does not run in a fiber that is itself being stopped, so an interrupt here came
      // from shared work and must not end the stream of merges.
      Effect.catchCause((cause) =>
        Effect.logWarning("automatic thread settlement sweep failed", {
          cause: Cause.pretty(cause),
        }),
      ),
    );
  let fullSweepPending = false;
  // A thread that just stopped must not wait behind a full sweep or another thread's host
  // reads: clients hold it in Working only briefly, so a late settle makes it appear and then vanish.
  const fullSweeps = yield* makeDrainableWorker(() => {
    // Clear at the start so events during this sweep can request one follow-up.
    fullSweepPending = false;
    return runSweep(null).pipe(Effect.andThen(recoverSettlements));
  });
  const enqueueFullSweep = () =>
    Effect.suspend(() => {
      if (fullSweepPending) return Effect.void;
      fullSweepPending = true;
      return fullSweeps.enqueue(undefined);
    });
  const threadSweeps = yield* FiberSet.make<void>();
  const threadSweepSlots = yield* Semaphore.make(8);
  // One sweep per thread at a time; events during a running sweep coalesce into one more pass.
  const threadSweepStates = new Map<ThreadId, "queued" | "running" | "rerun">();
  const sweepThread = (
    threadId: ThreadId,
  ): Effect.Effect<void, Effect.Error<ReturnType<typeof runSweep>>> =>
    Effect.sync(() => threadSweepStates.set(threadId, "running")).pipe(
      Effect.andThen(runSweep(null, threadId)),
      threadSweepSlots.withPermits(1),
      Effect.andThen(
        Effect.suspend(() => {
          if (threadSweepStates.get(threadId) === "rerun") return sweepThread(threadId);
          threadSweepStates.delete(threadId);
          return Effect.void;
        }),
      ),
    );
  const enqueueThread = (threadId: ThreadId) =>
    Effect.suspend(() => {
      const state = threadSweepStates.get(threadId);
      if (state === "running") threadSweepStates.set(threadId, "rerun");
      if (state !== undefined) return Effect.void;
      threadSweepStates.set(threadId, "queued");
      return sweepThread(threadId).pipe(FiberSet.run(threadSweeps), Effect.asVoid);
    });

  // Scripts waiting for the last open thread in their worktree, bound to that worktree.
  const heldSettleScripts = new Map<
    ThreadId,
    { readonly worktreePath: string; readonly settledAt: DateTime.Utc }
  >();

  // Skip settle scripts in shared checkouts where other threads may still work.
  const runSettleScript = Effect.fn("ThreadSettlementServiceV2.runSettleScript")(
    function* ({
      threadId,
      expected,
      queuedAt,
    }: {
      threadId: ThreadId;
      expected?: RetirementReceipts.SettlementIntent;
      queuedAt?: DateTime.Utc | undefined;
    }) {
      const action = settleActions.get(threadId);
      if (queuedAt !== undefined && action?.at === DateTime.toEpochMillis(queuedAt)) {
        if (action.pendingWrites > 0) {
          action.waiting = true;
        } else if (pendingSettleScripts.isQueued(threadId, queuedAt)) {
          return yield* pendingSettleScripts.settle(threadId, queuedAt);
        }
        return;
      }
      // Leaving the script queued instead runs it again after a restart.
      const dequeue =
        queuedAt === undefined ? Effect.void : pendingSettleScripts.settle(threadId, queuedAt);
      const held = heldSettleScripts.get(threadId);
      const heldIn =
        held !== undefined &&
        queuedAt !== undefined &&
        DateTime.Equivalence(held.settledAt, queuedAt)
          ? held.worktreePath
          : undefined;
      // Cleared before the queue check: a newer settlement leaves this one unqueued but still held.
      if (heldIn !== undefined) heldSettleScripts.delete(threadId);
      // Another thread's script in the same worktree already covered this one.
      if (queuedAt !== undefined && !pendingSettleScripts.isQueued(threadId, queuedAt)) return;
      const settled = yield* projections.getThread(threadId);
      if (settled.deletedAt !== null || settled.settledOverride !== "settled") {
        return yield* dequeue;
      }
      if (
        expected &&
        (settled.worktreePath !== expected.worktree ||
          settled.settledAt === null ||
          DateTime.formatIso(settled.settledAt) !== expected.settled_at)
      )
        return yield* dequeue;
      const worktreePath = settled.worktreePath;
      if (worktreePath === null) return yield* dequeue;
      // A held script tears down the worktree that held it, never the one its thread moved to.
      if (heldIn !== undefined && heldIn !== worktreePath) return yield* dequeue;
      // A move drops the queued row in its own write; a waiting run still finds it in memory.
      // Jones: a script started without a queue row (a retirement intent) has none to check.
      if (queuedAt !== undefined && !(yield* pendingSettleScripts.isPersisted(threadId)))
        return yield* dequeue;
      if (!(yield* fileSystem.exists(worktreePath))) {
        yield* dequeue;
        // A settle script that tears something down would otherwise be skipped with no trace.
        const project = Option.getOrUndefined(yield* projectStore.getShell(settled.projectId));
        if (
          project !== undefined &&
          settleProjectScript(resolveProjectScripts(yield* settingsService.getSettings, project))
        ) {
          yield* Effect.logWarning(
            "settle script skipped: the thread's worktree no longer exists",
            { threadId, worktreePath },
          );
        }
        return;
      }
      // Recheck after worktree I/O; only live, settled threads may run scripts.
      const thread = yield* projections.getThread(threadId);
      if (
        thread.deletedAt !== null ||
        thread.settledOverride !== "settled" ||
        thread.worktreePath !== worktreePath ||
        thread.projectId !== settled.projectId ||
        thread.branch !== settled.branch ||
        toMillis(thread.settledAt) !== toMillis(settled.settledAt)
      )
        return yield* dequeue;
      const { settledAt } = thread;
      const settledAtMs = toMillis(settledAt);
      // The parent's worktree belongs to the parent; shared-worktree children
      // skip duplicate cleanup there.
      if (thread.lineage.parentThreadId !== null) {
        const parent = yield* projections.getThread(thread.lineage.parentThreadId).pipe(
          Effect.catchTags({
            ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
          }),
        );
        if (parent?.worktreePath === worktreePath) return yield* dequeue;
      }
      if (settledAt === null || settledAtMs === null) return yield* dequeue;
      // The run that started this settlement's script dequeues it once its command is written.
      if (retirement === null && settleActions.get(threadId)?.at === settledAtMs) return;
      const worktree = yield* projections.getShellSnapshot({ worktreePath });
      // Stays queued: the last thread to leave the worktree retries it.
      if (worktreeUsedByOtherThread(threadId, worktree)) {
        heldSettleScripts.set(threadId, { worktreePath, settledAt: queuedAt ?? settledAt });
        return;
      }
      const retirementIntent =
        retirement === null
          ? null
          : yield* retirement.settlement(threadId, worktreePath, DateTime.formatIso(settledAt));
      if (retirement !== null && retirementIntent === null) return yield* dequeue;
      if (expected && retirementIntent?.event_id !== expected.event_id) return yield* dequeue;
      if (retirementIntent !== null && retirementIntent.script_state !== "pending") {
        return yield* dequeue;
      }
      yield* withOperation(
        {
          id: `settle:${threadId}:${settledAtMs}`,
          kind: "preservation",
          threadId,
          boundaries: ["settle-script"],
          inherit: false,
          check: Effect.gen(function* () {
            const current = yield* projections.getThread(threadId);
            if (
              current.settledOverride !== "settled" ||
              toMillis(current.settledAt) !== settledAtMs ||
              current.projectId !== thread.projectId ||
              current.worktreePath !== worktreePath ||
              current.branch !== thread.branch ||
              toMillis(current.updatedAt) !== toMillis(thread.updatedAt)
            )
              return yield* new LifecycleError({ reason: "stale" });
          }),
        },
        beforeCleanup({
          threadId,
          boundary: "settle-script",
          id: `settle:${threadId}:${settledAtMs}`,
        }),
      );
      if (
        retirement !== null &&
        retirementIntent !== null &&
        !(yield* retirement.startScript(retirementIntent.event_id, expected !== undefined))
      )
        return yield* dequeue;
      if (retirement !== null && retirementIntent !== null)
        yield* retirement
          .outcome(retirementIntent.event_id, {
            state: "held",
            reasonCodes: ["settle_script_pending"],
            receiptId: null,
            fingerprint: null,
            paths: [],
            details: [
              {
                reason: "settle_script_pending",
                target: worktreePath,
                root: worktreePath,
                fact: "The durable settle-script intent has started and its completion is pending.",
                missingFact: "durable_settle_script_completion",
                lineage: [{ threadId }],
                nextAction:
                  "Wait for the actual script completion; ten minutes without completion holds retirement.",
              },
            ],
            outputObligations: [],
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Settle-script observation unavailable", { threadId, cause }),
            ),
          );
      const primary = { at: settledAtMs, pendingWrites: 1, waiting: false };
      // A ready shell can check permission before runForThread returns.
      settleActions.set(threadId, primary);
      const run = yield* projectScripts
        .runForThread({
          threadId,
          projectId: thread.projectId,
          worktreePath,
          trigger: "settle",
          observeCompletion: {},
          // A newer settlement can already be queued while this shell still holds the slot.
          // Jones: a script started from a retirement intent has no queue row to check.
          canWriteCommand: Effect.sync(
            () =>
              settleActions.get(threadId) === primary &&
              primary.pendingWrites > 0 &&
              (queuedAt === undefined || pendingSettleScripts.isQueued(threadId, settledAt)),
          ),
        })
        .pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (settleActions.get(threadId) === primary) settleActions.delete(threadId);
            }),
          ),
          Effect.tapError(() =>
            retirement !== null && retirementIntent !== null
              ? retirement
                  .outcome(
                    retirementIntent.event_id,
                    SettlementRecovery.held(
                      retirementIntent,
                      "settle_script_holder_unverified",
                      "Script launch failed after durable issuance; its effects are unknown.",
                      "Verify actual script completion or exact holder absence; do not replay this intent.",
                    ),
                  )
                  .pipe(Effect.ignore)
              : Effect.void,
          ),
        );
      const complete = (exitCode: number) =>
        retirement !== null && retirementIntent !== null
          ? retirement
              .finishScript(
                retirementIntent.event_id,
                exitCode === 0 ? "completed" : "failed",
                exitCode,
              )
              .pipe(Effect.andThen(recordRetirementProposal(thread, worktreePath)))
          : Effect.void;
      // A link can be barred from running a script that another thread may run.
      if (run.status !== "started") {
        primary.pendingWrites = 0;
        yield* pendingSettleScripts.settle(threadId, settledAt);
        return yield* complete(0);
      }
      // A re-settlement can replace the map entry while the old shell still checks its action.
      const covered = [{ id: threadId, settledAt, action: primary }];
      // The snapshot can include a committed settlement before its event reaches the queue.
      // Claim those exact settlements while holding the slot, even if the shell is still starting.
      for (const other of [...worktree.threads, ...worktree.archivedThreads]) {
        if (other.id === threadId || other.settledAt === null) continue;
        const at = DateTime.toEpochMillis(other.settledAt);
        let action = settleActions.get(other.id);
        if (action?.at !== at) {
          action = { at, pendingWrites: 1, waiting: false };
          settleActions.set(other.id, action);
        } else if (action.pendingWrites > 0) {
          action.pendingWrites++;
        } else if (!pendingSettleScripts.isQueued(other.id, other.settledAt)) {
          // Only retry a completed action's dequeue if its row survived the earlier attempts.
          continue;
        }
        covered.push({ id: other.id, settledAt: other.settledAt, action });
      }
      yield* (run.commandWritten ?? Effect.succeed(true)).pipe(
        Effect.flatMap((written): Effect.Effect<void> => {
          if (!written) {
            // Release all claims before retrying only the siblings that yielded their turn.
            // Retrying every claimed thread would bounce failed writes between siblings.
            const waiting = covered.filter(({ id, action }) => {
              if (settleActions.get(id) !== action || action.pendingWrites === 0) return false;
              action.pendingWrites--;
              if (action.pendingWrites > 0) return false;
              settleActions.delete(id);
              return id !== threadId && action.waiting;
            });
            return Effect.forEach(
              waiting,
              ({ id, settledAt }) =>
                runSettleScript({ threadId: id, queuedAt: settledAt }).pipe(
                  FiberSet.run(settleScriptRuns),
                ),
              { discard: true },
            );
          }
          // A slower shell can fail during the first delete. Consume all claims before any I/O.
          for (const { id, action } of covered) {
            action.pendingWrites = 0;
            if (toMillis(heldSettleScripts.get(id)?.settledAt) === action.at) {
              heldSettleScripts.delete(id);
            }
          }
          return Effect.forEach(
            covered,
            ({ id, settledAt }) => pendingSettleScripts.settle(id, settledAt),
            { discard: true },
          );
        }),
        FiberSet.run(settleScriptRuns),
      );
      if (run.completion) {
        const completion = yield* run.completion.pipe(
          Effect.orElseSucceed(() => ({ exitCode: null })),
          Effect.flatMap((result) => {
            if (result.exitCode !== null) return complete(result.exitCode);
            return retirement !== null && retirementIntent !== null
              ? retirement.outcome(
                  retirementIntent.event_id,
                  SettlementRecovery.held(
                    retirementIntent,
                    "settle_script_holder_unverified",
                    "The script completion observer ended without a command exit result.",
                    "Observe actual command completion or verify the exact native holder and descendants absent; do not replay this intent.",
                  ),
                )
              : Effect.void;
          }),
          Effect.catch((cause) =>
            Effect.logWarning("Durable settle-script completion held", { threadId, cause }),
          ),
          pendingSettleScripts.track(threadId),
          Effect.forkIn(retirementScope, { startImmediately: true }),
        );
        // Expiring the slot leaves the completion observer and its storage hold alive.
        const finished = yield* Fiber.await(completion).pipe(Effect.timeoutOption("5 minutes"));
        if (Option.isNone(finished)) {
          yield* Effect.logWarning("settle script still running; starting the next one", {
            threadId,
            worktreePath,
            terminalId: run.terminalId,
          });
        }
      }
    },
    (effect) => settleScriptSlot.withPermits(1)(effect),
  );

  /** Starts one settle script. A failure is logged and leaves nothing queued to run again. */
  const startSettleScript = ({
    threadId,
    expected,
    queuedAt,
  }: {
    threadId: ThreadId;
    expected?: RetirementReceipts.SettlementIntent;
    queuedAt?: DateTime.Utc;
  }) =>
    runSettleScript({
      threadId,
      ...(expected === undefined ? {} : { expected }),
      queuedAt,
    }).pipe(
      pendingSettleScripts.track(threadId),
      // A failure would fail again on every start; only a shutdown leaves the script queued.
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("running a settle script failed", {
            threadId,
            cause: Cause.pretty(cause),
          }).pipe(
            Effect.andThen(
              queuedAt === undefined
                ? Effect.void
                : pendingSettleScripts.settle(threadId, queuedAt),
            ),
          ),
      ),
      FiberSet.run(settleScriptRuns),
    );

  const cleanUpSettledThread = Effect.fn("ThreadSettlementServiceV2.cleanUpSettledThread")(
    function* (input: { threadId: ThreadId; expected?: RetirementReceipts.SettlementIntent }) {
      const { threadId } = input;
      const settled = yield* projections.getThread(threadId);
      if (settled.deletedAt !== null || settled.settledOverride !== "settled") return;
      const queuedAt =
        settled.worktreePath !== null &&
        settled.settledAt !== null &&
        // Even a claimed sibling needs a waiter in case the covering shell fails to write.
        (yield* pendingSettleScripts.enqueue(threadId, settled.settledAt))
          ? settled.settledAt
          : undefined;
      yield* terminals.closeOnSettle({ threadId });
      const afterClose = yield* projections.getThread(threadId);
      if (
        afterClose.deletedAt !== null ||
        afterClose.settledOverride !== "settled" ||
        toMillis(afterClose.settledAt) !== toMillis(settled.settledAt) ||
        toMillis(afterClose.updatedAt) !== toMillis(settled.updatedAt)
      )
        return;
      const conversations = yield* Effect.serviceOption(ConversationPolicy.ConversationPolicy);
      if (Option.isSome(conversations)) yield* conversations.value.dispose(threadId, false);
      if (afterClose.worktreePath === null) return;
      yield* startSettleScript({ ...input, ...(queuedAt === undefined ? {} : { queuedAt }) });
    },
    (effect, { threadId }) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("cleaning up a settled thread failed", {
              threadId,
              cause: Cause.pretty(cause),
            }),
        ),
      ),
  );

  const recoverSettlements =
    retirement === null
      ? Effect.void
      : yield* SettlementRecovery.make(
          retirement,
          (intent) =>
            cleanUpSettledThread({
              threadId: ThreadId.make(intent.thread_id),
              expected: intent,
            }).pipe(
              Effect.mapError((cause) =>
                isRetirementError(cause)
                  ? cause
                  : new RetirementReceipts.RetirementError({
                      reason: "settlement_resume_unavailable",
                      target: intent.worktree,
                      cause,
                    }),
              ),
            ),
          (thread, worktree) =>
            recordRetirementProposal(thread, worktree).pipe(
              Effect.mapError((cause) =>
                isRetirementError(cause)
                  ? cause
                  : new RetirementReceipts.RetirementError({
                      reason: "settlement_proposal_unavailable",
                      target: worktree,
                      cause,
                    }),
              ),
            ),
        ).pipe(
          Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
          Effect.map((recover) => recover()),
        );

  // A thread that settles, archives, is deleted or moves may be the last one a held script waited
  // for. The event names only that thread's new state, so every held script re-checks its own worktree.
  const retryHeldSettleScripts = Effect.suspend(() =>
    Effect.forEach(
      [...heldSettleScripts],
      ([threadId, { settledAt }]) => startSettleScript({ threadId, queuedAt: settledAt }),
      { discard: true },
    ),
  );

  const isForegroundItem = makeForegroundWorkTracker();
  const processEvent = (event: OrchestrationV2DomainEvent) => {
    const foreground = isForegroundItem(event);
    switch (event.type) {
      case "thread.settled":
        return cleanUpSettledThread({ threadId: event.threadId }).pipe(
          Effect.andThen(retryHeldSettleScripts),
          Effect.andThen(enqueueFullSweep()),
        );
      case "thread.archived":
      case "thread.deleted":
        return retryHeldSettleScripts.pipe(Effect.andThen(enqueueFullSweep()));
      case "thread.metadata-updated":
        return retryHeldSettleScripts;
      case "thread.pull-request-link-updated":
      case "thread.pull-request-synced":
      case "thread.issue-synced":
      case "provider-session.detached":
      case "run.background-work-cancelled":
        return enqueueThread(event.threadId);
      // Sweep only when the work can have ended: progress updates cannot settle anything.
      case "subagent.updated":
        return isOrchestrationV2WorkActive(event.payload.status)
          ? Effect.void
          : enqueueThread(event.threadId);
      case "provider-thread.updated":
        return backgroundWorkHoldsCompletion(event.payload.pendingBackgroundTasks ?? [])
          ? Effect.void
          : enqueueThread(event.threadId);
      case "turn-item.updated": {
        const item = event.payload;
        if (
          item.type === "command_execution" &&
          !isOrchestrationV2WorkActive(item.status) &&
          sourceControlDefinitions.definitions.some(
            (definition) => definition.changeRequestCloseCommand?.test(item.input) === true,
          )
        ) {
          shellClosedThreads.add(event.threadId);
        }
        return !foreground && turnItemUpdateCanEndBackgroundWork(item)
          ? enqueueThread(event.threadId)
          : Effect.void;
      }
      case "provider-session.updated":
        return event.payload.status !== "starting" && event.payload.status !== "running"
          ? enqueueThread(event.threadId)
          : Effect.void;
      case "run.updated":
        if (event.payload.status === "completed") {
          completedRunIds.set(event.threadId, event.payload.id);
        }
        return ["completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(
          event.payload.status,
        )
          ? enqueueThread(event.threadId)
          : Effect.void;
      default:
        return Effect.void;
    }
  };

  const start: ThreadSettlementServiceV2["Service"]["start"] = Effect.fn(
    "ThreadSettlementServiceV2.start",
  )(function* () {
    const dependencyChanges = yield* Effect.serviceOption(DependencyChanges.DependencyChanges);
    if (Option.isSome(dependencyChanges)) {
      const liveDependencyChanges = Stream.unwrap(
        Effect.map(dependencyChanges.value.subscribe, Stream.fromSubscription),
      );
      const initialDependencyScope = yield* Scope.fork(yield* Effect.scope);
      let dependencyStream = yield* dependencyChanges.value.subscribe.pipe(
        Effect.provideService(Scope.Scope, initialDependencyScope),
        Effect.map((subscription) =>
          Stream.fromSubscription(subscription).pipe(
            Stream.ensuring(Scope.close(initialDependencyScope, Exit.void)),
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Settlement dependency stream unavailable, retrying", {
            cause,
          }).pipe(
            Effect.andThen(Scope.close(initialDependencyScope, Exit.void)),
            Effect.as(liveDependencyChanges),
          ),
        ),
      );
      yield* keepRunning(
        "thread-settlement.dependencies",
        Stream.runForEach(
          Stream.suspend(() => {
            const current = dependencyStream;
            dependencyStream = liveDependencyChanges;
            return current;
          }),
          (change) =>
            Effect.forEach(change.threadIds, enqueueThread, { discard: true }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Thread settlement dependency change failed", { cause }),
              ),
            ),
        ),
      );
    }
    const liveSettingsChanges = Stream.unwrap(settingsService.subscribeChanges);
    const initialSettingsScope = yield* Scope.fork(yield* Effect.scope);
    let settingsChanges = yield* settingsService.subscribeChanges.pipe(
      Effect.provideService(Scope.Scope, initialSettingsScope),
      Effect.map((stream) =>
        stream.pipe(Stream.ensuring(Scope.close(initialSettingsScope, Exit.void))),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Settlement settings stream unavailable, retrying on activation", {
          cause,
        }).pipe(
          Effect.andThen(Scope.close(initialSettingsScope, Exit.void)),
          Effect.as(liveSettingsChanges),
        ),
      ),
    );
    const mergedPullRequests = yield* pullRequests.subscribeMerges;
    // Capture the replay baseline before admitting sweep side effects or delayed subscription.
    const liveEvents = Stream.unwrap(orchestrator.acquireDomainEvents);
    let events = yield* orchestrator.acquireDomainEvents.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Settlement event baseline unavailable, retrying on activation", {
          cause,
        }).pipe(Effect.as(liveEvents)),
      ),
    );
    const initialSettings = yield* settingsService.getSettings.pipe(Effect.orDie);
    let lastSettlementSettings = autoSettlementSettingsKey(initialSettings);
    // Settlements whose script had not started before the last stop.
    yield* forkParked(
      Effect.forEach(pendingSettleScripts.unstarted, (script) =>
        startSettleScript({ threadId: script.threadId, queuedAt: script.settledAt }),
      ),
    );
    yield* keepRunning(
      "thread-settlement.sweeps",
      Effect.gen(function* () {
        yield* enqueueFullSweep();
        yield* fullSweeps.drain;
      }).pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.asVoid),
      forkParked,
    );
    yield* keepRunning(
      "thread-settlement.settings",
      Stream.runForEach(
        Stream.suspend(() => {
          const current = settingsChanges;
          settingsChanges = liveSettingsChanges;
          return current;
        }),
        (settings) => {
          const key = autoSettlementSettingsKey(settings);
          if (key === lastSettlementSettings) {
            return Effect.void;
          }
          lastSettlementSettings = key;
          return enqueueFullSweep();
        },
      ),
      forkParked,
    );
    yield* keepRunning(
      "thread-settlement.merges",
      Stream.runForEach(mergedPullRequests, (event) => runSweep(event)),
      forkParked,
    );
    yield* keepRunning(
      "thread-settlement.refreshes",
      Stream.runForEach(pullRequests.subscribeRefreshes, pauseQuietReads),
      forkParked,
    );
    yield* keepRunning(
      "thread-settlement.events",
      Stream.runForEach(
        Stream.suspend(() => events),
        (event) => {
          // Keep the startup baseline until delivery begins. Replaying it on a later restart
          // could run cleanup again for settlements we already handled.
          events = liveEvents;
          return processEvent(event).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Thread settlement event failed", { eventId: event.id, cause }),
            ),
          );
        },
      ),
      forkParked,
    );
  });

  return {
    start,
    drain: fullSweeps.drain.pipe(
      Effect.andThen(FiberSet.awaitEmpty(threadSweeps)),
      Effect.andThen(FiberSet.awaitEmpty(settleScriptRuns)),
    ),
  } satisfies ThreadSettlementServiceV2["Service"];
});
