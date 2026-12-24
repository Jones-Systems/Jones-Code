import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import { bootWorkerStarted } from "../composition/BootWorkers.ts";
import { waitsForCheckoutHold } from "./QueueHold.ts";
import {
  HeldQueueExpiryCancel,
  heldQueueExpiryCommandId,
  heldSinceMs,
  isExpiredAutomaticHold,
  readHeldQueuedRuns,
  staleHeldQueueExpiry,
} from "./HeldQueueExpiryPrecondition.ts";

/** Hours a held automatic message waits before the sweep cancels it. */
const HELD_QUEUE_EXPIRY_HOURS_ENV = "T3CODE_HELD_QUEUE_EXPIRY_HOURS";
export const DEFAULT_HELD_QUEUE_EXPIRY_HOURS = 24;
const HELD_QUEUE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

const HOUR_MS = 60 * 60 * 1000;

export function heldQueueExpiryMs(configured: string | undefined): number {
  const hours = configured === undefined || configured.trim() === "" ? NaN : Number(configured);
  return (Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_HELD_QUEUE_EXPIRY_HOURS) * HOUR_MS;
}

export interface HeldQueueExpiryResult {
  readonly cancelled: ReadonlyArray<{
    readonly runId: string;
    readonly threadId: string;
    readonly reason: string | null;
    readonly heldHours: number;
  }>;
  /** Runs resumed, held again or otherwise no longer expired when their cancel would commit. */
  readonly kept: number;
  readonly failed: number;
}

/**
 * Cancels held automatic messages older than `expiryMs` through `queued-run.cancel`, as a
 * person's cancel does. Each cancel commits only while the run keeps the expired hold the sweep
 * read, so a resume or newer hold in between keeps the run. Work waiting for a missing checkout
 * never expires: the owner was asked about it and nothing else would report the loss.
 */
export const sweepHeldQueue = Effect.fn("HeldQueueExpiry.sweep")(function* (options: {
  readonly expiryMs: number;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sql = yield* SqlClient.SqlClient;
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const expired = (yield* readHeldQueuedRuns(sql)).filter(
    (run) =>
      !waitsForCheckoutHold(run.hold) && isExpiredAutomaticHold(run, nowMs, options.expiryMs),
  );
  const cancelled: Array<HeldQueueExpiryResult["cancelled"][number]> = [];
  let kept = 0;
  let failed = 0;
  for (const row of expired) {
    const commandId = heldQueueExpiryCommandId(row.run_id);
    const threadId = ThreadId.make(row.thread_id);
    const runId = RunId.make(row.run_id);
    const outcome = yield* orchestrator
      .dispatch({ type: "queued-run.cancel", commandId, threadId, runId })
      .pipe(
        Effect.provideService(HeldQueueExpiryCancel, {
          commandId,
          threadId,
          runId,
          hold: row.hold,
          expiryMs: options.expiryMs,
        }),
        Effect.as("cancelled" as const),
        Effect.catch((error) => {
          const stale = staleHeldQueueExpiry(error);
          return stale === undefined
            ? Effect.fail(error)
            : Effect.logInfo("jones.held-queue-expiry.kept", {
                runId: row.run_id,
                threadId: row.thread_id,
                reason: stale.message,
              }).pipe(Effect.as("kept" as const));
        }),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("jones.held-queue-expiry.cancel-failed", {
                runId: row.run_id,
                threadId: row.thread_id,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as("failed" as const)),
        ),
      );
    if (outcome === "kept") {
      kept += 1;
      continue;
    }
    if (outcome === "failed") {
      failed += 1;
      continue;
    }
    cancelled.push({
      runId: row.run_id,
      threadId: row.thread_id,
      reason: row.hold?.reason ?? null,
      heldHours: Math.floor((nowMs - heldSinceMs(row)) / HOUR_MS),
    });
  }
  if (cancelled.length > 0 || kept > 0 || failed > 0) {
    yield* Effect.logInfo("jones.held-queue-expiry.cancelled", {
      count: cancelled.length,
      kept,
      failed,
      expiryHours: options.expiryMs / HOUR_MS,
      runs: cancelled,
    });
  }
  return { cancelled, kept, failed } satisfies HeldQueueExpiryResult;
});

/**
 * Runs the sweep once the scheduler admits work after startup recovery, then at most hourly.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* bootWorkerStarted("held-queue-expiry");
    const scheduler = yield* Scheduler.Scheduler;
    // oxlint-disable-next-line effecttsgo/process-env-in-effect -- legacy Jones code reads the host environment directly
    const expiryMs = heldQueueExpiryMs(process.env[HELD_QUEUE_EXPIRY_HOURS_ENV]);
    let lastSweepMs: number | undefined;
    const due = Effect.gen(function* () {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (lastSweepMs !== undefined && nowMs - lastSweepMs < HELD_QUEUE_SWEEP_INTERVAL_MS) return;
      lastSweepMs = nowMs;
      yield* sweepHeldQueue({ expiryMs });
    });
    yield* scheduler.register("jones-held-queue-expiry", due);
  }),
);
