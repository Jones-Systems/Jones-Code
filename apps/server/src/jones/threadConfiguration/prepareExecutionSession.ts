import * as Clock from "effect/Clock";
import {
  awaitRetirementForAdmission,
  isWriterRetirementPending,
  makeRetirementAdmission,
  RETIREMENT_ADMISSION_BUDGET_MS,
  WriterRetirementPendingError,
} from "../providerRetirement/admissionWait.ts";
import { EventId, ProviderSessionId, RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import {
  OrchestrationV2ProviderRef,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Switch from "../../orchestration-v2/ProviderSwitchService.ts";
import * as Sessions from "../../orchestration-v2/ProviderSessionManager.ts";
import * as Sink from "../../orchestration-v2/EventSink.ts";
import {
  runtimeBinding,
  type ProviderAdapterError,
  type RuntimeRetirementReceipt,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { executionProjection } from "./executionSelection.ts";

export class ExecutionSessionRevalidationError extends Schema.TaggedError<ExecutionSessionRevalidationError>()(
  "ExecutionSessionRevalidationError",
  { runId: RunId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "The run attempt or provider selection changed during retirement.";
  }
}

export class WriterRetirementProofMissingError extends Schema.TaggedError<WriterRetirementProofMissingError>()(
  "WriterRetirementProofMissingError",
  { runId: RunId },
) {
  override get message(): string {
    return "Restart has no completed original writer retirement.";
  }
}

/** Mirrors the orchestrator's probe: a failed probe cannot confirm that the work ended. */
const sessionHasBackgroundWork = Effect.fn("jones.prepareExecutionSession.backgroundWork")(
  function* (
    sessions: Sessions.ProviderSessionManagerV2["Service"],
    detaching: OrchestrationV2ThreadProjection["providerSessions"][number],
    providerThreads: OrchestrationV2ThreadProjection["providerThreads"],
  ) {
    const session = yield* sessions
      .get(detaching.id)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(session)) return false;
    const runtime = session.value;
    const probes =
      !detaching.capabilities.sessions.supportsMultipleProviderThreadsPerSession &&
      runtime.hasPendingBackgroundWork !== undefined
        ? [runtime.hasPendingBackgroundWork]
        : providerThreads.flatMap((providerThread) =>
            providerThread.providerSessionId === detaching.id &&
            runtime.hasPendingBackgroundWorkForThread !== undefined
              ? [runtime.hasPendingBackgroundWorkForThread(providerThread)]
              : [],
          );
    for (const probe of probes) {
      if (yield* probe.pipe(Effect.catchCause(() => Effect.succeed(true)))) return true;
    }
    return false;
  },
);

export class ExecutionSessionRevalidationUnavailableError extends Schema.TaggedError<ExecutionSessionRevalidationUnavailableError>()(
  "ExecutionSessionRevalidationUnavailableError",
  { runId: RunId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "Provider start could not read the current run state after retirement. No provider work was started.";
  }
}
export class WorkspaceRecoveryProviderBusyError extends Schema.TaggedError<WorkspaceRecoveryProviderBusyError>()(
  "WorkspaceRecoveryProviderBusyError",
  { runId: RunId },
) {
  override get message(): string {
    return "The previous provider still has background work. Wait for it to finish or stop it, then send the message again.";
  }
}

const sameNativeRef = Schema.toEquivalence(OrchestrationV2ProviderRef);
const isExecutionSessionRevalidationUnavailable = Schema.is(
  ExecutionSessionRevalidationUnavailableError,
);

// Lets a proof that already arrived finish its cleanup before the wait counts as pending.
const ARRIVED_PROOF_GRACE = "1 second";

const awaitWriterRetirement = Effect.fn("jones.prepareExecutionSession.awaitWriterRetirement")(
  function* <E>(
    sessions: Sessions.ProviderSessionManagerV2["Service"],
    runId: RunId,
    writer: OrchestrationV2ProviderThread,
    awaitRetirement: (
      key: string,
      operation: Effect.Effect<void, WriterRetirementPendingError | ProviderAdapterError>,
    ) => Effect.Effect<void, E>,
  ) {
    const generation = writer.runtimeIdentity?.runtimeGeneration;
    const expected = generation === undefined ? undefined : runtimeBinding(writer, generation);
    if (
      writer.nativeThreadRef?.driver !== writer.driver ||
      sessions.captureThreadRetirement === undefined
    )
      return yield* new ExecutionSessionRevalidationError({
        runId,
        cause: "The original writer has no exact captured retirement binding.",
      });
    const proof = expected === undefined ? null : yield* sessions.captureThreadRetirement(expected);
    if (proof === null) {
      // A writer whose runtime already ended retained no receipt: its session was released, or an
      // earlier server process bound it. Only the manager's proof that this process holds no
      // such writer admits the replacement; an unknown writer stays refused.
      const absent =
        writer.appThreadId !== null &&
        writer.providerSessionId !== null &&
        (yield* (
          sessions.proveThreadWriterAbsent?.({
            threadId: writer.appThreadId,
            providerSessionId: writer.providerSessionId,
            runtimeGeneration: generation,
          }) ?? Effect.succeed(false)
        ));
      if (!absent)
        return yield* new ExecutionSessionRevalidationError({
          runId,
          cause:
            expected === undefined
              ? "The original writer has no exact captured retirement binding."
              : "Detachment did not retain the original writer retirement.",
        });
      yield* Effect.logInfo("jones.prepareExecutionSession.original-writer-absent", {
        runId,
        providerThreadId: writer.id,
        providerSessionId: writer.providerSessionId,
        recordedGeneration: generation !== undefined,
      });
      return;
    }
    if (
      expected === undefined ||
      !Schema.toEquivalence(ProviderRuntimeBinding)(proof.binding, expected)
    )
      return yield* new ExecutionSessionRevalidationError({
        runId,
        cause: "Detachment did not retain the original writer retirement.",
      });
    let receipt: RuntimeRetirementReceipt | undefined;
    // Interrupting this observer leaves the retained proof in place for the next start.
    const awaitCompletion = proof.awaitRetired.pipe(
      Effect.map((arrived) => {
        receipt = arrived;
      }),
    );
    yield* awaitRetirement(
      `writer:${writer.id}`,
      awaitCompletion.pipe(
        Effect.timeoutOrElse({
          duration: ARRIVED_PROOF_GRACE,
          orElse: () =>
            new WriterRetirementPendingError({
              providerSessionId: expected.providerSessionId,
              awaitCompletion,
            }),
        }),
      ),
    );
    if (
      receipt === undefined ||
      !Schema.toEquivalence(ProviderRuntimeBinding)(receipt.binding, expected)
    )
      return yield* new ExecutionSessionRevalidationError({
        runId,
        cause: "Retirement receipt belongs to another provider writer.",
      });
  },
);

/**
 * Runs only at normal start; retirement and its durable binding removal precede replacement.
 * With `leaveToWait`, a wait that is still pending fails with WriterRetirementPendingError. The
 * caller then waits without its workspace lease and prepares again with the same `retirement`.
 */
export const prepareExecutionSession = Effect.fn("jones.prepareExecutionSession")(function* (
  run: OrchestrationV2Run,
  provider: OrchestrationV2ProviderThread,
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "providerThreads" | "providerSessions"
  >,
  revalidateReplacement: Effect.Effect<
    void,
    ExecutionSessionRevalidationError | ExecutionSessionRevalidationUnavailableError
  > = Effect.void,
  previousWorktreePath?: string,
  retirement = makeRetirementAdmission(),
  leaveToWait = false,
) {
  const transitions = yield* Switch.ProviderSwitchServiceV2;
  const sessions = yield* Sessions.ProviderSessionManagerV2;
  const sink = yield* Sink.EventSinkV2;
  // The starting run holds the requested selection. Plan from the conversation it will replace.
  const priorProjection = {
    ...projection,
    runs: projection.runs.filter((candidate) => candidate.id !== run.id),
  };
  const plan = yield* transitions.plan({
    projection: priorProjection,
    targetModelSelection: run.modelSelection,
  });
  if (run.activeAttemptId === null)
    return yield* new ExecutionSessionRevalidationError({
      runId: run.id,
      cause: "Run has no active attempt.",
    });
  const deadline = (retirement.deadline ??=
    (yield* Clock.currentTimeMillis) + RETIREMENT_ADMISSION_BUDGET_MS);
  const awaitRetirement = Effect.fnUntraced(function* <E>(
    key: string,
    operation: Effect.Effect<void, E>,
  ) {
    const result = yield* Effect.result(operation);
    if (
      leaveToWait &&
      result._tag === "Failure" &&
      isWriterRetirementPending(result.failure) &&
      !retirement.passed.has(key)
    ) {
      retirement.passed.add(key);
      return yield* result.failure;
    }
    yield* awaitRetirementForAdmission(Effect.fromResult(result), deadline, revalidateReplacement);
  });
  const events: Array<OrchestrationV2DomainEvent> = [];
  const previousWorkspaceSession =
    previousWorktreePath === undefined
      ? undefined
      : projection.providerSessions.find(
          (session) =>
            session.id === provider.providerSessionId && session.cwd === previousWorktreePath,
        );
  const releases = new Set(plan.releaseProviderSessionIds);
  if (
    previousWorkspaceSession !== undefined &&
    Option.isSome(yield* sessions.get(previousWorkspaceSession.id))
  ) {
    releases.add(previousWorkspaceSession.id);
  }
  for (const providerSessionId of releases) {
    const retired = projection.providerSessions.find((session) => session.id === providerSessionId);
    if (retired === undefined)
      return yield* new ExecutionSessionRevalidationError({
        runId: run.id,
        cause: "Released session has no captured identity.",
      });
    // Detaching ends background work in the provider process. A handoff runs in its own session,
    // so a busy one stays up; the queue holds a busy restart before it reaches admission.
    const detachKey = `detach:${providerSessionId}`;
    const detached = retirement.passed.has(detachKey);
    if (
      !detached &&
      (providerSessionId === previousWorkspaceSession?.id ||
        plan.transition.type !== "restart_and_resume") &&
      (yield* sessionHasBackgroundWork(sessions, retired, projection.providerThreads))
    ) {
      if (providerSessionId === previousWorkspaceSession?.id)
        return yield* new WorkspaceRecoveryProviderBusyError({ runId: run.id });
      continue;
    }
    if (!detached) {
      yield* awaitRetirement(
        detachKey,
        sessions.detach({
          providerSessionId,
          threadId: run.threadId,
          detail:
            providerSessionId === previousWorkspaceSession?.id
              ? "Checkout recovered at a different workspace."
              : "Selection changed at normal run admission.",
          requireWriterRetirement: true,
        }),
      );
      retirement.passed.add(detachKey);
    }
    const writers = projection.providerThreads.filter(
      (candidate) =>
        candidate.providerSessionId === providerSessionId && candidate.appThreadId === run.threadId,
    );
    if (writers.length === 0 || sessions.captureThreadRetirement === undefined)
      return yield* new ExecutionSessionRevalidationError({
        runId: run.id,
        cause: "The original provider writer retirement proof is unavailable.",
      });
    for (const writer of writers)
      yield* awaitWriterRetirement(sessions, run.id, writer, awaitRetirement);
    const occurredAt = yield* DateTime.now;
    events.push({
      id: EventId.make(
        `event:self-configure-detach:${run.id}:${run.activeAttemptId}:${providerSessionId}`,
      ),
      type: "provider-session.detached",
      threadId: run.threadId,
      runId: run.id,
      driver: retired.driver,
      providerInstanceId: retired.providerInstanceId,
      occurredAt,
      payload: {
        providerSessionId,
        detachedAt: occurredAt,
        reason:
          providerSessionId === previousWorkspaceSession?.id
            ? "Checkout recovered at a different workspace."
            : "Selection changed at normal run admission.",
      },
    });
  }
  yield* awaitRetirement(
    "thread",
    sessions.awaitThreadRetirement?.({
      threadId: run.threadId,
      instanceId: run.modelSelection.instanceId,
    }) ?? Effect.void,
  );
  // Immediate admission marks the first run's reservation active before the provider opens it.
  const activeReservation =
    provider.status === "active" &&
    provider.id === run.providerThreadId &&
    provider.appThreadId === run.threadId &&
    provider.firstRunOrdinal === run.ordinal &&
    provider.nativeConversationHeadRef === null &&
    run.startedAt === null;
  // A reservation can name a pooled session that still fences a previous conversation.
  const unboundDestination =
    (provider.status === "not_loaded" || activeReservation) &&
    provider.nativeThreadRef === null &&
    provider.runtimeIdentity?.runtimeGeneration === undefined;
  const retiredSession =
    provider.providerSessionId !== null &&
    (yield* (
      sessions.hasRetiredWriter?.({
        providerSessionId: provider.providerSessionId,
        threadId: run.threadId,
      }) ?? Effect.succeed(false)
    ));
  const retiredWriter = retiredSession && !unboundDestination;
  // Another conversation's unconfirmed start closes a shared process to every new conversation.
  // A process of its own replays nothing: this thread's own unconfirmed start stays held by thread.
  const refusedByPool =
    unboundDestination &&
    provider.providerSessionId !== null &&
    (yield* (
      sessions.refusesNewConversations?.(provider.providerSessionId) ?? Effect.succeed(false)
    ));
  const generation = provider.runtimeIdentity?.runtimeGeneration;
  const hasNativeIdentity =
    provider.appThreadId === run.threadId &&
    provider.providerSessionId != null &&
    provider.nativeThreadRef?.nativeId != null &&
    provider.nativeThreadRef.driver === provider.driver;
  const stoppedBinding = !hasNativeIdentity
    ? undefined
    : generation === undefined
      ? ((yield* sink.readStoppedRuntime?.(provider) ?? Effect.succeed(null)) ?? undefined)
      : runtimeBinding(provider, generation);
  const identityBinding =
    stoppedBinding === undefined
      ? undefined
      : runtimeBinding(provider, stoppedBinding.runtimeGeneration);
  const stoppedRuntime =
    stoppedBinding !== undefined &&
    identityBinding !== undefined &&
    Schema.toEquivalence(ProviderRuntimeBinding)(stoppedBinding, identityBinding) &&
    (yield* sink.hasStoppedRuntime?.(stoppedBinding) ?? Effect.succeed(false));
  if (retiredWriter) yield* awaitWriterRetirement(sessions, run.id, provider, awaitRetirement);
  if (
    plan.transition.type === "restart_and_resume" &&
    events.length === 0 &&
    !stoppedRuntime &&
    !retiredWriter
  ) {
    // Immediate account transfer may already have detached the source in its own
    // effect. Its exact retired binding still owns the proof for this conversation.
    const priorThreadId = executionProjection(priorProjection).thread.activeProviderThreadId;
    const priorWriter = projection.providerThreads.find(
      (candidate) =>
        candidate.id === priorThreadId &&
        candidate.appThreadId === run.threadId &&
        candidate.ownerNodeId === null &&
        candidate.driver === provider.driver &&
        candidate.providerInstanceId !== provider.providerInstanceId &&
        candidate.nativeThreadRef !== null &&
        // A provider selected in between can fail before it starts. The destination then opens
        // a new conversation from the transcript, which shares no native reference to match.
        (unboundDestination ||
          (provider.nativeThreadRef !== null &&
            sameNativeRef(candidate.nativeThreadRef, provider.nativeThreadRef))),
    );
    if (priorWriter === undefined)
      return yield* new WriterRetirementProofMissingError({ runId: run.id });
    const alreadyDetached =
      unboundDestination &&
      priorWriter.providerSessionId !== null &&
      (yield* (
        sessions.proveThreadWriterAbsent?.({
          threadId: run.threadId,
          providerSessionId: priorWriter.providerSessionId,
          runtimeGeneration: priorWriter.runtimeIdentity?.runtimeGeneration,
          startsNewConversation: true,
        }) ?? Effect.succeed(false)
      ));
    if (!alreadyDetached)
      yield* awaitWriterRetirement(sessions, run.id, priorWriter, awaitRetirement);
  }
  const revalidation = yield* Effect.result(revalidateReplacement);
  if (revalidation._tag === "Failure") {
    // Only a completed detach may be recorded here. The manager's retired-writer fence
    // also covers pending retirement, so it cannot substitute for that completion.
    if (isExecutionSessionRevalidationUnavailable(revalidation.failure) && events.length > 0) {
      const result = yield* sink.writeIfRunCurrent({
        threadId: run.threadId,
        runId: run.id,
        activeAttemptId: run.activeAttemptId,
        expectedStatus: "starting",
        events,
      });
      if (!result.committed)
        return yield* new ExecutionSessionRevalidationError({
          runId: run.id,
          cause: "Run changed before completed retirement could be recorded.",
        });
    }
    return yield* revalidation.failure;
  }
  // A new session key prevents a pooled sibling's resident runtime from being reused.
  const replacement =
    retiredSession ||
    refusedByPool ||
    stoppedRuntime ||
    previousWorkspaceSession !== undefined ||
    plan.transition.type === "restart_and_resume" ||
    (run.restartContinuationOfRunId !== undefined &&
      (plan.transition.type === "switch_model_in_session" ||
        plan.transition.type === "create_with_handoff"))
      ? {
          ...provider,
          providerSessionId: ProviderSessionId.make(
            `self-configure:${run.id}:${run.activeAttemptId}`,
          ),
        }
      : provider;
  if (provider.providerSessionId !== replacement.providerSessionId) {
    events.push({
      id: EventId.make(`event:self-configure-session:${run.id}:${run.activeAttemptId}`),
      type: "provider-thread.updated",
      threadId: run.threadId,
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: yield* DateTime.now,
      payload: replacement,
    });
  }
  if (events.length === 0) return provider;
  const replacingFreshReservation =
    activeReservation && unboundDestination && (retiredSession || refusedByPool);
  const result = yield* sink.writeIfRunCurrent({
    threadId: run.threadId,
    runId: run.id,
    activeAttemptId: run.activeAttemptId,
    expectedStatus: "starting",
    ...(replacingFreshReservation ? { expectedProviderThreadId: provider.id } : {}),
    ...((stoppedRuntime && generation === undefined) ||
    (provider.providerSessionId !== replacement.providerSessionId && provider.id !== undefined)
      ? {
          runtimeIdentityBoundary: {
            expectedGeneration: generation ?? null,
            ...(replacingFreshReservation
              ? {}
              : {
                  expectedActiveProviderThreadId:
                    projection.thread.activeProviderThreadId ?? provider.id,
                }),
            expectedProviderThreadIdentity: {
              id: provider.id,
              appThreadId: provider.appThreadId,
              driver: provider.driver,
              providerInstanceId: provider.providerInstanceId,
              providerSessionId: provider.providerSessionId,
              nativeThreadRef: provider.nativeThreadRef,
            },
          },
        }
      : {}),
    events,
  });
  if (!result.committed)
    return yield* new ExecutionSessionRevalidationError({
      runId: run.id,
      cause: "Run changed before replacement.",
    });
  return replacement;
});
