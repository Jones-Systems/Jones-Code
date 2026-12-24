import type { IsoDateTime, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HostStartAdmissionStatus } from "@t3tools/contracts/jones/hostStartAdmission";
import {
  type OrchestratorMcpPoolCreateInput,
  type OrchestratorMcpPoolDrainInput,
  type OrchestratorMcpPoolSetTargetInput,
  type OrchestratorMcpPoolStatusInput,
  type OrchestratorMcpPoolStatusResult,
  type SlotPoolEventRecord,
  SlotPoolId,
  defaultSlotPoolCeiling,
  defaultSlotPoolCircuitBreakerThreshold,
  defaultSlotPoolMaxUnknown,
  slotPoolClientRequestId,
} from "@t3tools/contracts/jones/slotPool";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpTerminalDelegatedTaskStatus,
} from "@t3tools/contracts/orchestratorMcp";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Scope from "effect/Scope";
import { type McpInvocationScope, requireThreadScope } from "../../mcp/McpInvocationContext.ts";
import * as HostStartAdmissionBroker from "../hostAdmission/HostStartAdmissionBroker.ts";
import { isTerminalDelegatedStatus } from "../taskRoster/liveness.ts";
import {
  buildPoolStatusResult,
  canRefillSlot,
  computeSlotPoolCounts,
  isPoolFullyDrained,
  renderSlotPrompt,
  renderSlotTitle,
} from "./census.ts";
import {
  type SlotLaunchOutcome,
  SlotPoolLauncher,
  SlotPoolNotifier,
  type SlotPoolWakeEvent,
} from "./SlotPoolPorts.ts";
import {
  type SlotPoolRecord,
  type SlotPoolSlotRecord,
  type SlotPoolSnapshot,
  SlotPoolStore,
} from "./SlotPoolStore.ts";

const MIN_ADMISSION_RETRY_MS = 10;

const formatNowIso = DateTime.now.pipe(Effect.map((now) => DateTime.formatIso(now) as IsoDateTime));

const toIsoOrNull = (value: DateTime.Utc | null | undefined): IsoDateTime | null =>
  value == null ? null : (DateTime.formatIso(value) as IsoDateTime);

const failure = (code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure =>
  new OrchestratorMcpFailure({ code, message });

const mapStoreError = (error: { readonly message: string }): OrchestratorMcpFailure =>
  failure("orchestration_error", error.message);

const randomPoolId: Effect.Effect<SlotPoolId> = Effect.gen(function* () {
  const high = yield* Random.nextIntBetween(0, 0x1_0000_0000);
  const low = yield* Random.nextIntBetween(0, 0x1_0000_0000);
  const hex = `${high.toString(16).padStart(8, "0")}${low.toString(16).padStart(8, "0")}`.slice(
    0,
    12,
  );
  return `pool-${hex}` as SlotPoolId;
});

const extractSubagentFailureMessage = (task: OrchestrationV2Subagent): string | null => {
  if (task.status !== "failed") return null;
  const trimmed = task.result?.trim();
  return trimmed && trimmed.length > 0 ? trimmed.slice(0, 500) : "Delegated leaf failed.";
};

export interface SlotTerminalInput {
  readonly poolId: SlotPoolId;
  readonly slotIndex: number;
  readonly generation: number;
  readonly status: OrchestratorMcpTerminalDelegatedTaskStatus;
  readonly error?: string | null | undefined;
  readonly lastEvidenceAt?: IsoDateTime | null | undefined;
}

export interface SlotLiveInput {
  readonly poolId: SlotPoolId;
  readonly slotIndex: number;
  readonly generation: number;
  readonly childRunId?: RunId | null | undefined;
  readonly lastEvidenceAt?: IsoDateTime | null | undefined;
}

export interface SlotNeedsInputUpdate {
  readonly poolId: SlotPoolId;
  readonly slotIndex: number;
  readonly generation: number;
  readonly dedupeKey: string;
  readonly detail: string;
  readonly lastEvidenceAt?: IsoDateTime | null | undefined;
}

export interface SlotUnknownUpdate {
  readonly poolId: SlotPoolId;
  readonly slotIndex: number;
  readonly generation: number;
  readonly error: string;
  readonly lastEvidenceAt?: IsoDateTime | null | undefined;
}

export class SlotPoolService extends Context.Service<
  SlotPoolService,
  {
    readonly createPool: (
      callerScope: McpInvocationScope,
      input: OrchestratorMcpPoolCreateInput,
    ) => Effect.Effect<OrchestratorMcpPoolStatusResult, OrchestratorMcpFailure>;
    readonly getPoolStatus: (
      callerScope: McpInvocationScope,
      input: OrchestratorMcpPoolStatusInput,
    ) => Effect.Effect<OrchestratorMcpPoolStatusResult, OrchestratorMcpFailure>;
    readonly setTarget: (
      callerScope: McpInvocationScope,
      input: OrchestratorMcpPoolSetTargetInput,
    ) => Effect.Effect<OrchestratorMcpPoolStatusResult, OrchestratorMcpFailure>;
    readonly drainPool: (
      callerScope: McpInvocationScope,
      input: OrchestratorMcpPoolDrainInput,
    ) => Effect.Effect<OrchestratorMcpPoolStatusResult, OrchestratorMcpFailure>;
    readonly reconcilePool: (poolId: SlotPoolId) => Effect.Effect<void>;
    readonly onSlotTaskTerminal: (input: SlotTerminalInput) => Effect.Effect<boolean>;
    readonly onSlotTaskLive: (input: SlotLiveInput) => Effect.Effect<boolean>;
    readonly onSlotNeedsInput: (input: SlotNeedsInputUpdate) => Effect.Effect<boolean>;
    readonly onSlotInputResolved: (input: {
      readonly poolId: SlotPoolId;
      readonly slotIndex: number;
      readonly generation: number;
      readonly lastEvidenceAt?: IsoDateTime | null | undefined;
    }) => Effect.Effect<boolean>;
    readonly onSlotUnknown: (input: SlotUnknownUpdate) => Effect.Effect<boolean>;
    readonly onParentThreadStopped: (parentThreadId: ThreadId) => Effect.Effect<void>;
    readonly recoverPools: () => Effect.Effect<void>;
    readonly handleDomainEvent: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/jones/slotPool/SlotPoolService") {}

const make = Effect.gen(function* () {
  const store = yield* SlotPoolStore;
  const launcher = yield* SlotPoolLauncher;
  const notifier = yield* SlotPoolNotifier;
  const hostAdmission = yield* HostStartAdmissionBroker.HostStartAdmissionBroker;
  const serviceScope = yield* Scope.Scope;
  const poolLocks = yield* KeyedLock.make<SlotPoolId>();

  const holdStatusByPool = new Map<SlotPoolId, HostStartAdmissionStatus>();
  const retryFiberByPool = new Map<SlotPoolId, Fiber.Fiber<void, never>>();

  const cancelRetryTimer = Effect.fnUntraced(function* (poolId: SlotPoolId) {
    const existing = retryFiberByPool.get(poolId);
    if (existing !== undefined) {
      retryFiberByPool.delete(poolId);
      yield* Fiber.interrupt(existing);
    }
  });

  const emitWake = Effect.fnUntraced(function* (event: SlotPoolWakeEvent) {
    yield* notifier.wakeParent(event).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Slot pool parent wake failed", {
          poolId: event.poolId,
          kind: event.kind,
          cause,
        }),
      ),
    );
  });

  const scheduleAdmissionRetry = Effect.fnUntraced(function* (
    poolId: SlotPoolId,
    wakeAtMs: number,
  ) {
    yield* cancelRetryTimer(poolId);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const delayMs = Math.max(MIN_ADMISSION_RETRY_MS, wakeAtMs - nowMs);
    const fiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          retryFiberByPool.delete(poolId);
        }),
      ),
      Effect.andThen(reconcilePool(poolId)),
      Effect.catchCause((cause) =>
        Effect.logWarning("Slot pool admission retry failed", { poolId, cause }),
      ),
      Effect.forkIn(serviceScope),
    );
    retryFiberByPool.set(poolId, fiber);
  });

  const maybeTripUnknownBreakerUnlocked = Effect.fnUntraced(function* (
    poolId: SlotPoolId,
    now: IsoDateTime,
  ) {
    const snapshot = yield* store.getPool(poolId);
    if (snapshot === null || snapshot.pool.state !== "active") return false;
    const counts = computeSlotPoolCounts(snapshot.pool, snapshot.slots);
    if (counts.unknown < snapshot.pool.maxUnknown) return false;
    const reason = `Unknown slot count (${counts.unknown}) reached maxUnknown (${snapshot.pool.maxUnknown}).`;
    const nextTripCount = snapshot.pool.breakerTripCount + 1;
    yield* cancelRetryTimer(poolId);
    holdStatusByPool.delete(poolId);
    yield* store.updatePool({
      poolId,
      state: "paused_breaker",
      breakerReason: reason,
      breakerTripCount: nextTripCount,
      events: [
        {
          slotIndex: 0,
          generation: 1,
          kind: "breaker_tripped",
          taskId: null,
          childThreadId: null,
          error: reason,
          occurredAt: now,
        },
      ],
      now,
    });
    yield* emitWake({
      kind: "breaker_tripped",
      poolId,
      parentThreadId: snapshot.pool.parentThreadId,
      tripCount: nextTripCount,
      reason,
      countsSummary: `live=${counts.live}, launching=${counts.launching}, needsInput=${counts.needsInput}, unknown=${counts.unknown}, failed=${counts.failed}, completed=${counts.completed}`,
    });
    return true;
  });

  const applyTerminalOutcomeUnlocked = Effect.fnUntraced(function* (input: {
    readonly snapshot: SlotPoolSnapshot;
    readonly slot: SlotPoolSlotRecord;
    readonly status: OrchestratorMcpTerminalDelegatedTaskStatus;
    readonly error: string | null;
    readonly lastEvidenceAt: IsoDateTime | null;
    readonly now: IsoDateTime;
  }) {
    const { pool } = input.snapshot;
    const { slot } = input;
    const isCompleted = input.status === "completed";
    const isFailed = input.status === "failed";
    const nextCompletedCount = pool.completedCount + (isCompleted ? 1 : 0);
    const nextFailedCount = pool.failedCount + (isFailed ? 1 : 0);
    const nextConsecutiveFailures = isCompleted
      ? 0
      : isFailed
        ? pool.consecutiveFailures + 1
        : pool.consecutiveFailures;

    const shouldTripFailureBreaker =
      isFailed &&
      pool.state === "active" &&
      nextConsecutiveFailures >= pool.circuitBreakerThreshold;
    const breakerReason = shouldTripFailureBreaker
      ? `Consecutive leaf failures (${nextConsecutiveFailures}) reached circuitBreakerThreshold (${pool.circuitBreakerThreshold}).${input.error ? ` Last error: ${input.error}` : ""}`
      : undefined;
    const nextTripCount = shouldTripFailureBreaker
      ? pool.breakerTripCount + 1
      : pool.breakerTripCount;

    // Preview remaining slots after this slot returns to EMPTY to detect full drain.
    const nextSlots = input.snapshot.slots.map((candidate) =>
      candidate.slotIndex === slot.slotIndex
        ? { ...candidate, state: "EMPTY" as const }
        : candidate,
    );
    const nextCounts = computeSlotPoolCounts(
      { completedCount: nextCompletedCount, failedCount: nextFailedCount },
      nextSlots,
    );
    const becameDrained = pool.state === "draining" && isPoolFullyDrained(nextCounts);

    const nextPoolState = shouldTripFailureBreaker
      ? ("paused_breaker" as const)
      : becameDrained
        ? ("drained" as const)
        : pool.state;

    const events: Array<SlotPoolEventRecord> = [
      {
        slotIndex: slot.slotIndex,
        generation: Math.max(1, slot.generation),
        kind: input.status,
        taskId: slot.taskId,
        childThreadId: slot.childThreadId,
        error: input.error,
        occurredAt: input.now,
      },
    ];
    if (shouldTripFailureBreaker && breakerReason !== undefined) {
      events.push({
        slotIndex: slot.slotIndex,
        generation: Math.max(1, slot.generation),
        kind: "breaker_tripped",
        taskId: slot.taskId,
        childThreadId: slot.childThreadId,
        error: breakerReason,
        occurredAt: input.now,
      });
    }

    const applied = yield* store.applySlotTransition({
      poolId: pool.poolId,
      slotIndex: slot.slotIndex,
      expectedGeneration: slot.generation,
      nextSlotState: "EMPTY",
      taskId: null,
      childThreadId: null,
      childRunId: null,
      lastError: input.error,
      lastEvidenceAt: input.lastEvidenceAt ?? input.now,
      poolPatch: {
        state: nextPoolState,
        completedCount: nextCompletedCount,
        failedCount: nextFailedCount,
        consecutiveFailures: nextConsecutiveFailures,
        ...(breakerReason === undefined ? {} : { breakerReason }),
        breakerTripCount: nextTripCount,
      },
      events,
      now: input.now,
    });
    if (!applied) return { applied: false as const, shouldRefill: false as const };

    if (shouldTripFailureBreaker && breakerReason !== undefined) {
      yield* cancelRetryTimer(pool.poolId);
      holdStatusByPool.delete(pool.poolId);
      yield* emitWake({
        kind: "breaker_tripped",
        poolId: pool.poolId,
        parentThreadId: pool.parentThreadId,
        tripCount: nextTripCount,
        reason: breakerReason,
        countsSummary: `live=${nextCounts.live}, launching=${nextCounts.launching}, needsInput=${nextCounts.needsInput}, unknown=${nextCounts.unknown}, failed=${nextCounts.failed}, completed=${nextCounts.completed}`,
      });
      return { applied: true as const, shouldRefill: false as const };
    }

    if (isFailed) {
      yield* emitWake({
        kind: "slot_failed",
        poolId: pool.poolId,
        parentThreadId: pool.parentThreadId,
        slotIndex: slot.slotIndex,
        generation: slot.generation,
        taskId: slot.taskId,
        childThreadId: slot.childThreadId,
        error: input.error ?? "Delegated leaf failed.",
      });
    }

    if (becameDrained) {
      yield* cancelRetryTimer(pool.poolId);
      holdStatusByPool.delete(pool.poolId);
      yield* emitWake({
        kind: "pool_drained",
        poolId: pool.poolId,
        parentThreadId: pool.parentThreadId,
        completed: nextCompletedCount,
        failed: nextFailedCount,
      });
      return { applied: true as const, shouldRefill: false as const };
    }

    return { applied: true as const, shouldRefill: nextPoolState === "active" };
  });

  const applyLaunchOutcomeUnlocked = Effect.fnUntraced(function* (input: {
    readonly pool: SlotPoolRecord;
    readonly claimed: SlotPoolSlotRecord;
    readonly outcome: SlotLaunchOutcome;
    readonly now: IsoDateTime;
  }) {
    const { pool, claimed, outcome, now } = input;
    if (outcome.kind === "unknown") {
      const applied = yield* store.applySlotTransition({
        poolId: pool.poolId,
        slotIndex: claimed.slotIndex,
        expectedGeneration: claimed.generation,
        nextSlotState: "UNKNOWN",
        taskId: outcome.taskId ?? null,
        childThreadId: outcome.childThreadId ?? null,
        childRunId: outcome.childRunId ?? null,
        lastError: outcome.error,
        lastEvidenceAt: outcome.lastEvidenceAt ?? null,
        events: [
          {
            slotIndex: claimed.slotIndex,
            generation: claimed.generation,
            kind: "unknown",
            taskId: outcome.taskId ?? null,
            childThreadId: outcome.childThreadId ?? null,
            error: outcome.error,
            occurredAt: now,
          },
        ],
        now,
      });
      if (!applied) return;
      const tripped = yield* maybeTripUnknownBreakerUnlocked(pool.poolId, now);
      if (!tripped) {
        yield* emitWake({
          kind: "slot_unknown",
          poolId: pool.poolId,
          parentThreadId: pool.parentThreadId,
          slotIndex: claimed.slotIndex,
          generation: claimed.generation,
          taskId: outcome.taskId ?? null,
          childThreadId: outcome.childThreadId ?? null,
          error: outcome.error,
        });
      }
      return;
    }

    if (outcome.kind === "failed") {
      const snapshot = yield* store.getPool(pool.poolId);
      if (snapshot === null) return;
      const currentSlot = snapshot.slots.find((s) => s.slotIndex === claimed.slotIndex);
      if (currentSlot === undefined || currentSlot.generation !== claimed.generation) return;
      yield* applyTerminalOutcomeUnlocked({
        snapshot,
        slot: currentSlot,
        status: "failed",
        error: outcome.error,
        lastEvidenceAt: now,
        now,
      });
      return;
    }

    // Accepted launch: map observed liveness to slot state.
    if (outcome.liveness === "terminal" && outcome.terminalStatus !== undefined) {
      yield* store.applySlotTransition({
        poolId: pool.poolId,
        slotIndex: claimed.slotIndex,
        expectedGeneration: claimed.generation,
        nextSlotState: "LAUNCHING",
        taskId: outcome.taskId,
        childThreadId: outcome.childThreadId,
        childRunId: outcome.childRunId,
        lastEvidenceAt: outcome.lastEvidenceAt,
        now,
      });
      const snapshot = yield* store.getPool(pool.poolId);
      if (snapshot === null) return;
      const updatedSlot = snapshot.slots.find((s) => s.slotIndex === claimed.slotIndex);
      if (updatedSlot === undefined || updatedSlot.generation !== claimed.generation) return;
      yield* applyTerminalOutcomeUnlocked({
        snapshot,
        slot: updatedSlot,
        status: outcome.terminalStatus,
        error: outcome.error ?? null,
        lastEvidenceAt: outcome.lastEvidenceAt,
        now,
      });
      return;
    }

    if (outcome.liveness === "unknown") {
      const error =
        outcome.error ??
        "Delegated leaf launch returned without verified live run evidence (unknown liveness).";
      const applied = yield* store.applySlotTransition({
        poolId: pool.poolId,
        slotIndex: claimed.slotIndex,
        expectedGeneration: claimed.generation,
        nextSlotState: "UNKNOWN",
        taskId: outcome.taskId,
        childThreadId: outcome.childThreadId,
        childRunId: outcome.childRunId,
        lastError: error,
        lastEvidenceAt: outcome.lastEvidenceAt,
        events: [
          {
            slotIndex: claimed.slotIndex,
            generation: claimed.generation,
            kind: "unknown",
            taskId: outcome.taskId,
            childThreadId: outcome.childThreadId,
            error,
            occurredAt: now,
          },
        ],
        now,
      });
      if (!applied) return;
      const tripped = yield* maybeTripUnknownBreakerUnlocked(pool.poolId, now);
      if (!tripped) {
        yield* emitWake({
          kind: "slot_unknown",
          poolId: pool.poolId,
          parentThreadId: pool.parentThreadId,
          slotIndex: claimed.slotIndex,
          generation: claimed.generation,
          taskId: outcome.taskId,
          childThreadId: outcome.childThreadId,
          error,
        });
      }
      return;
    }

    const nextSlotState =
      outcome.liveness === "needs_input"
        ? ("NEEDS_INPUT" as const)
        : outcome.liveness === "active"
          ? ("LIVE" as const)
          : ("LAUNCHING" as const);

    const applied = yield* store.applySlotTransition({
      poolId: pool.poolId,
      slotIndex: claimed.slotIndex,
      expectedGeneration: claimed.generation,
      nextSlotState,
      taskId: outcome.taskId,
      childThreadId: outcome.childThreadId,
      childRunId: outcome.childRunId,
      lastError: null,
      lastEvidenceAt: outcome.lastEvidenceAt,
      ...(nextSlotState === "NEEDS_INPUT"
        ? {
            events: [
              {
                slotIndex: claimed.slotIndex,
                generation: claimed.generation,
                kind: "needs_input" as const,
                taskId: outcome.taskId,
                childThreadId: outcome.childThreadId,
                error: null,
                occurredAt: now,
              },
            ],
          }
        : {}),
      now,
    });
    if (applied && nextSlotState === "NEEDS_INPUT") {
      yield* emitWake({
        kind: "slot_needs_input",
        poolId: pool.poolId,
        parentThreadId: pool.parentThreadId,
        slotIndex: claimed.slotIndex,
        generation: claimed.generation,
        taskId: outcome.taskId,
        childThreadId: outcome.childThreadId,
        detail: "Delegated leaf is waiting for input or approval.",
        dedupeKey: `launch:${claimed.slotIndex}:${claimed.generation}`,
      });
    }
  });

  const reconcilePoolUnlocked = Effect.fn("SlotPoolService.reconcilePoolUnlocked")(function* (
    poolId: SlotPoolId,
  ) {
    // At most one launch attempt per slot index per reconcile pass prevents tight failure loops.
    const attemptedSlots = new Set<number>();
    while (true) {
      const snapshot = yield* store.getPool(poolId);
      if (snapshot === null) return;
      const counts = computeSlotPoolCounts(snapshot.pool, snapshot.slots);
      if (!canRefillSlot(snapshot.pool, counts)) {
        if (snapshot.pool.state !== "active") {
          holdStatusByPool.delete(poolId);
        }
        return;
      }

      const candidate = snapshot.slots.find(
        (slot) => slot.state === "EMPTY" && !attemptedSlots.has(slot.slotIndex),
      );
      if (candidate === undefined) return;
      attemptedSlots.add(candidate.slotIndex);

      const nextGeneration = candidate.generation + 1;
      const clientRequestId = slotPoolClientRequestId(poolId, candidate.slotIndex, nextGeneration);
      const admissionTarget = launcher.resolveAdmissionTarget({
        pool: snapshot.pool,
        slotIndex: candidate.slotIndex,
        generation: nextGeneration,
        clientRequestId,
      });

      if (!admissionTarget.skipLocalBroker && hostAdmission.enabled) {
        const decision = yield* hostAdmission.tryAdmit({
          key: admissionTarget.key,
          threadId: admissionTarget.threadId,
          runId: admissionTarget.runId,
          lane: "worker_launch",
        });
        if (!decision.admitted) {
          holdStatusByPool.set(poolId, decision.status);
          yield* scheduleAdmissionRetry(poolId, decision.wakeAtMs);
          return;
        }
        holdStatusByPool.delete(poolId);
      }

      const claimNow = yield* formatNowIso;
      const claimed = yield* store.claimEmptySlot({
        poolId,
        slotIndex: candidate.slotIndex,
        now: claimNow,
      });
      if (claimed === null) continue;

      const template = snapshot.pool.storedTemplate.template;
      const prompt = renderSlotPrompt(template.task, {
        poolId,
        slotIndex: claimed.slotIndex,
        generation: claimed.generation,
      });
      const title = renderSlotTitle(template.title, {
        poolId,
        slotIndex: claimed.slotIndex,
        generation: claimed.generation,
      });

      const outcome = yield* launcher.launchSlot({
        pool: snapshot.pool,
        slotIndex: claimed.slotIndex,
        generation: claimed.generation,
        clientRequestId: claimed.clientRequestId ?? clientRequestId,
        prompt,
        title,
      });
      const finishNow = yield* formatNowIso;
      yield* applyLaunchOutcomeUnlocked({
        pool: snapshot.pool,
        claimed,
        outcome,
        now: finishNow,
      });
    }
  });

  const reconcilePool: SlotPoolService["Service"]["reconcilePool"] = Effect.fn(
    "SlotPoolService.reconcilePool",
  )(function* (poolId) {
    yield* poolLocks.withLock(
      poolId,
      reconcilePoolUnlocked(poolId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Slot pool reconcile failed", { poolId, cause }),
        ),
      ),
    );
  });

  const requireOwnedPool = Effect.fnUntraced(function* (
    callerScope: McpInvocationScope,
    operation: string,
    poolId: SlotPoolId,
  ) {
    const scope = yield* requireThreadScope(callerScope, operation);
    const snapshot = yield* store.getPool(poolId).pipe(Effect.mapError(mapStoreError));
    if (snapshot === null) {
      return yield* failure("invalid_request", `Slot pool '${poolId}' was not found.`);
    }
    if (snapshot.pool.parentThreadId !== scope.thread.threadId) {
      return yield* failure(
        "invalid_request",
        `Slot pool '${poolId}' belongs to a different parent thread.`,
      );
    }
    return { scope, snapshot };
  });

  const createPool: SlotPoolService["Service"]["createPool"] = Effect.fn(
    "SlotPoolService.createPool",
  )(function* (callerScope, input) {
    const scope = yield* requireThreadScope(callerScope, "pool_create");
    const targetN = input.targetN;
    const ceilingC = input.ceilingC ?? defaultSlotPoolCeiling(targetN);
    if (ceilingC < targetN) {
      return yield* failure(
        "invalid_request",
        `ceilingC (${ceilingC}) must be greater than or equal to targetN (${targetN}).`,
      );
    }
    const maxUnknown = input.maxUnknown ?? defaultSlotPoolMaxUnknown(targetN, ceilingC);
    const circuitBreakerThreshold =
      input.circuitBreakerThreshold ?? defaultSlotPoolCircuitBreakerThreshold(targetN);

    const { caller, storedTemplate } = yield* launcher.preparePoolCreation(scope, input.template);
    const poolId = input.poolId ?? (yield* randomPoolId);
    const now = yield* formatNowIso;

    const createdResult = yield* store
      .createPool({
        poolId,
        parentThreadId: caller.parentThreadId,
        parentRunId: caller.parentRunId,
        parentNodeId: caller.parentNodeId,
        parentProviderInstanceId: caller.parentProviderInstanceId,
        parentProviderSessionId: caller.parentProviderSessionId,
        parentEnvironmentId: caller.parentEnvironmentId,
        createClientRequestId: input.clientRequestId ?? null,
        targetN,
        ceilingC,
        maxUnknown,
        circuitBreakerThreshold,
        storedTemplate,
        now,
      })
      .pipe(
        Effect.catchTags({
          SlotPoolAlreadyExistsError: (error) =>
            Effect.fail(failure("invalid_request", error.message)),
          SlotPoolStorageError: (error) => Effect.fail(mapStoreError(error)),
        }),
      );

    const resolvedPoolId = createdResult.snapshot.pool.poolId;
    if (createdResult.created) {
      yield* poolLocks.withLock(
        resolvedPoolId,
        reconcilePoolUnlocked(resolvedPoolId).pipe(Effect.mapError(mapStoreError)),
      );
    }
    const fresh = yield* store.getPool(resolvedPoolId).pipe(Effect.mapError(mapStoreError));
    return buildPoolStatusResult(
      fresh ?? createdResult.snapshot,
      holdStatusByPool.get(resolvedPoolId),
    );
  });

  const getPoolStatus: SlotPoolService["Service"]["getPoolStatus"] = Effect.fn(
    "SlotPoolService.getPoolStatus",
  )(function* (callerScope, input) {
    const { snapshot } = yield* requireOwnedPool(callerScope, "pool_status", input.poolId);
    return buildPoolStatusResult(snapshot, holdStatusByPool.get(input.poolId));
  });

  const setTarget: SlotPoolService["Service"]["setTarget"] = Effect.fn("SlotPoolService.setTarget")(
    function* (callerScope, input) {
      if (
        input.targetN === undefined &&
        input.ceilingC === undefined &&
        input.maxUnknown === undefined &&
        input.circuitBreakerThreshold === undefined &&
        input.resumeBreaker === undefined &&
        input.releaseQuarantined === undefined
      ) {
        return yield* failure(
          "invalid_request",
          "pool_set_target requires at least one field to update (targetN, ceilingC, maxUnknown, circuitBreakerThreshold, resumeBreaker, or releaseQuarantined).",
        );
      }
      const { snapshot: initial } = yield* requireOwnedPool(
        callerScope,
        "pool_set_target",
        input.poolId,
      );
      return yield* poolLocks.withLock(
        input.poolId,
        Effect.gen(function* () {
          const snapshot =
            (yield* store.getPool(input.poolId).pipe(Effect.mapError(mapStoreError))) ?? initial;
          const pool = snapshot.pool;
          if (pool.state === "draining" || pool.state === "drained") {
            return yield* failure(
              "invalid_request",
              `Slot pool '${pool.poolId}' is ${pool.state} and cannot be resized or resumed.`,
            );
          }

          const nextTargetN = input.targetN ?? pool.targetN;
          const nextCeilingC =
            input.ceilingC ??
            (nextTargetN > pool.ceilingC ? defaultSlotPoolCeiling(nextTargetN) : pool.ceilingC);
          if (nextCeilingC < nextTargetN) {
            return yield* failure(
              "invalid_request",
              `ceilingC (${nextCeilingC}) must be greater than or equal to targetN (${nextTargetN}).`,
            );
          }
          const nextMaxUnknown = input.maxUnknown ?? pool.maxUnknown;
          const nextThreshold = input.circuitBreakerThreshold ?? pool.circuitBreakerThreshold;

          const counts = computeSlotPoolCounts(pool, snapshot.slots);
          const resuming = input.resumeBreaker === true && pool.state === "paused_breaker";
          if (resuming && counts.unknown >= nextMaxUnknown) {
            return yield* failure(
              "invalid_request",
              `Cannot resume pool '${pool.poolId}' while unknown slots (${counts.unknown}) >= maxUnknown (${nextMaxUnknown}). Resolve unknown leaves or raise maxUnknown.`,
            );
          }

          const now = yield* formatNowIso;
          const updated = yield* store
            .updatePool({
              poolId: pool.poolId,
              targetN: nextTargetN,
              ceilingC: nextCeilingC,
              maxUnknown: nextMaxUnknown,
              circuitBreakerThreshold: nextThreshold,
              ...(resuming
                ? {
                    state: "active" as const,
                    consecutiveFailures: 0,
                    breakerReason: null,
                  }
                : {}),
              ...(input.releaseQuarantined === true ? { releaseQuarantined: true } : {}),
              now,
            })
            .pipe(Effect.mapError(mapStoreError));

          if (updated === null) {
            return yield* failure("invalid_request", `Slot pool '${pool.poolId}' was not found.`);
          }

          if (updated.pool.state === "active") {
            yield* reconcilePoolUnlocked(pool.poolId).pipe(Effect.mapError(mapStoreError));
          }
          const fresh = yield* store.getPool(pool.poolId).pipe(Effect.mapError(mapStoreError));
          return buildPoolStatusResult(fresh ?? updated, holdStatusByPool.get(pool.poolId));
        }),
      );
    },
  );

  const drainPool: SlotPoolService["Service"]["drainPool"] = Effect.fn("SlotPoolService.drainPool")(
    function* (callerScope, input) {
      const { snapshot: initial } = yield* requireOwnedPool(
        callerScope,
        "pool_drain",
        input.poolId,
      );
      return yield* poolLocks.withLock(
        input.poolId,
        Effect.gen(function* () {
          const snapshot =
            (yield* store.getPool(input.poolId).pipe(Effect.mapError(mapStoreError))) ?? initial;
          if (snapshot.pool.state === "drained") {
            return buildPoolStatusResult(snapshot);
          }
          yield* cancelRetryTimer(input.poolId);
          holdStatusByPool.delete(input.poolId);
          const counts = computeSlotPoolCounts(snapshot.pool, snapshot.slots);
          const nextState = isPoolFullyDrained(counts)
            ? ("drained" as const)
            : ("draining" as const);
          const now = yield* formatNowIso;
          const updated = yield* store
            .updatePool({
              poolId: input.poolId,
              state: nextState,
              now,
            })
            .pipe(Effect.mapError(mapStoreError));
          return buildPoolStatusResult(updated ?? snapshot);
        }),
      );
    },
  );

  const onSlotTaskTerminal: SlotPoolService["Service"]["onSlotTaskTerminal"] = Effect.fn(
    "SlotPoolService.onSlotTaskTerminal",
  )(function* (input) {
    return yield* poolLocks.withLock(
      input.poolId,
      Effect.gen(function* () {
        const snapshot = yield* store.getPool(input.poolId);
        if (snapshot === null) return false;
        const slot = snapshot.slots.find((candidate) => candidate.slotIndex === input.slotIndex);
        if (
          slot === undefined ||
          slot.generation !== input.generation ||
          slot.state === "EMPTY" ||
          slot.state === "QUARANTINED"
        ) {
          return false;
        }
        const now = yield* formatNowIso;
        const { applied, shouldRefill } = yield* applyTerminalOutcomeUnlocked({
          snapshot,
          slot,
          status: input.status,
          error: input.error ?? null,
          lastEvidenceAt: input.lastEvidenceAt ?? now,
          now,
        });
        if (applied && shouldRefill) {
          yield* reconcilePoolUnlocked(input.poolId);
        }
        return applied;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Slot pool terminal handler failed", {
            poolId: input.poolId,
            slotIndex: input.slotIndex,
            generation: input.generation,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
    );
  });

  const onSlotTaskLive: SlotPoolService["Service"]["onSlotTaskLive"] = Effect.fn(
    "SlotPoolService.onSlotTaskLive",
  )(function* (input) {
    return yield* poolLocks.withLock(
      input.poolId,
      Effect.gen(function* () {
        const snapshot = yield* store.getPool(input.poolId);
        if (snapshot === null) return false;
        const slot = snapshot.slots.find((candidate) => candidate.slotIndex === input.slotIndex);
        if (slot === undefined || slot.generation !== input.generation) return false;
        if (slot.state !== "LAUNCHING" && slot.state !== "LIVE") return false;
        const now = yield* formatNowIso;
        return yield* store.applySlotTransition({
          poolId: input.poolId,
          slotIndex: input.slotIndex,
          expectedGeneration: input.generation,
          nextSlotState: "LIVE",
          ...(input.childRunId === undefined ? {} : { childRunId: input.childRunId }),
          lastEvidenceAt: input.lastEvidenceAt ?? now,
          now,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Slot pool live transition failed", {
            poolId: input.poolId,
            slotIndex: input.slotIndex,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
    );
  });

  const onSlotNeedsInput: SlotPoolService["Service"]["onSlotNeedsInput"] = Effect.fn(
    "SlotPoolService.onSlotNeedsInput",
  )(function* (input) {
    return yield* poolLocks.withLock(
      input.poolId,
      Effect.gen(function* () {
        const snapshot = yield* store.getPool(input.poolId);
        if (snapshot === null) return false;
        const slot = snapshot.slots.find((candidate) => candidate.slotIndex === input.slotIndex);
        if (slot === undefined || slot.generation !== input.generation) return false;
        if (slot.state !== "LAUNCHING" && slot.state !== "LIVE" && slot.state !== "NEEDS_INPUT") {
          return false;
        }
        const alreadyNeedsInput = slot.state === "NEEDS_INPUT";
        const now = yield* formatNowIso;
        const applied = yield* store.applySlotTransition({
          poolId: input.poolId,
          slotIndex: input.slotIndex,
          expectedGeneration: input.generation,
          nextSlotState: "NEEDS_INPUT",
          lastEvidenceAt: input.lastEvidenceAt ?? now,
          ...(alreadyNeedsInput
            ? {}
            : {
                events: [
                  {
                    slotIndex: slot.slotIndex,
                    generation: slot.generation,
                    kind: "needs_input" as const,
                    taskId: slot.taskId,
                    childThreadId: slot.childThreadId,
                    error: null,
                    occurredAt: now,
                  },
                ],
              }),
          now,
        });
        if (applied) {
          yield* emitWake({
            kind: "slot_needs_input",
            poolId: input.poolId,
            parentThreadId: snapshot.pool.parentThreadId,
            slotIndex: slot.slotIndex,
            generation: slot.generation,
            taskId: slot.taskId,
            childThreadId: slot.childThreadId,
            detail: input.detail,
            dedupeKey: input.dedupeKey,
          });
        }
        return applied;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Slot pool needs_input transition failed", {
            poolId: input.poolId,
            slotIndex: input.slotIndex,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
    );
  });

  const onSlotInputResolved: SlotPoolService["Service"]["onSlotInputResolved"] = Effect.fn(
    "SlotPoolService.onSlotInputResolved",
  )(function* (input) {
    return yield* poolLocks.withLock(
      input.poolId,
      Effect.gen(function* () {
        const snapshot = yield* store.getPool(input.poolId);
        if (snapshot === null) return false;
        const slot = snapshot.slots.find((candidate) => candidate.slotIndex === input.slotIndex);
        if (slot === undefined || slot.generation !== input.generation) return false;
        if (slot.state !== "NEEDS_INPUT") return false;
        const now = yield* formatNowIso;
        return yield* store.applySlotTransition({
          poolId: input.poolId,
          slotIndex: input.slotIndex,
          expectedGeneration: input.generation,
          nextSlotState: "LIVE",
          lastEvidenceAt: input.lastEvidenceAt ?? now,
          now,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Slot pool input-resolved transition failed", {
            poolId: input.poolId,
            slotIndex: input.slotIndex,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
    );
  });

  const onSlotUnknown: SlotPoolService["Service"]["onSlotUnknown"] = Effect.fn(
    "SlotPoolService.onSlotUnknown",
  )(function* (input) {
    return yield* poolLocks.withLock(
      input.poolId,
      Effect.gen(function* () {
        const snapshot = yield* store.getPool(input.poolId);
        if (snapshot === null) return false;
        const slot = snapshot.slots.find((candidate) => candidate.slotIndex === input.slotIndex);
        if (
          slot === undefined ||
          slot.generation !== input.generation ||
          slot.state === "EMPTY" ||
          slot.state === "UNKNOWN" ||
          slot.state === "QUARANTINED"
        ) {
          return false;
        }
        const now = yield* formatNowIso;
        const applied = yield* store.applySlotTransition({
          poolId: input.poolId,
          slotIndex: input.slotIndex,
          expectedGeneration: input.generation,
          nextSlotState: "UNKNOWN",
          lastError: input.error,
          lastEvidenceAt: input.lastEvidenceAt ?? slot.lastEvidenceAt,
          events: [
            {
              slotIndex: slot.slotIndex,
              generation: slot.generation,
              kind: "unknown",
              taskId: slot.taskId,
              childThreadId: slot.childThreadId,
              error: input.error,
              occurredAt: now,
            },
          ],
          now,
        });
        if (!applied) return false;
        const tripped = yield* maybeTripUnknownBreakerUnlocked(input.poolId, now);
        if (!tripped) {
          yield* emitWake({
            kind: "slot_unknown",
            poolId: input.poolId,
            parentThreadId: snapshot.pool.parentThreadId,
            slotIndex: slot.slotIndex,
            generation: slot.generation,
            taskId: slot.taskId,
            childThreadId: slot.childThreadId,
            error: input.error,
          });
          // Refill another vacant slot if headroom allows (live + unknown < ceilingC).
          yield* reconcilePoolUnlocked(input.poolId);
        }
        return true;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Slot pool unknown transition failed", {
            poolId: input.poolId,
            slotIndex: input.slotIndex,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
    );
  });

  const onParentThreadStopped: SlotPoolService["Service"]["onParentThreadStopped"] = Effect.fn(
    "SlotPoolService.onParentThreadStopped",
  )(function* (parentThreadId) {
    const pools = yield* store
      .listPoolsByParentThread(parentThreadId)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SlotPoolSnapshot>));
    for (const snapshot of pools) {
      if (snapshot.pool.state === "drained") continue;
      yield* poolLocks.withLock(
        snapshot.pool.poolId,
        Effect.gen(function* () {
          const fresh = yield* store.getPool(snapshot.pool.poolId);
          if (fresh === null || fresh.pool.state === "drained") return;
          yield* cancelRetryTimer(fresh.pool.poolId);
          holdStatusByPool.delete(fresh.pool.poolId);
          const counts = computeSlotPoolCounts(fresh.pool, fresh.slots);
          const now = yield* formatNowIso;
          yield* store.updatePool({
            poolId: fresh.pool.poolId,
            state: isPoolFullyDrained(counts) ? "drained" : "draining",
            now,
          });
        }).pipe(Effect.ignore),
      );
    }
  });

  const recoverPools: SlotPoolService["Service"]["recoverPools"] = Effect.fn(
    "SlotPoolService.recoverPools",
  )(function* () {
    const pools = yield* store
      .listNonDrainedPools()
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SlotPoolSnapshot>));
    for (const initial of pools) {
      yield* poolLocks.withLock(
        initial.pool.poolId,
        Effect.gen(function* () {
          const snapshot = yield* store.getPool(initial.pool.poolId);
          if (snapshot === null || snapshot.pool.state === "drained") return;
          for (const slot of snapshot.slots) {
            if (slot.state === "EMPTY" || slot.state === "QUARANTINED") continue;
            const inspected = yield* launcher.inspectSlot(snapshot.pool, slot);
            const now = yield* formatNowIso;
            if (inspected.kind === "terminal") {
              const latestSnapshot = yield* store.getPool(snapshot.pool.poolId);
              if (latestSnapshot === null) return;
              const latestSlot = latestSnapshot.slots.find(
                (candidate) => candidate.slotIndex === slot.slotIndex,
              );
              if (latestSlot === undefined || latestSlot.generation !== slot.generation) continue;
              yield* applyTerminalOutcomeUnlocked({
                snapshot: latestSnapshot,
                slot: {
                  ...latestSlot,
                  taskId: inspected.taskId,
                  childThreadId: inspected.childThreadId,
                  childRunId: inspected.childRunId,
                },
                status: inspected.status,
                error: inspected.error,
                lastEvidenceAt: inspected.lastEvidenceAt,
                now,
              });
            } else if (inspected.kind === "unknown") {
              if (slot.state !== "UNKNOWN") {
                yield* store.applySlotTransition({
                  poolId: snapshot.pool.poolId,
                  slotIndex: slot.slotIndex,
                  expectedGeneration: slot.generation,
                  nextSlotState: "UNKNOWN",
                  taskId: inspected.taskId ?? slot.taskId,
                  childThreadId: inspected.childThreadId ?? slot.childThreadId,
                  childRunId: inspected.childRunId ?? slot.childRunId,
                  lastError: inspected.error,
                  lastEvidenceAt: inspected.lastEvidenceAt,
                  events: [
                    {
                      slotIndex: slot.slotIndex,
                      generation: Math.max(1, slot.generation),
                      kind: "unknown",
                      taskId: inspected.taskId ?? slot.taskId,
                      childThreadId: inspected.childThreadId ?? slot.childThreadId,
                      error: inspected.error,
                      occurredAt: now,
                    },
                  ],
                  now,
                });
                yield* maybeTripUnknownBreakerUnlocked(snapshot.pool.poolId, now);
              }
            } else {
              const nextState =
                inspected.liveness === "needs_input"
                  ? ("NEEDS_INPUT" as const)
                  : inspected.liveness === "active"
                    ? ("LIVE" as const)
                    : ("LAUNCHING" as const);
              yield* store.applySlotTransition({
                poolId: snapshot.pool.poolId,
                slotIndex: slot.slotIndex,
                expectedGeneration: slot.generation,
                nextSlotState: nextState,
                taskId: inspected.taskId,
                childThreadId: inspected.childThreadId,
                childRunId: inspected.childRunId,
                lastEvidenceAt: inspected.lastEvidenceAt,
                now,
              });
            }
          }
          const afterInspect = yield* store.getPool(snapshot.pool.poolId);
          if (afterInspect !== null && afterInspect.pool.state === "active") {
            yield* reconcilePoolUnlocked(afterInspect.pool.poolId);
          } else if (afterInspect !== null && afterInspect.pool.state === "draining") {
            const counts = computeSlotPoolCounts(afterInspect.pool, afterInspect.slots);
            if (isPoolFullyDrained(counts)) {
              const now = yield* formatNowIso;
              yield* store.updatePool({
                poolId: afterInspect.pool.poolId,
                state: "drained",
                now,
              });
            }
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Slot pool startup recovery failed", {
              poolId: initial.pool.poolId,
              cause,
            }),
          ),
        ),
      );
    }
  });

  // Runs for every domain event; returns immediately on non-matching events via indexed lookup.
  const handleDomainEvent: SlotPoolService["Service"]["handleDomainEvent"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "subagent.updated") {
        const task = event.payload;
        if (task.origin !== "app_owned") return;
        const found = yield* store.findSlotByTaskId(task.id).pipe(Effect.orElseSucceed(() => null));
        if (found === null) return;
        const { pool, slot } = found;
        const evidenceAt = toIsoOrNull(task.completedAt ?? task.updatedAt ?? task.startedAt);
        if (
          task.status === "completed" ||
          task.status === "failed" ||
          task.status === "cancelled" ||
          task.status === "interrupted"
        ) {
          if (isTerminalDelegatedStatus(task.status)) {
            yield* onSlotTaskTerminal({
              poolId: pool.poolId,
              slotIndex: slot.slotIndex,
              generation: slot.generation,
              status: task.status,
              error: extractSubagentFailureMessage(task),
              lastEvidenceAt: evidenceAt,
            });
          }
          return;
        }
        if (task.status === "running" && slot.state === "LAUNCHING") {
          yield* onSlotTaskLive({
            poolId: pool.poolId,
            slotIndex: slot.slotIndex,
            generation: slot.generation,
            lastEvidenceAt: evidenceAt,
          });
        }
        return;
      }

      if (event.type === "run.updated") {
        const found = yield* store
          .findSlotByChildThreadId(event.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (found === null) return;
        const { pool, slot } = found;
        if (slot.childRunId !== null && slot.childRunId !== event.payload.id) return;
        const evidenceAt = toIsoOrNull(
          event.payload.completedAt ??
            event.payload.workStartedAt ??
            event.payload.startedAt ??
            event.payload.requestedAt,
        );
        if (event.payload.status === "running" || event.payload.status === "waiting") {
          yield* onSlotTaskLive({
            poolId: pool.poolId,
            slotIndex: slot.slotIndex,
            generation: slot.generation,
            childRunId: event.payload.id,
            lastEvidenceAt: evidenceAt,
          });
        }
        return;
      }

      if (event.type === "runtime-request.updated") {
        const found = yield* store
          .findSlotByChildThreadId(event.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (found === null) return;
        const { pool, slot } = found;
        const evidenceAt = toIsoOrNull(event.payload.resolvedAt ?? event.payload.createdAt);
        if (event.payload.status === "pending") {
          yield* onSlotNeedsInput({
            poolId: pool.poolId,
            slotIndex: slot.slotIndex,
            generation: slot.generation,
            dedupeKey: `request:${event.payload.id}`,
            detail: `Delegated leaf has a pending ${event.payload.kind} request (${event.payload.id}).`,
            lastEvidenceAt: evidenceAt,
          });
        } else if (slot.state === "NEEDS_INPUT") {
          yield* onSlotInputResolved({
            poolId: pool.poolId,
            slotIndex: slot.slotIndex,
            generation: slot.generation,
            lastEvidenceAt: evidenceAt,
          });
        }
        return;
      }

      if (event.type === "thread.archived" || event.type === "thread.deleted") {
        yield* onParentThreadStopped(event.threadId);
      }
    },
  );

  return SlotPoolService.of({
    createPool,
    getPoolStatus,
    setTarget,
    drainPool,
    reconcilePool,
    onSlotTaskTerminal,
    onSlotTaskLive,
    onSlotNeedsInput,
    onSlotInputResolved,
    onSlotUnknown,
    onParentThreadStopped,
    recoverPools,
    handleDomainEvent,
  });
});

export const layer = Layer.effect(SlotPoolService, make);
