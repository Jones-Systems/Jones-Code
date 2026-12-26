import type { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import type { DelegatedTaskLiveness } from "@t3tools/contracts/jones/delegatedTaskLiveness";
import {
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  latestProviderTurnForAttempt,
} from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpDelegatedTaskStatus,
  OrchestratorMcpRemoteWaitReason,
  OrchestratorMcpThreadRun,
} from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";

export interface DelegatedTaskLivenessEvidence {
  readonly liveness: DelegatedTaskLiveness;
  readonly lastEvidenceAt: IsoDateTime | null;
}

export function isTerminalDelegatedStatus(
  status: OrchestratorMcpDelegatedTaskStatus,
): status is Extract<
  OrchestratorMcpDelegatedTaskStatus,
  "completed" | "failed" | "cancelled" | "interrupted"
> {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

/**
 * Picks the freshest valid UTC timestamp from evidence candidates, ignoring missing
 * or partial fixture fields, and formats it as an ISO timestamp string.
 */
export function latestIsoTimestamp(
  candidates: ReadonlyArray<DateTime.Utc | null | undefined>,
): IsoDateTime | null {
  let latest: DateTime.Utc | undefined;
  let latestMs = -Infinity;
  for (const candidate of candidates) {
    if (!DateTime.isDateTime(candidate)) continue;
    const ms = DateTime.toEpochMillis(candidate);
    if (ms > latestMs) {
      latestMs = ms;
      latest = candidate;
    }
  }
  return latest === undefined ? null : (DateTime.formatIso(latest) as IsoDateTime);
}

export interface LocalTaskLivenessInput {
  readonly task: Pick<
    OrchestrationV2Subagent,
    "result" | "status" | "startedAt" | "completedAt" | "updatedAt"
  >;
  readonly childLoaded: boolean;
  readonly childRun: OrchestrationV2Run | undefined;
  readonly effectiveRun: OrchestrationV2Run | undefined;
  readonly activeRun?: OrchestrationV2Run | undefined;
  readonly status: OrchestratorMcpDelegatedTaskStatus;
  readonly workState: OrchestratorMcpDelegateTaskResult["workState"];
  readonly hasPendingQuestion: boolean;
  readonly pendingApproval: OrchestratorMcpDelegateTaskResult["pendingApproval"];
  readonly childThreadUpdatedAt?: DateTime.Utc | null | undefined;
  readonly providerThreads?: ReadonlyArray<Pick<OrchestrationV2ProviderThread, "id" | "updatedAt">>;
  readonly providerTurns?: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "ordinal" | "startedAt" | "completedAt">
  >;
  readonly runtimeRequests?: ReadonlyArray<
    Pick<OrchestrationV2RuntimeRequest, "status" | "createdAt">
  >;
}

const isStartingRunStatus = (status: OrchestrationV2Run["status"] | undefined): boolean =>
  status === "queued" || status === "preparing" || status === "starting";

/**
 * Derives authoritative liveness and freshest evidence timestamp for a local delegated task.
 * Missing run evidence (or an unreadable child thread) reports `unknown` instead of defaulting
 * to `active`/`running`.
 */
export function deriveLocalTaskLiveness(
  input: LocalTaskLivenessInput,
): DelegatedTaskLivenessEvidence {
  const observedRun = input.activeRun ?? input.effectiveRun ?? input.childRun;
  if (input.workState === "result_available" && isTerminalDelegatedStatus(input.status)) {
    return {
      liveness: "terminal",
      lastEvidenceAt: latestIsoTimestamp([
        input.task.completedAt,
        input.effectiveRun?.completedAt,
        input.childRun?.completedAt,
        input.effectiveRun?.workStartedAt,
        input.effectiveRun?.startedAt,
        input.effectiveRun?.requestedAt,
        input.task.updatedAt,
        input.task.startedAt,
      ]),
    };
  }

  if (!input.childLoaded || observedRun === undefined) {
    return {
      liveness: "unknown",
      lastEvidenceAt: null,
    };
  }

  const evidenceTimestamps: Array<DateTime.Utc | null | undefined> = [
    observedRun.completedAt,
    observedRun.workStartedAt,
    observedRun.startedAt,
    observedRun.requestedAt,
    input.effectiveRun?.completedAt,
    input.effectiveRun?.workStartedAt,
    input.effectiveRun?.startedAt,
    input.effectiveRun?.requestedAt,
    input.childThreadUpdatedAt,
    input.task.updatedAt,
    input.task.startedAt,
  ];
  if (input.providerTurns !== undefined && observedRun.activeAttemptId !== null) {
    const turn = latestProviderTurnForAttempt(input.providerTurns, observedRun.activeAttemptId);
    if (turn !== undefined) {
      evidenceTimestamps.push(turn.completedAt, turn.startedAt);
    }
  }
  if (input.providerThreads !== undefined && observedRun.providerThreadId !== null) {
    const providerThread = input.providerThreads.find(
      (candidate) => candidate.id === observedRun.providerThreadId,
    );
    if (providerThread !== undefined) {
      evidenceTimestamps.push(providerThread.updatedAt);
    }
  }
  if (input.runtimeRequests !== undefined) {
    for (const request of input.runtimeRequests) {
      if (request.status === "pending") {
        evidenceTimestamps.push(request.createdAt);
      }
    }
  }

  const lastEvidenceAt = latestIsoTimestamp(evidenceTimestamps);
  if (input.hasPendingQuestion || input.pendingApproval !== null) {
    return { liveness: "needs_input", lastEvidenceAt };
  }
  if (
    input.status === "queued" ||
    input.status === "starting" ||
    isStartingRunStatus(observedRun.status)
  ) {
    return { liveness: "starting", lastEvidenceAt };
  }
  return { liveness: "active", lastEvidenceAt };
}

export interface RemoteTaskLivenessInput {
  readonly task: Pick<
    OrchestrationV2Subagent,
    "result" | "status" | "remoteChild" | "startedAt" | "completedAt" | "updatedAt"
  >;
  readonly status: OrchestratorMcpDelegatedTaskStatus;
  readonly remoteRunStatus: OrchestratorMcpThreadRun["status"] | null;
  readonly awaitingAdmission: boolean;
  readonly hasPendingQuestion: boolean;
  readonly waitReason: OrchestratorMcpRemoteWaitReason | undefined;
  readonly observedAt?: DateTime.Utc | null | undefined;
}

/**
 * Derives authoritative liveness and freshest evidence timestamp for a remote delegated task.
 * When live peer verification is unavailable (`remoteRunStatus === null`) and the task is not
 * explicitly held on admission, liveness is `unknown` rather than defaulting to `active`.
 */
export function deriveRemoteTaskLiveness(
  input: RemoteTaskLivenessInput,
): DelegatedTaskLivenessEvidence {
  if (isTerminalDelegatedStatus(input.status)) {
    return {
      liveness: "terminal",
      lastEvidenceAt: latestIsoTimestamp([
        input.task.completedAt,
        input.task.updatedAt,
        input.task.startedAt,
      ]),
    };
  }

  const localEvidenceAt = latestIsoTimestamp([input.task.updatedAt, input.task.startedAt]);
  if (input.awaitingAdmission) {
    return {
      liveness: input.waitReason?.kind === "admission" ? "starting" : "unknown",
      lastEvidenceAt: localEvidenceAt,
    };
  }

  if (input.remoteRunStatus === null) {
    return {
      liveness: "unknown",
      lastEvidenceAt: input.task.remoteChild !== undefined ? localEvidenceAt : null,
    };
  }

  const lastEvidenceAt = latestIsoTimestamp([
    input.observedAt,
    input.task.updatedAt,
    input.task.startedAt,
  ]);
  if (
    input.hasPendingQuestion ||
    input.waitReason?.kind === "user_question" ||
    input.waitReason?.kind === "permission_approval"
  ) {
    return { liveness: "needs_input", lastEvidenceAt };
  }
  if (
    input.remoteRunStatus === "queued" ||
    input.remoteRunStatus === "preparing" ||
    input.remoteRunStatus === "starting"
  ) {
    return { liveness: "starting", lastEvidenceAt };
  }
  return { liveness: "active", lastEvidenceAt };
}
