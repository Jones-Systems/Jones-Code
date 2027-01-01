import {
  backgroundWorkHoldsCompletion,
  shellAttentionInput,
  shellRuntime,
  type ThreadRunSummary,
  type ThreadRuntimeSummary,
} from "@t3tools/shared/jones/threadAttention";
export type { ThreadRunSummary, ThreadRuntimeSummary } from "@t3tools/shared/jones/threadAttention";
// Jones: run and attention summaries live in @t3tools/shared; upstream callers import them here.
export { shellRuntime } from "@t3tools/shared/jones/threadAttention";
import { isThreadPullRequestDismissed, threadPullRequestsOf } from "../threadPullRequests.ts";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2ProviderGoal,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadLinkedPullRequest } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { formatSubagentDisplayTitle } from "./subagentDisplay.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";

export interface EnvironmentProject extends OrchestrationProjectShell {
  readonly environmentId: EnvironmentId;
  readonly isScratch?: true;
}

/**
 * The projection stays nested so the server projection and all structurally
 * shared collections retain their identities.
 */
export interface EnvironmentThread {
  readonly environmentId: EnvironmentId;
  readonly projection: OrchestrationV2ThreadProjection;
}

type ProjectionTurnItem = OrchestrationV2ThreadProjection["turnItems"][number];
type StreamedProjectionTurnItem = Extract<
  ProjectionTurnItem,
  { readonly type: "assistant_message" | "reasoning" }
>;

/** A turn item without the fields that move while it streams. */
export type ThreadStructureTurnItem =
  | Exclude<ProjectionTurnItem, StreamedProjectionTurnItem>
  | Omit<Extract<ProjectionTurnItem, { readonly type: "assistant_message" }>, "text" | "updatedAt">
  | Omit<Extract<ProjectionTurnItem, { readonly type: "reasoning" }>, "text" | "updatedAt">;

export type ThreadStructureVisibleTurnItem = Omit<
  OrchestrationV2ThreadProjection["visibleTurnItems"][number],
  "item"
> & {
  readonly item: ThreadStructureTurnItem;
};

/**
 * A thread projection without the fields that move while a reply streams or when the thread
 * is opened, so a reader of the quiet thread cannot depend on them and go stale. A full
 * projection is assignable to it.
 */
export type ThreadStructureThread = Omit<
  OrchestrationV2ThreadProjection["thread"],
  "updatedAt" | "lastVisitedAt" | "opens"
>;

export type ThreadStructure = Omit<
  OrchestrationV2ThreadProjection,
  "thread" | "turnItems" | "visibleTurnItems" | "updatedAt"
> & {
  readonly thread: ThreadStructureThread;
  readonly turnItems: ReadonlyArray<ThreadStructureTurnItem>;
  readonly visibleTurnItems: ReadonlyArray<ThreadStructureVisibleTurnItem>;
};

export interface EnvironmentThreadStructure {
  readonly environmentId: EnvironmentId;
  readonly projection: ThreadStructure;
}

/**
 * The structure without its rows and execution nodes, the only parts a tool call's start and
 * finish replace. Screen-level readers take this so a tool status change renders the timeline alone.
 * A streaming message keeps the text it had when the outline last changed; read the live thread for it.
 */
export type ThreadOutline = Omit<ThreadStructure, "nodes" | "turnItems" | "visibleTurnItems">;

export interface EnvironmentThreadOutline {
  readonly environmentId: EnvironmentId;
  readonly projection: ThreadOutline;
}

/** The runtime summary a thread's structure determines; see ThreadStructure. */
export type ThreadStructureRuntime = Omit<ThreadRuntimeSummary, "updatedAt">;

export function threadRuntimeIsActive(runtime: ThreadStructureRuntime | null | undefined): boolean {
  return runtime !== null && runtime !== undefined && threadRunStatusIsActive(runtime.status);
}

/** Whether the thread is at work, so its row shows its environment's connection. */
export function threadFollowsConnection(
  thread: Pick<EnvironmentThreadShell, "runtime"> & {
    readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  },
): boolean {
  return (
    threadRuntimeIsActive(thread.runtime) ||
    (thread.runtime?.status === "idle" &&
      backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []))
  );
}

export function resolveThreadConnectionStatus(
  thread: Pick<EnvironmentThreadShell, "connectionPhase" | "runtime"> & {
    readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  },
): "connecting" | "reconnecting" | "offline" | null {
  if (!threadFollowsConnection(thread)) return null;
  switch (thread.connectionPhase) {
    case "connecting":
      return "connecting";
    case "reconnecting":
      return "reconnecting";
    case "available":
    case "offline":
    case "error":
    case "unsupported":
      return "offline";
    default:
      return null;
  }
}

export function threadRuntimeCanArchive(runtime: ThreadRuntimeSummary | null | undefined): boolean {
  if (runtime?.status === "queued") return runtime.activeRunId === null;
  return (
    runtime?.status !== "preparing" &&
    runtime?.status !== "starting" &&
    runtime?.status !== "running"
  );
}

function threadRunStatusIsActive(status: ThreadRuntimeSummary["status"]): boolean {
  return (
    status === "preparing" ||
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  );
}

export interface EnvironmentThreadShell {
  readonly runtimeIdentity?: OrchestrationV2ThreadShell["runtimeIdentity"];
  readonly environmentId: EnvironmentId;
  /** Set only while `threadFollowsConnection`, so a phase change leaves idle rows as they are. */
  readonly connectionPhase?: EnvironmentConnectionPhase | undefined;
  /** A task it delegated to a linked environment is at work while it has no state of its own. */
  readonly remoteWorking?: boolean | undefined;
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelSelection: OrchestrationV2ThreadShell["modelSelection"];
  readonly runtimeMode: OrchestrationV2ThreadShell["runtimeMode"];
  readonly interactionMode: OrchestrationV2ThreadShell["interactionMode"];
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly lineage: OrchestrationV2ThreadShell["lineage"];
  readonly forkedFrom: OrchestrationV2ThreadShell["forkedFrom"];
  readonly linkOrigin: OrchestrationV2ThreadShell["linkOrigin"] | null;
  /** The thread in a linked environment that delegated this one, if one did. */
  readonly delegatedFrom: OrchestrationV2ThreadShell["delegatedFrom"] | null;
  /** A move to a linked environment: waiting, under way, done, or failed. */
  readonly handoff: NonNullable<OrchestrationV2ThreadShell["handoff"]> | null;
  /** The thread in a linked environment that this one continues, if it was moved here. */
  readonly movedFrom?: OrchestrationV2ThreadShell["movedFrom"];
  /** The workflow run this thread is an agent step of, if it is one. */
  readonly workflowRun: OrchestrationV2ThreadShell["workflowRun"] | null;
  readonly activeProviderThreadId: OrchestrationV2ThreadShell["activeProviderThreadId"];
  readonly latestRun: ThreadRunSummary | null;
  readonly runtime: ThreadRuntimeSummary | null;
  readonly blockedOnThreadWait?: boolean;
  readonly latestUserMessageAt: string | null;
  readonly latestUserAuthoredMessageAt?: string | null;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly pendingUserInputAt?: string | null;
  readonly pendingSubagentRequest?: PendingSubagentRequest | null;
  /** Guest messages waiting for the owner to send or dismiss. */
  readonly pendingGuestMessageCount?: number;
  readonly hasActionableProposedPlan: boolean;
  readonly pendingBackgroundTasks: ReadonlyArray<
    NonNullable<OrchestrationV2ThreadShell["pendingBackgroundTasks"]>[number]
  >;
  readonly runningSubagentCount?: number;
  readonly providerInstanceHistory: ReadonlyArray<ProviderInstanceId>;
  readonly goal: OrchestrationV2ProviderGoal | null;
  readonly itemCount: number;
  readonly visibleItemCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
  readonly settledOverride: "settled" | "active" | null;
  readonly settledAt: string | null;
  readonly unsettledAt: string | null;
  readonly snoozedUntil: string | null;
  readonly snoozedAt: string | null;
  readonly lastSnoozeWakeAt?: string | null;
  readonly limitRecovery?:
    | import("@t3tools/contracts/orchestrationV2").OrchestrationV2LimitRecovery
    | null;
  readonly pinnedAt: string | null;
  readonly autoSettleDisabledAt?: string | null;
  readonly pinOrderKey: string | null;
  readonly activeOrderKey: string | null;
  readonly activeOrderAt?: string | null;
  readonly group?: OrchestrationV2ThreadShell["group"];
  readonly pullRequests: ReadonlyArray<
    import("@t3tools/contracts/threadPullRequest").ThreadPullRequestLink
  >;
  readonly linkedPullRequest?: ThreadLinkedPullRequest | null;
  readonly branchPullRequest?: ThreadLinkedPullRequest | null;
  /** Absent from rows built before issue linking; the server sends an empty list. */
  readonly issues?: ReadonlyArray<import("@t3tools/contracts/issue").ThreadIssueLink>;
  /**
   * Server-tracked visited watermark. `undefined` means the environment's
   * server predates visited tracking and clients should fall back to any
   * local visited state they keep.
   */
  readonly lastVisitedAt?: string | null;
  /** Server-tracked open history for search ranking. */
  readonly opens?: import("@t3tools/contracts/orchestrationV2").OrchestrationV2ThreadOpens | null;
  readonly titleRegeneration?: { readonly requestId: string; readonly startedAt: string } | null;
  readonly deletedAt: string | null;
  readonly source: OrchestrationV2ThreadShell;
}

function iso(value: DateTime.Utc): string {
  return DateTime.formatIso(value);
}

function nullableIso(value: DateTime.Utc | null): string | null {
  return value === null ? null : iso(value);
}

/** Whether a delegated child's thread is at work now, read the way its own row reads. */
export function delegatedChildIsWorking(thread: OrchestrationV2ThreadShell): boolean {
  return threadRuntimeIsActive(shellRuntime(thread)) && thread.blockedOnThreadWait !== true;
}

export function scopeProject(
  environmentId: EnvironmentId,
  project: OrchestrationProjectShell,
): EnvironmentProject {
  return { ...project, environmentId };
}

export type PendingSubagentRequest = "approval" | "user_input";

export function presentThreadShell(
  environmentId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
  pendingSubagentRequest: PendingSubagentRequest | null = null,
): EnvironmentThreadShell {
  const updatedAt = iso(thread.updatedAt);
  const attention = shellAttentionInput(thread, pendingSubagentRequest);
  // The newest of an open question and every marked wait, so a snooze outlasts unrelated runs
  // and any fresh ask wakes it. ISO stamps from the projection, so the newest sorts last.
  const pendingUserInputAt = (thread.pendingBackgroundTasks ?? []).reduce<string | null>(
    (newest, task) =>
      task.needsUserAction === true &&
      task.needsUserActionAt !== undefined &&
      (newest === null || task.needsUserActionAt > newest)
        ? task.needsUserActionAt
        : newest,
    thread.pendingRuntimeRequest?.kind === "user_input"
      ? iso(thread.pendingRuntimeRequest.createdAt)
      : null,
  );
  const pullRequests = threadPullRequestsOf(thread);
  const branchPullRequest = thread.branchPullRequest ?? null;
  return {
    ...(thread.runtimeIdentity === undefined ? {} : { runtimeIdentity: thread.runtimeIdentity }),
    environmentId,
    id: thread.id,
    projectId: thread.projectId,
    title:
      thread.lineage.relationshipToParent === "subagent"
        ? formatSubagentDisplayTitle(thread.title)
        : thread.title,
    providerInstanceId: thread.providerInstanceId,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    pullRequests,
    linkedPullRequest: thread.linkedPullRequest ?? null,
    branchPullRequest:
      branchPullRequest && !isThreadPullRequestDismissed(pullRequests, branchPullRequest.url)
        ? branchPullRequest
        : null,
    issues: thread.issues ?? [],
    lineage: thread.lineage,
    forkedFrom: thread.forkedFrom,
    linkOrigin: thread.linkOrigin ?? null,
    delegatedFrom: thread.delegatedFrom ?? null,
    handoff: thread.handoff ?? null,
    movedFrom: thread.movedFrom,
    workflowRun: thread.workflowRun ?? null,
    activeProviderThreadId: thread.activeProviderThreadId,
    latestRun: attention.latestRun,
    runtime: attention.runtime,
    blockedOnThreadWait: thread.blockedOnThreadWait ?? false,
    latestUserMessageAt: nullableIso(thread.latestUserMessageAt),
    ...(thread.latestUserAuthoredMessageAt === undefined
      ? {}
      : { latestUserAuthoredMessageAt: nullableIso(thread.latestUserAuthoredMessageAt) }),
    hasPendingApprovals: attention.hasPendingApprovals,
    // Includes a wait on work only the user can finish; see `shellAttentionInput`.
    hasPendingUserInput: attention.hasPendingUserInput,
    pendingUserInputAt,
    pendingSubagentRequest,
    pendingGuestMessageCount: thread.pendingGuestMessageCount ?? 0,
    hasActionableProposedPlan: thread.hasActionableProposedPlan,
    pendingBackgroundTasks: thread.pendingBackgroundTasks ?? [],
    runningSubagentCount:
      thread.runningSubagentCount ??
      (thread.pendingBackgroundTasks ?? []).filter((task) => task.kind === "subagent").length,
    providerInstanceHistory: thread.providerInstanceHistory ?? [],
    goal: thread.goal ?? null,
    itemCount: thread.itemCount,
    visibleItemCount: thread.visibleItemCount,
    createdAt: iso(thread.createdAt),
    updatedAt,
    archivedAt: nullableIso(thread.archivedAt),
    settledOverride: thread.settledOverride,
    settledAt: nullableIso(thread.settledAt),
    unsettledAt: nullableIso(thread.unsettledAt ?? null),
    snoozedUntil: nullableIso(thread.snoozedUntil ?? null),
    snoozedAt: nullableIso(thread.snoozedAt ?? null),
    ...(thread.lastSnoozeWakeAt == null
      ? {}
      : { lastSnoozeWakeAt: nullableIso(thread.lastSnoozeWakeAt) }),
    limitRecovery: thread.limitRecovery ?? null,
    pinnedAt: nullableIso(thread.pinnedAt ?? null),
    autoSettleDisabledAt: nullableIso(thread.autoSettleDisabledAt ?? null),
    pinOrderKey: thread.pinOrderKey ?? null,
    activeOrderKey: thread.activeOrderKey ?? null,
    ...(thread.activeOrderAt === undefined
      ? {}
      : { activeOrderAt: nullableIso(thread.activeOrderAt) }),
    ...(thread.group ? { group: thread.group } : {}),
    ...(thread.lastVisitedAt === undefined
      ? {}
      : { lastVisitedAt: nullableIso(thread.lastVisitedAt) }),
    opens: thread.opens ?? null,
    titleRegeneration:
      thread.titleRegeneration == null
        ? null
        : {
            requestId: thread.titleRegeneration.requestId,
            startedAt: iso(thread.titleRegeneration.startedAt),
          },
    deletedAt: nullableIso(thread.deletedAt),
    source: thread,
  };
}

export function scopeThreadShell(
  environmentId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
): EnvironmentThreadShell {
  return presentThreadShell(environmentId, thread);
}

const THREAD_PROVIDER_STACK_LIMIT = 3;

export function resolveThreadProviderStack(
  thread: Pick<EnvironmentThreadShell, "providerInstanceHistory" | "modelSelection" | "runtime">,
): ReadonlyArray<ProviderInstanceId> {
  const current = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const previous = thread.providerInstanceHistory.filter((instanceId) => instanceId !== current);
  return [...previous.slice(-(THREAD_PROVIDER_STACK_LIMIT - 1)), current];
}

/**
 * Both shell and detail timers count from the activity-owning run's work
 * start, never last activity. A wake keeps the start of the work it continues.
 */
export function resolveThreadWorkingStartedAt(input: {
  readonly latestRun: Pick<
    ThreadRunSummary,
    "runId" | "startedAt" | "requestedAt" | "completedAt"
  > | null;
  readonly runtime: Pick<ThreadRuntimeSummary, "activeRunId" | "activityStartedAt"> | null;
}): string | null {
  const valid = (value: string | null | undefined) =>
    value != null && Number.isFinite(Date.parse(value)) ? value : null;
  if (input.runtime?.activityStartedAt !== undefined) return valid(input.runtime.activityStartedAt);
  const run = input.latestRun;
  if (run?.completedAt === null && run.runId === input.runtime?.activeRunId) {
    return valid(run.startedAt) ?? valid(run.requestedAt);
  }
  return null;
}

/**
 * The part of `elapsedMs` that `formatWorkingDurationLabel` shows: whole seconds for the first
 * minute, whole minutes after. A ticking label redraws only when this changes.
 */
export function workingDurationShownMs(elapsedMs: number): number {
  const seconds = Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 1000)) : 0;
  return (seconds < 60 ? seconds : seconds - (seconds % 60)) * 1000;
}

export function formatWorkingDurationLabel(elapsedMs: number, resolve: M = mSource): string {
  const seconds = Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 1000)) : 0;
  if (seconds < 60) return resolve(msg`${{ count: seconds }}s`);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return resolve(msg`${{ count: minutes }}m`);
  return resolve(msg`${{ hours: Math.floor(minutes / 60) }}h ${{ minutes: minutes % 60 }}m`);
}
