import type { IsoDateTime, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HostStartAdmissionStatus } from "@t3tools/contracts/jones/hostStartAdmission";
import {
  type OrchestratorMcpPoolCreateInput,
  type OrchestratorMcpPoolDrainInput,
  type OrchestratorMcpPoolSetTargetInput,
  type OrchestratorMcpPoolStatusInput,
  type OrchestratorMcpPoolStatusResult,
  type SlotPoolCounts,
  type SlotPoolEventRecord,
  SlotPoolId,
  defaultSlotPoolCeiling,
  defaultSlotPoolCircuitBreakerThreshold,
  defaultSlotPoolMaxUnknown,
  slotPoolClientRequestId,
} from "@t3tools/contracts/jones/slotPool";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpTerminalDelegatedTaskStatus,
} from "@t3tools/contracts/orchestratorMcp";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import { type McpInvocationScope, requireThreadScope } from "../../mcp/McpInvocationContext.ts";
import * as HostStartAdmissionBroker from "../hostAdmission/HostStartAdmissionBroker.ts";
import {
  buildPoolStatusResult,
  canRefillSlot,
  computeSlotPoolCounts,
  isPoolFullyDrained,
  renderSlotPrompt,
  renderSlotTitle,
} from "./census.ts";
import { leafEnding } from "./leafEnding.ts";
import {
  type SlotInspectionOutcome,
  type SlotLaunchOutcome,
  SlotPoolLauncher,
  SlotPoolNotifier,
  type SlotPoolWakeEvent,
  wakeEventKey,
} from "./SlotPoolPorts.ts";
import {
  type SlotPoolRecord,
  type SlotPoolSlotRecord,
  type SlotPoolSnapshot,
  SlotPoolStore,
} from "./SlotPoolStore.ts";

const MIN_ADMISSION_RETRY_MS = 10;

/**
 * How long a refill waits after a leaf ended, or was refused, within the pass that launched it, and
 * after a look at an unknown leaf, so that other looks due at the same time can finish first.
 */
const REFILL_PAUSE_MS = 5_000;

/** When to look at a leaf nobody can confirm. After the last look, a person has to settle it. */
const LOOK_DELAYS = [
  "30 seconds",
  "1 minute",
  "2 minutes",
  "5 minutes",
  "5 minutes",
  "5 minutes",
  "5 minutes",
  "5 minutes",
] as const;

/** When to repeat a message that the parent thread may not have received. */
const WAKE_RETRY_DELAYS = [
  "1 second",
  "5 seconds",
  "30 seconds",
  "2 minutes",
  "5 minutes",
] as const;

/** And after that, as long as the pool still waits for someone to act on it. */
const WAKE_REMINDER_DELAY = "1 hour";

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

/** One leaf's turn in a slot. */
interface SlotRef {
  readonly poolId: SlotPoolId;
  readonly slotIndex: number;
  readonly generation: number;
}

/** Keeps looking for what became of one leaf. `looks` counts the ones it has taken. */
interface SlotWatch extends SlotRef {
  looks: number;
}

const slotRef = ({ poolId, slotIndex, generation }: SlotRef): SlotRef => ({
  poolId,
  slotIndex,
  generation,
});

const summarizeCounts = (counts: SlotPoolCounts): string =>
  `live=${counts.live}, launching=${counts.launching}, needsInput=${counts.needsInput}, unknown=${counts.unknown}, failed=${counts.failed}, completed=${counts.completed}`;

const slotStateForLiveness = (liveness: "starting" | "active" | "needs_input") =>
  liveness === "needs_input"
    ? ("NEEDS_INPUT" as const)
    : liveness === "active"
      ? ("LIVE" as const)
      : ("LAUNCHING" as const);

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
    /** Stops the pools that the parent had when it was archived or deleted. */
    readonly onParentThreadStopped: (
      parentThreadId: ThreadId,
      stoppedAt: IsoDateTime,
    ) => Effect.Effect<void>;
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
  /** The one running watch of each slot that has one. */
  const watches = new Map<string, SlotWatch>();
  /** The notices that arrived since this server started, or that are being repeated. */
  const notices = new Set<string>();
  /** Requests with an ID that `pool_set_target` has carried out since this server started. */
  const carriedOut: Array<OrchestratorMcpPoolSetTargetInput> = [];

  /** For work that nothing else would come back to: if the store fails, this tries for a day. */
  const untilStored = <E>(what: string, work: Effect.Effect<unknown, E>): Effect.Effect<void> => {
    const attempt = work.pipe(
      Effect.tapCause((cause) => Effect.logWarning(`Slot pool ${what} failed`, { cause })),
    );
    return attempt.pipe(
      Effect.catchCause(() =>
        Effect.sleep("5 seconds").pipe(
          Effect.andThen(attempt),
          Effect.retry({ schedule: Schedule.spaced("1 minute"), times: 1_440 }),
          Effect.exit,
          Effect.forkIn(serviceScope),
        ),
      ),
      Effect.asVoid,
    );
  };

  /** The slot, while the given leaf still holds it. */
  const readSlot = Effect.fnUntraced(function* (ref: SlotRef) {
    const snapshot = yield* store.getPool(ref.poolId);
    const slot = snapshot?.slots.find((candidate) => candidate.slotIndex === ref.slotIndex);
    return snapshot === null ||
      slot === undefined ||
      slot.generation !== ref.generation ||
      slot.state === "EMPTY"
      ? undefined
      : { snapshot, slot };
  });

  const cancelRetryTimer = Effect.fnUntraced(function* (poolId: SlotPoolId) {
    const existing = retryFiberByPool.get(poolId);
    if (existing !== undefined) {
      retryFiberByPool.delete(poolId);
      yield* Fiber.interrupt(existing);
    }
  });

  /** Whether a message that is about to be repeated still describes the pool. */
  const isStillTrue = Effect.fnUntraced(function* (event: SlotPoolWakeEvent) {
    switch (event.kind) {
      // These tell what happened, so they stay true.
      case "slot_failed":
      case "pool_drained":
        return true;
      case "breaker_tripped": {
        const pool = (yield* store.getPool(event.poolId))?.pool;
        return pool?.state === "paused_breaker" && pool.breakerTripCount === event.tripCount;
      }
      case "slot_needs_input":
        return (yield* readSlot(event))?.slot.state === "NEEDS_INPUT";
      case "slot_unknown":
        return (yield* readSlot(event))?.slot.state === "UNKNOWN";
      case "slot_quarantined":
        return (yield* readSlot(event))?.slot.state === "QUARANTINED";
    }
  });

  /** Tells the parent, and repeats that until it arrives. Recovery may say the same thing again. */
  const emitWake = Effect.fnUntraced(function* (event: SlotPoolWakeEvent) {
    const key = wakeEventKey(event);
    if (notices.has(key)) return;
    notices.add(key);
    const forget = Effect.sync(() => notices.delete(key));
    const send = notifier.wakeParent(event).pipe(
      Effect.tapCause((cause) =>
        Effect.logWarning("Slot pool parent wake failed", {
          poolId: event.poolId,
          kind: event.kind,
          cause,
        }),
      ),
      Effect.exit,
    );
    if (Exit.isSuccess(yield* send.pipe(Effect.onInterrupt(() => forget)))) return;
    const waitsForSomeone = event.kind !== "slot_failed" && event.kind !== "pool_drained";
    yield* Effect.gen(function* () {
      for (let tries = 0; ; tries += 1) {
        const delay =
          WAKE_RETRY_DELAYS[tries] ?? (waitsForSomeone ? WAKE_REMINDER_DELAY : undefined);
        if (delay === undefined) break;
        yield* Effect.sleep(delay);
        const stillTrue = yield* Effect.exit(isStillTrue(event));
        // Without an answer from the store, leave it to the next try.
        if (Exit.isFailure(stillTrue)) continue;
        if (!stillTrue.value) break;
        if (Exit.isSuccess(yield* send)) return;
      }
      yield* forget;
    }).pipe(Effect.forkIn(serviceScope));
  });

  const breakerNotice = (
    pool: Pick<SlotPoolRecord, "poolId" | "parentThreadId">,
    tripCount: number,
    reason: string,
    counts: SlotPoolCounts,
  ): SlotPoolWakeEvent => ({
    kind: "breaker_tripped",
    poolId: pool.poolId,
    parentThreadId: pool.parentThreadId,
    tripCount,
    reason,
    countsSummary: summarizeCounts(counts),
  });

  const slotNotice = (
    kind: "slot_unknown" | "slot_quarantined",
    { pool }: SlotPoolSnapshot,
    slot: SlotPoolSlotRecord,
  ): SlotPoolWakeEvent => ({
    kind,
    poolId: pool.poolId,
    parentThreadId: pool.parentThreadId,
    slotIndex: slot.slotIndex,
    generation: slot.generation,
    taskId: slot.taskId,
    childThreadId: slot.childThreadId,
    error: slot.lastError ?? "Its state can't be confirmed.",
    since: slot.updatedAt,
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

  const scheduleRefill = Effect.fnUntraced(function* (poolId: SlotPoolId) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    yield* scheduleAdmissionRetry(poolId, now + REFILL_PAUSE_MS);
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
    yield* emitWake(breakerNotice(snapshot.pool, nextTripCount, reason, counts));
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
      yield* emitWake(breakerNotice(pool, nextTripCount, breakerReason, nextCounts));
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

  /** Fences a slot whose leaf can't be confirmed. */
  const markUnknownUnlocked = Effect.fnUntraced(function* (
    slot: SlotPoolSlotRecord,
    error: string,
    lastEvidenceAt: IsoDateTime | null,
  ) {
    const now = yield* formatNowIso;
    return yield* store.applySlotTransition({
      poolId: slot.poolId,
      slotIndex: slot.slotIndex,
      expectedGeneration: slot.generation,
      nextSlotState: "UNKNOWN",
      taskId: slot.taskId,
      childThreadId: slot.childThreadId,
      childRunId: slot.childRunId,
      lastError: error,
      lastEvidenceAt,
      events: [
        {
          slotIndex: slot.slotIndex,
          generation: Math.max(1, slot.generation),
          kind: "unknown",
          taskId: slot.taskId,
          childThreadId: slot.childThreadId,
          error,
          occurredAt: now,
        },
      ],
      now,
    });
  });

  /**
   * Reads the saved task that a slot has just been tied to. A leaf that ended before that found no
   * slot to free, and won't say so again. False when the task can't be read. That changes nothing
   * about the slot, but somebody has to look again.
   */
  const settleIfEndedUnlocked = Effect.fnUntraced(function* (ref: SlotRef) {
    const found = yield* readSlot(ref);
    if (found === undefined || found.slot.taskId === null) return true;
    const { snapshot, slot } = found;
    const read = yield* Effect.result(launcher.readEnding(snapshot.pool, found.slot.taskId));
    if (read._tag === "Failure") return false;
    const ending = read.success;
    if (ending.kind === "ended") {
      yield* applyTerminalOutcomeUnlocked({
        snapshot,
        slot,
        status: ending.status,
        error: ending.error,
        lastEvidenceAt: ending.lastEvidenceAt,
        now: yield* formatNowIso,
      });
    } else if (ending.kind === "unconfirmed" && slot.state !== "UNKNOWN") {
      yield* markUnknownUnlocked(slot, ending.error, ending.lastEvidenceAt ?? slot.lastEvidenceAt);
    }
    return true;
  });

  /** Tells the parent about a newly unknown slot, and starts looking for what became of its leaf. */
  const followUnknownUnlocked = Effect.fnUntraced(function* (ref: SlotRef) {
    const found = yield* readSlot(ref);
    if (found?.slot.state !== "UNKNOWN") return;
    yield* watchSlot(ref);
    if (yield* maybeTripUnknownBreakerUnlocked(ref.poolId, yield* formatNowIso)) return;
    yield* emitWake(slotNotice("slot_unknown", found.snapshot, found.slot));
  });

  /** Records what a look found. False when somebody has to look again, whatever the slot says. */
  const applyInspectionUnlocked = Effect.fnUntraced(function* (
    seen: SlotPoolSlotRecord,
    inspected: SlotInspectionOutcome,
  ) {
    const found = yield* readSlot(seen);
    // The leaf ended, or a person freed the slot, while the look was under way.
    if (found === undefined || found.slot.state !== seen.state) return true;
    const slot = {
      ...found.slot,
      taskId: inspected.taskId ?? found.slot.taskId,
      childThreadId: inspected.childThreadId ?? found.slot.childThreadId,
      childRunId: inspected.childRunId ?? found.slot.childRunId,
    };
    const now = yield* formatNowIso;
    if (inspected.kind === "terminal") {
      yield* applyTerminalOutcomeUnlocked({
        snapshot: found.snapshot,
        slot,
        status: inspected.status,
        error: inspected.error,
        lastEvidenceAt: inspected.lastEvidenceAt,
        now,
      });
      return true;
    }
    // Nothing new, and the parent was already told.
    if (
      inspected.kind === "unknown" &&
      seen.state === "QUARANTINED" &&
      slot.taskId === found.slot.taskId
    )
      return true;
    const wasFenced = seen.state === "UNKNOWN" || seen.state === "QUARANTINED";
    if (inspected.kind === "unknown" && !wasFenced) {
      yield* markUnknownUnlocked(slot, inspected.error, inspected.lastEvidenceAt);
    } else {
      yield* store.applySlotTransition({
        poolId: slot.poolId,
        slotIndex: slot.slotIndex,
        expectedGeneration: slot.generation,
        nextSlotState:
          inspected.kind === "live" ? slotStateForLiveness(inspected.liveness) : seen.state,
        taskId: slot.taskId,
        childThreadId: slot.childThreadId,
        childRunId: slot.childRunId,
        lastError: inspected.kind === "live" ? null : inspected.error,
        lastEvidenceAt: inspected.lastEvidenceAt,
        now,
      });
    }
    // The leaf may have ended, or been cancelled, during the look. An event that said so found the
    // slot fenced, or not yet tied to its task, and was dropped.
    return inspected.kind === "live" || slot.taskId !== found.slot.taskId
      ? yield* settleIfEndedUnlocked(seen)
      : true;
  });

  const watchKey = ({ poolId, slotIndex, generation }: SlotRef) =>
    `${poolId}:${slotIndex}:${generation}`;
  const isCurrentWatch = (watch: SlotWatch) => watches.get(watchKey(watch)) === watch;
  const endWatch = (watch: SlotWatch) => {
    if (isCurrentWatch(watch)) watches.delete(watchKey(watch));
  };

  /**
   * Looks for what became of a leaf, whatever its pool is doing, and ends the watch once somebody
   * can say. Whoever fences the leaf again after that starts a new watch.
   */
  const lookAtSlot = Effect.fn("SlotPoolService.lookAtSlot")(
    function* (watch: SlotWatch) {
      const before = yield* readSlot(watch);
      // This can wait on another computer, so it must not hold up the pool.
      const inspected =
        before === undefined || before.slot.state === "QUARANTINED"
          ? undefined
          : yield* launcher.inspectSlot(before.snapshot.pool, before.slot);
      yield* poolLocks.withLock(
        watch.poolId,
        Effect.gen(function* () {
          const wasUnknown = (yield* readSlot(watch))?.slot.state === "UNKNOWN";
          const settled =
            before === undefined ||
            inspected === undefined ||
            (yield* applyInspectionUnlocked(before.slot, inspected));
          const after = yield* readSlot(watch);
          if (after?.slot.state !== "UNKNOWN") {
            if (settled) endWatch(watch);
          } else if (!wasUnknown) {
            yield* emitWake(slotNotice("slot_unknown", after.snapshot, after.slot));
          }
        }),
      );
    },
    (effect, watch) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Slot pool look at a slot failed", { ...slotRef(watch), cause }),
        ),
      ),
  );

  const finishWatchUnlocked = Effect.fnUntraced(function* (watch: SlotWatch) {
    if (!isCurrentWatch(watch)) return;
    let found = yield* readSlot(watch);
    if (found === undefined || found.slot.state === "QUARANTINED") return;
    if (found.slot.state !== "UNKNOWN") {
      // The last look may have attached a running task but missed its ending. Retry the local
      // read once before giving up the watch. An unreadable task still needs a way out.
      if (!(yield* settleIfEndedUnlocked(watch))) {
        yield* markUnknownUnlocked(
          found.slot,
          "Could not read the saved task after the final inspection.",
          found.slot.lastEvidenceAt,
        );
      }
      const { pool } = found.snapshot;
      found = yield* readSlot(watch);
      if (found === undefined && pool.state === "active") yield* scheduleRefill(pool.poolId);
      if (found?.slot.state !== "UNKNOWN") return;
    }
    const { snapshot, slot } = found;
    const now = yield* formatNowIso;
    yield* store.applySlotTransition({
      poolId: slot.poolId,
      slotIndex: slot.slotIndex,
      expectedGeneration: slot.generation,
      nextSlotState: "QUARANTINED",
      events: [
        {
          slotIndex: slot.slotIndex,
          generation: slot.generation,
          kind: "quarantined",
          taskId: slot.taskId,
          childThreadId: slot.childThreadId,
          error: slot.lastError,
          occurredAt: now,
        },
      ],
      now,
    });
    yield* emitWake(slotNotice("slot_quarantined", snapshot, { ...slot, updatedAt: now }));
  });

  /**
   * Looks at one pool's slots together until each is settled, then leaves the rest to a person. A
   * slot that is already watched keeps that watch: starting over would put off the last look.
   */
  const watchSlots = (poolId: SlotPoolId, refs: ReadonlyArray<SlotRef>): Effect.Effect<void> =>
    Effect.suspend(() => {
      let open = refs
        .filter((ref) => !watches.has(watchKey(ref)))
        .map((ref): SlotWatch => ({ ...slotRef(ref), looks: 0 }));
      if (open.length === 0) return Effect.void;
      for (const watch of open) watches.set(watchKey(watch), watch);
      return Effect.gen(function* () {
        for (const delay of LOOK_DELAYS) {
          yield* Effect.sleep(delay);
          open = open.filter(isCurrentWatch);
          yield* Effect.forEach(open, lookAtSlot, { concurrency: "unbounded", discard: true });
          open = open.filter(isCurrentWatch);
          for (const watch of open) watch.looks += 1;
          // Unknown slots count only now, so one that this round settled can't pause the pool.
          yield* poolLocks
            .withLock(
              poolId,
              Effect.gen(function* () {
                if (open.length > 0) {
                  yield* maybeTripUnknownBreakerUnlocked(poolId, yield* formatNowIso);
                }
                yield* scheduleRefill(poolId);
              }),
            )
            .pipe(Effect.ignore({ log: true }));
          if (open.length === 0) return;
        }
        yield* Effect.forEach(
          open,
          (watch) =>
            poolLocks
              .withLock(
                poolId,
                finishWatchUnlocked(watch).pipe(Effect.andThen(Effect.sync(() => endWatch(watch)))),
              )
              .pipe(
                Effect.tapCause((cause) =>
                  Effect.logWarning("Slot pool could not finish watching a slot", {
                    ...slotRef(watch),
                    cause,
                  }),
                ),
                // For a day. A restart of the server starts over.
                Effect.retry({ schedule: Schedule.spaced("5 minutes"), times: 288 }),
              ),
          { concurrency: "unbounded", discard: true },
        );
      }).pipe(
        Effect.ensuring(Effect.sync(() => open.forEach(endWatch))),
        Effect.forkIn(serviceScope),
        Effect.asVoid,
      );
    });

  const watchSlot = (ref: SlotRef) => watchSlots(ref.poolId, [ref]);

  const applyLaunchOutcomeUnlocked = Effect.fnUntraced(function* (input: {
    readonly pool: SlotPoolRecord;
    readonly claimed: SlotPoolSlotRecord;
    readonly outcome: SlotLaunchOutcome;
    readonly now: IsoDateTime;
  }) {
    const { pool, claimed, outcome, now } = input;
    if (
      outcome.kind === "unknown" ||
      (outcome.kind === "accepted" && outcome.liveness === "unknown")
    ) {
      yield* markUnknownUnlocked(
        {
          ...claimed,
          taskId: outcome.taskId ?? null,
          childThreadId: outcome.childThreadId ?? null,
          childRunId: outcome.childRunId ?? null,
        },
        outcome.error ??
          "Delegated leaf launch returned without verified live run evidence (unknown liveness).",
        outcome.lastEvidenceAt ?? null,
      );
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

    // Accepted launch: map observed liveness to slot state. Whether it already ended is read next.
    const nextSlotState = slotStateForLiveness(
      outcome.liveness === "needs_input" || outcome.liveness === "active"
        ? outcome.liveness
        : "starting",
    );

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

  /**
   * Launches a leaf in a slot, unless the slot is taken by now. The caller can't interrupt this: one
   * that hangs up halfway would leave the slot launching for good.
   */
  const launchInSlotUnlocked = Effect.fnUntraced(function* (
    pool: SlotPoolRecord,
    slotIndex: number,
  ) {
    const { poolId } = pool;
    const claimed = yield* store.claimEmptySlot({ poolId, slotIndex, now: yield* formatNowIso });
    if (claimed === null) return;
    const { generation } = claimed;
    const { template } = pool.storedTemplate;
    yield* Effect.gen(function* () {
      const outcome = yield* launcher.launchSlot({
        pool,
        slotIndex,
        generation,
        clientRequestId:
          claimed.clientRequestId ?? slotPoolClientRequestId(poolId, slotIndex, generation),
        prompt: renderSlotPrompt(template.task, { poolId, slotIndex, generation }),
        title: renderSlotTitle(template.title, { poolId, slotIndex, generation }),
      });
      yield* applyLaunchOutcomeUnlocked({ pool, claimed, outcome, now: yield* formatNowIso });
      // One failed read must not pause a pool whose leaf has just started. The first look decides.
      if (!(yield* settleIfEndedUnlocked(claimed))) yield* watchSlot(claimed);
      yield* followUnknownUnlocked(claimed);
    }).pipe(
      // The leaf may be running without its slot knowing, so go and look.
      Effect.tapCause(() => watchSlot(claimed)),
    );
  }, Effect.uninterruptible);

  const reconcilePoolUnlocked = Effect.fn("SlotPoolService.reconcilePoolUnlocked")(
    function* (poolId: SlotPoolId) {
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
        if (candidate === undefined) {
          // Nothing else will come back for slots that emptied again within this pass.
          yield* scheduleRefill(poolId);
          return;
        }
        attemptedSlots.add(candidate.slotIndex);

        const nextGeneration = candidate.generation + 1;
        const clientRequestId = slotPoolClientRequestId(
          poolId,
          candidate.slotIndex,
          nextGeneration,
        );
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

        yield* launchInSlotUnlocked(snapshot.pool, candidate.slotIndex);
      }
    },
    (effect, poolId) =>
      effect.pipe(
        // The caller hung up or the store failed, and nothing else would come back for the slots
        // that are still empty.
        Effect.onError(() => scheduleRefill(poolId)),
      ),
  );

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
    // Also when it was saved before: that call may have been cut off before it launched anything.
    yield* poolLocks.withLock(
      resolvedPoolId,
      reconcilePoolUnlocked(resolvedPoolId).pipe(Effect.mapError(mapStoreError)),
    );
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
      const { slotIndex, generation } = input;
      const releasing = input.releaseQuarantined === true;
      if (!releasing && (slotIndex !== undefined || generation !== undefined)) {
        return yield* failure(
          "invalid_request",
          "slotIndex and generation only work with releaseQuarantined.",
        );
      }
      return yield* poolLocks.withLock(
        input.poolId,
        Effect.gen(function* () {
          const snapshot =
            (yield* store.getPool(input.poolId).pipe(Effect.mapError(mapStoreError))) ?? initial;
          const pool = snapshot.pool;
          // Slots quarantined, and breakers tripped, since the first call are not its business.
          if (carriedOut.some((request) => Equal.equals(request, input))) {
            return buildPoolStatusResult(snapshot, holdStatusByPool.get(pool.poolId));
          }
          const onlyReleases =
            releasing &&
            input.targetN === undefined &&
            input.ceilingC === undefined &&
            input.maxUnknown === undefined &&
            input.circuitBreakerThreshold === undefined &&
            input.resumeBreaker === undefined;
          if (pool.state === "drained" || (pool.state === "draining" && !onlyReleases)) {
            return yield* failure(
              "invalid_request",
              `Slot pool '${pool.poolId}' is ${pool.state} and cannot be resized or resumed.`,
            );
          }

          // The leaf that was checked, and no later one: a request can arrive twice, or late.
          let release: { readonly slotIndex: number; readonly generation: number } | undefined;
          if (releasing) {
            if (slotIndex === undefined || generation === undefined) {
              const waiting = snapshot.slots
                .filter(({ state }) => state === "QUARANTINED")
                .map((slot) => `slot ${slot.slotIndex} generation ${slot.generation}`);
              return yield* failure(
                "invalid_request",
                `releaseQuarantined needs the slotIndex and the generation of the leaf you checked, so nothing was freed. QUARANTINED now: ${waiting.join(", ") || "none"}.`,
              );
            }
            const slot = snapshot.slots.find((candidate) => candidate.slotIndex === slotIndex);
            if (slot?.state !== "QUARANTINED" || slot.generation !== generation) {
              const now =
                slot === undefined
                  ? "does not exist"
                  : slot.state === "QUARANTINED"
                    ? `now holds generation ${slot.generation}, not ${generation}`
                    : `is ${slot.state}, not QUARANTINED`;
              return yield* failure(
                "invalid_request",
                `Slot ${slotIndex} of pool '${pool.poolId}' ${now}, so nothing was freed.`,
              );
            }
            release = { slotIndex, generation };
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

          // A draining pool gets here only to free a slot.
          const drains =
            pool.state === "draining" &&
            isPoolFullyDrained({ ...counts, quarantined: counts.quarantined - 1 });
          const now = yield* formatNowIso;
          const updated = yield* store
            .updatePool({
              poolId: pool.poolId,
              ...(drains ? { state: "drained" as const } : {}),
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
              ...(release === undefined ? {} : { releaseQuarantined: release }),
              now,
            })
            .pipe(Effect.mapError(mapStoreError));

          if (updated === null) {
            return yield* failure("invalid_request", `Slot pool '${pool.poolId}' was not found.`);
          }
          if (input.clientRequestId !== undefined) carriedOut.push(input);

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
    let freed = false;
    // The leaf won't say again that it ended, whatever state its slot is in.
    yield* untilStored(
      "save of a leaf's ending",
      poolLocks.withLock(
        input.poolId,
        Effect.gen(function* () {
          const found = yield* readSlot(input);
          if (found === undefined) return;
          const now = yield* formatNowIso;
          const { applied, shouldRefill } = yield* applyTerminalOutcomeUnlocked({
            ...found,
            status: input.status,
            error: input.error ?? null,
            lastEvidenceAt: input.lastEvidenceAt ?? now,
            now,
          });
          freed = applied;
          if (applied && shouldRefill) {
            yield* reconcilePoolUnlocked(input.poolId);
          }
        }),
      ),
    );
    return freed;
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
        const slot = (yield* readSlot(input))?.slot;
        if (slot === undefined || slot.state === "UNKNOWN" || slot.state === "QUARANTINED") {
          return false;
        }
        const evidenceAt = input.lastEvidenceAt ?? slot.lastEvidenceAt;
        if (!(yield* markUnknownUnlocked(slot, input.error, evidenceAt))) return false;
        yield* followUnknownUnlocked(slot);
        // Refill another vacant slot if headroom allows (live + unknown < ceilingC).
        yield* reconcilePoolUnlocked(input.poolId);
        return true;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Slot pool unknown transition failed", {
            ...slotRef(input),
            cause,
          }).pipe(Effect.andThen(watchSlot(input)), Effect.as(false)),
        ),
      ),
    );
  });

  const stopPoolUnlocked = Effect.fnUntraced(function* (poolId: SlotPoolId) {
    const fresh = yield* store.getPool(poolId);
    if (fresh === null || fresh.pool.state === "drained") return;
    yield* cancelRetryTimer(poolId);
    holdStatusByPool.delete(poolId);
    const counts = computeSlotPoolCounts(fresh.pool, fresh.slots);
    const now = yield* formatNowIso;
    yield* store.updatePool({
      poolId,
      state: isPoolFullyDrained(counts) ? "drained" : "draining",
      now,
    });
  });

  const onParentThreadStopped: SlotPoolService["Service"]["onParentThreadStopped"] = Effect.fn(
    "SlotPoolService.onParentThreadStopped",
  )(function* (parentThreadId, stoppedAt) {
    const stop = ({ pool: { poolId } }: SlotPoolSnapshot) =>
      poolLocks.withLock(poolId, stopPoolUnlocked(poolId));
    yield* untilStored(
      "stop of a parent's pools",
      store.listPoolsByParentThread(parentThreadId).pipe(
        // This may only succeed a while later, when the parent is back and has started a new pool.
        Effect.map((pools) => pools.filter(({ pool }) => pool.createdAt <= stoppedAt)),
        Effect.flatMap(Effect.forEach((pool) => untilStored("stop", stop(pool)))),
      ),
    );
  });

  const recoverPools: SlotPoolService["Service"]["recoverPools"] = Effect.fn(
    "SlotPoolService.recoverPools",
  )(function* () {
    const recover = (initial: SlotPoolSnapshot) =>
      poolLocks.withLock(
        initial.pool.poolId,
        Effect.gen(function* () {
          // Its parent may have been archived while nobody was listening.
          const parentStopped = yield* Effect.exit(
            launcher.isThreadStopped(initial.pool.parentThreadId),
          );
          if (Exit.isSuccess(parentStopped) && parentStopped.value) {
            yield* stopPoolUnlocked(initial.pool.poolId);
          }
          const snapshot = yield* store.getPool(initial.pool.poolId);
          if (snapshot === null || snapshot.pool.state === "drained") return;
          const unsettled: Array<SlotRef> = [];
          for (const slot of snapshot.slots) {
            if (slot.state === "EMPTY") continue;
            const inspected = yield* launcher.inspectSlot(snapshot.pool, slot);
            const settled = yield* applyInspectionUnlocked(slot, inspected);
            if (!settled || (yield* readSlot(slot))?.slot.state === "UNKNOWN") unsettled.push(slot);
            else watches.delete(watchKey(slot));
          }
          yield* watchSlots(snapshot.pool.poolId, unsettled);
          const afterInspect = yield* store.getPool(snapshot.pool.poolId);
          const unknown = afterInspect?.slots.filter(({ state }) => state === "UNKNOWN") ?? [];
          // Said again in case the server stopped before these arrived.
          for (const slot of afterInspect?.slots ?? []) {
            if (afterInspect !== null && slot.state === "QUARANTINED") {
              yield* emitWake(slotNotice("slot_quarantined", afterInspect, slot));
            }
          }
          if (afterInspect?.pool.state === "paused_breaker") {
            const { pool, slots } = afterInspect;
            const counts = computeSlotPoolCounts(pool, slots);
            yield* emitWake(
              breakerNotice(pool, pool.breakerTripCount, pool.breakerReason ?? "", counts),
            );
          }
          // Starts no leaf for a parent that may be gone. This is tried again until it can be read.
          if (Exit.isFailure(parentStopped)) return yield* parentStopped;
          if (afterInspect !== null && afterInspect.pool.state === "active") {
            // Links may still be coming up, so a leaf that can't be reached yet neither pauses the
            // pool, wakes the parent nor gets a stand-in. The first look after this decides.
            if (unknown.some((slot) => !watches.get(watchKey(slot))?.looks)) return;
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
        }),
      );
    yield* untilStored(
      "startup recovery",
      store
        .listNonDrainedPools()
        .pipe(
          Effect.flatMap(
            Effect.forEach((pool) => untilStored("recovery of a pool", recover(pool))),
          ),
        ),
    );
  });

  // Runs for every domain event; returns immediately on non-matching events via indexed lookup.
  const handleDomainEvent: SlotPoolService["Service"]["handleDomainEvent"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "subagent.updated") {
        const task = event.payload;
        if (task.origin !== "app_owned") return;
        const ending = leafEnding(task);
        if (ending.kind !== "open") {
          yield* untilStored(
            "search for the slot of a leaf that ended",
            Effect.gen(function* () {
              const slot = (yield* store.findSlotByTaskId(task.id))?.slot;
              if (slot === undefined) return;
              if (ending.kind === "ended")
                yield* onSlotTaskTerminal({ ...ending, ...slotRef(slot) });
              else yield* onSlotUnknown({ ...ending, ...slotRef(slot) });
            }),
          );
          return;
        }
        const found = yield* store.findSlotByTaskId(task.id).pipe(Effect.orElseSucceed(() => null));
        if (found === null) return;
        const { slot } = found;
        if (task.status === "running" && slot.state === "LAUNCHING") {
          yield* onSlotTaskLive({
            ...slotRef(slot),
            lastEvidenceAt: toIsoOrNull(task.completedAt ?? task.updatedAt ?? task.startedAt),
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
        yield* onParentThreadStopped(
          event.threadId,
          DateTime.formatIso(event.occurredAt) as IsoDateTime,
        );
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
