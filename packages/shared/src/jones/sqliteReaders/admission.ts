// oxlint-disable-next-line effecttsgo/node-builtin-import -- The callback boundary owns real-time admission and retirement deadlines independently of caller interruption and the Effect test clock.
import * as NodeTimers from "node:timers";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as References from "effect/References";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import type { Connection } from "effect/sql/SqlConnection";
import { SqlError, classifySqliteError } from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";

import type { SqliteReadPriority } from "../sqliteReadPriority.ts";
import type { SqliteReaderObservation, SqliteReaderPoolOptions } from "../sqliteReaderContracts.ts";
import { SqliteReaderAdmissionError } from "./admissionFailure.ts";

const admissionError = (reason: SqliteReaderAdmissionError["reason"]) =>
  new SqlError({
    reason: classifySqliteError(new SqliteReaderAdmissionError({ reason }), {
      message: "SQLite reader admission failed",
      operation: "acquire",
    }),
  });

export interface ReaderSlot {
  /** Only an already-ready, non-retiring generation; cold startup stays scoped below. */
  readonly readyConnection?: () => Connection | undefined;
  readonly acquire: Effect.Effect<Connection | undefined>;
  readonly generation: () => number;
  readonly available?: () => boolean;
  readonly retire: (reason: string) => Effect.Effect<void>;
  /** False keeps the slot quarantined: a failed termination is not an exit. */
  readonly settled: Effect.Effect<boolean>;
}

export interface ReaderLease {
  readonly slotId: number;
  readonly generation: number;
  readonly connection: Connection;
}

type CheckpointState = {
  readonly generation: number;
  readonly state: "open" | "pressure" | "truncate" | "uncertain" | "restored";
};

type CheckpointProgress = {
  readonly logFrames: number | null;
  readonly checkpointedFrames: number | null;
  readonly frameLimitReached: boolean | null;
  readonly lastWriterSizeLimitExceeded: boolean | null;
  readonly checkPending: boolean;
  readonly truncatePending: boolean;
  readonly truncateAcknowledged: boolean;
};

/** Synchronous publication prevents admission between checkpoint evidence and its effect. */
export const makeCheckpointReaderAdmission = () => {
  let generation = -1;
  let state: CheckpointState["state"] = "open";
  let progress: (() => CheckpointProgress) | undefined;
  const listeners = new Set<() => void>();
  let released = () => {};
  const updateUnsafe = (next: CheckpointState) => {
    if (next.generation < generation) return;
    generation = next.generation;
    state = next.state;
    for (const listener of listeners) listener();
  };
  return {
    isOpen: () => state === "open" || state === "restored",
    state: () => state,
    onSnapshot: (read: () => CheckpointProgress) => {
      progress = read;
    },
    snapshot: () => ({
      state,
      generation: generation < 0 ? null : generation,
      progress: progress?.() ?? null,
    }),
    updateUnsafe,
    update: (next: CheckpointState) => Effect.sync(() => updateUnsafe(next)),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onReaderReleased: (callback: () => void) => {
      released = callback;
    },
    readerReleased: () => Effect.sync(() => released()),
  };
};

export type CheckpointReaderAdmission = ReturnType<typeof makeCheckpointReaderAdmission>;

export const makeReaderPool = Effect.fnUntraced(function* (
  options: SqliteReaderPoolOptions,
  slots: ReadonlyArray<ReaderSlot>,
  checkpoint: CheckpointReaderAdmission,
) {
  if (slots.length !== options.size || (options.size !== 2 && options.size !== 3)) {
    return yield* Effect.die(new Error("SQLite reader pool requires exactly two or three slots"));
  }
  const limits = [
    options.interactiveQueueCapacity,
    options.backgroundQueueCapacity,
    options.interactiveQueueTimeoutMs,
    options.backgroundQueueTimeoutMs,
    options.leaseWatchdogMs,
  ];
  if (limits.some((limit) => !Number.isSafeInteger(limit) || limit <= 0)) {
    return yield* Effect.die(new Error("SQLite reader admission limits must be positive integers"));
  }
  const clock = yield* Clock.Clock;
  const now = () => Number(clock.monotonicTimeNanosUnsafe()) / 1e6;
  const observe = (event: SqliteReaderObservation) => {
    try {
      options.observe?.(event);
    } catch {}
  };
  type Waiter = {
    readonly owner: Fiber.Fiber<unknown, unknown>;
    readonly priority: SqliteReadPriority;
    readonly start: number;
    readonly deadline: number;
    checkpointStart: number | undefined;
    checkpointMs: number;
    readonly resume: (slot: number | SqlError) => void;
    timer: ReturnType<typeof NodeTimers.setTimeout> | undefined;
    done: boolean;
  };
  const queues: Record<SqliteReadPriority, Array<Waiter>> = { interactive: [], background: [] };
  const occupied = slots.map(() => false);
  type Phase = "idle" | "starting" | "leased" | "draining" | "retiring" | "quarantined";
  const lifecycle = slots.map(() => ({ phase: "idle" as Phase, since: now() }));
  const mark = (slot: number, phase: Phase) => {
    lifecycle[slot]!.phase = phase;
    lifecycle[slot]!.since = now();
  };
  let checkpointState = checkpoint.state();
  let checkpointSince = now();
  let closed = false;
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  // One record per closed-gate episode: the history that shows how often and how long reads wait.
  type GateEpisode = {
    readonly start: number;
    readonly startProgress: ReturnType<CheckpointReaderAdmission["snapshot"]>["progress"];
    state: CheckpointState["state"];
    since: number;
    readonly heldMs: Record<"pressure" | "truncate" | "uncertain", number>;
    truncateAttempts: number;
    pressureLaneAdmissions: number;
    readonly timeouts: Record<SqliteReadPriority, number>;
    readonly peakQueued: Record<SqliteReadPriority, number>;
  };
  let episode: GateEpisode | undefined;
  let shortEpisodes = 0;
  // Pressure means the log reached its limit while copying catches up. Writes are held, so a
  // read that starts now sees the final frame and cannot hold back that copy. Until the final
  // reset is first tried, the reserved slot keeps taking interactive reads; background reads
  // and shared slots stay held. After a reset attempt everything waits, so reads cannot starve it.
  const pressureLane = () =>
    episode !== undefined && episode.truncateAttempts === 0 && checkpoint.state() === "pressure";
  const heldByCheckpoint = (priority: SqliteReadPriority) =>
    !checkpoint.isOpen() && !(priority === "interactive" && pressureLane());
  const depth = () => queues.interactive.length + queues.background.length;
  const notePeak = () => {
    if (episode === undefined) return;
    for (const priority of ["interactive", "background"] as const) {
      episode.peakQueued[priority] = Math.max(
        episode.peakQueued[priority],
        queues[priority].length,
      );
    }
  };
  const reportEpisode = (ended: GateEpisode, time: number) => {
    const durationMs = Math.round(time - ended.start);
    const timeouts = ended.timeouts.interactive + ended.timeouts.background;
    if (durationMs < 100 && timeouts === 0) {
      shortEpisodes++;
      return;
    }
    const fields = {
      durationMs,
      pressureMs: Math.round(ended.heldMs.pressure),
      truncateMs: Math.round(ended.heldMs.truncate),
      uncertainMs: Math.round(ended.heldMs.uncertain),
      truncateAttempts: ended.truncateAttempts,
      pressureLaneAdmissions: ended.pressureLaneAdmissions,
      timeouts: { ...ended.timeouts },
      peakQueued: { ...ended.peakQueued },
      atClose: ended.startProgress,
      shortEpisodesSinceLastReport: shortEpisodes,
    };
    shortEpisodes = 0;
    try {
      runSync(
        durationMs >= 1000 || timeouts > 0
          ? Effect.logWarning("SQLite reader admission was held for a checkpoint", fields)
          : Effect.logInfo("SQLite reader admission was held for a checkpoint", fields),
      );
    } catch {
      // Diagnostics must not change admission.
    }
  };
  const trackEpisode = (time: number) => {
    const state = checkpoint.state();
    const open = checkpoint.isOpen();
    if (episode === undefined) {
      if (open) return;
      let startProgress: GateEpisode["startProgress"] = null;
      try {
        startProgress = checkpoint.snapshot().progress;
      } catch {}
      episode = {
        start: time,
        startProgress,
        state,
        since: time,
        heldMs: { pressure: 0, truncate: 0, uncertain: 0 },
        truncateAttempts: state === "truncate" ? 1 : 0,
        pressureLaneAdmissions: 0,
        timeouts: { interactive: 0, background: 0 },
        peakQueued: { interactive: 0, background: 0 },
      };
      notePeak();
      return;
    }
    const previous = episode.state;
    if (previous === "pressure" || previous === "truncate" || previous === "uncertain") {
      episode.heldMs[previous] += time - episode.since;
    }
    if (state === "truncate" && previous !== "truncate") episode.truncateAttempts++;
    episode.state = state;
    episode.since = time;
    if (open) {
      const ended = episode;
      episode = undefined;
      reportEpisode(ended, time);
    }
  };
  const unlink = (waiter: Waiter) => {
    const queue = queues[waiter.priority];
    const index = queue.indexOf(waiter);
    if (index !== -1) queue.splice(index, 1);
    NodeTimers.clearTimeout(waiter.timer);
  };
  const annotateTimeout = (
    waiter: Waiter,
    time: number,
    reason: "queue-timeout" | "checkpoint-held",
  ) => {
    try {
      const owner = waiter.owner;
      if (
        !owner.getRef(References.TracerEnabled) ||
        !owner.getRef(Statement.SpanPropagationEnabled)
      )
        return;
      const span = Context.getOrUndefined(owner.context, Tracer.ParentSpan);
      if (span?._tag !== "Span") return;
      span.attribute("db.reader.admission_timeout", {
        reason,
        priority: waiter.priority,
        waitMs: time - waiter.start,
        checkpointHeldMs:
          waiter.checkpointMs +
          (waiter.checkpointStart === undefined ? 0 : time - waiter.checkpointStart),
        remainingInteractive: queues.interactive.length,
        remainingBackground: queues.background.length,
        checkpoint: { ...checkpoint.snapshot(), ageMs: time - checkpointSince },
        slots: slots.map((slot, id) => ({
          id,
          generation: slot.generation(),
          occupied: occupied[id],
          available: !occupied[id] && (slot.available?.() ?? true),
          phase: lifecycle[id]!.phase,
          ageMs: time - lifecycle[id]!.since,
        })),
      });
    } catch {
      // Diagnostic failures must not strand this waiter or change its admission error.
    }
  };
  const expire = (waiter: Waiter) => {
    if (waiter.done) return;
    waiter.done = true;
    unlink(waiter);
    const time = now();
    const reason = heldByCheckpoint(waiter.priority) ? "checkpoint-held" : "queue-timeout";
    if (episode !== undefined) episode.timeouts[waiter.priority]++;
    // Sample only at expiry, before observers can re-enter admission. Never read SQLite here.
    annotateTimeout(waiter, time, reason);
    observe({
      phase: "queue",
      priority: waiter.priority,
      slotId: -1,
      generation: 0,
      durationMs: time - waiter.start,
      outcome: "timeout",
      queueDepth: depth(),
    });
    waiter.resume(admissionError(reason));
  };
  const elect = (queue: Array<Waiter>) => {
    let waiter: Waiter | undefined;
    while ((waiter = queue.shift()) !== undefined) {
      if (now() >= waiter.deadline) expire(waiter);
      else return waiter;
    }
    return undefined;
  };
  const dispatch = () => {
    if (closed) return;
    const open = checkpoint.isOpen();
    const lane = !open && pressureLane();
    if (!open && !lane) return;
    // Reserve slot zero exclusively; shared slots always elect background first.
    for (let slot = 0; slot < (lane ? 1 : slots.length); slot++) {
      if (occupied[slot] || slots[slot]!.available?.() === false) continue;
      const waiter =
        slot === 0
          ? elect(queues.interactive)
          : (elect(queues.background) ?? elect(queues.interactive));
      if (waiter === undefined) continue;
      if (lane && episode !== undefined) episode.pressureLaneAdmissions++;
      occupied[slot] = true;
      mark(slot, "starting");
      waiter.done = true;
      NodeTimers.clearTimeout(waiter.timer);
      const labels = {
        priority: waiter.priority,
        slotId: slot,
        generation: slots[slot]!.generation(),
        outcome: "ok" as const,
        queueDepth: depth(),
      };
      // Publish ownership before an observer can synchronously close the caller scope.
      waiter.resume(slot);
      if (waiter.checkpointMs > 0) {
        observe({ ...labels, phase: "checkpoint", durationMs: waiter.checkpointMs });
      }
      observe({ ...labels, phase: "queue", durationMs: now() - waiter.start });
    }
    if (!open) return;
    for (const priority of ["interactive", "background"] as const) {
      const eligible = priority === "interactive" ? slots : slots.slice(1);
      const offset = priority === "interactive" ? 0 : 1;
      if (
        !eligible.every((slot, index) => !occupied[index + offset] && slot.available?.() === false)
      )
        continue;
      for (const waiter of queues[priority].splice(0)) {
        waiter.done = true;
        NodeTimers.clearTimeout(waiter.timer);
        waiter.resume(admissionError("reader-unavailable"));
      }
    }
  };
  const unsubscribe = checkpoint.subscribe(() => {
    const time = now();
    if (checkpointState !== checkpoint.state()) {
      checkpointState = checkpoint.state();
      checkpointSince = time;
    }
    trackEpisode(time);
    for (const queue of Object.values(queues)) {
      for (const waiter of queue) {
        const held = heldByCheckpoint(waiter.priority);
        if (!held && waiter.checkpointStart !== undefined) {
          waiter.checkpointMs += time - waiter.checkpointStart;
          waiter.checkpointStart = undefined;
        } else if (held && waiter.checkpointStart === undefined) {
          waiter.checkpointStart = time;
        }
      }
    }
    dispatch();
  });
  // A pool can open while a checkpoint already holds admission.
  trackEpisode(now());
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
      unsubscribe();
      for (const queue of Object.values(queues)) {
        for (const waiter of queue.splice(0)) {
          waiter.done = true;
          NodeTimers.clearTimeout(waiter.timer);
          waiter.resume(admissionError("reader-unavailable"));
        }
      }
    }),
  );

  const acquire = (priority: SqliteReadPriority, owner: Fiber.Fiber<unknown, unknown>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const start = now();
        let reserved: number | undefined;
        let active = true;
        let waiting: Waiter | undefined;
        const cancelWait = () => {
          if (waiting === undefined || waiting.done) return;
          waiting.done = true;
          unlink(waiting);
          observe({
            phase: "queue",
            priority,
            slotId: -1,
            generation: 0,
            durationMs: now() - start,
            outcome: "cancelled",
            queueDepth: depth(),
          });
          waiting.resume(admissionError("generation-retired"));
        };
        const wait = Effect.callback<number, SqlError>((resume) => {
          if (closed || !active) {
            resume(Effect.fail(admissionError("reader-unavailable")));
            return;
          }
          const capacity =
            priority === "interactive"
              ? options.interactiveQueueCapacity
              : options.backgroundQueueCapacity;
          if (queues[priority].length >= Math.min(64, capacity)) {
            resume(Effect.fail(admissionError("queue-full")));
            return;
          }
          const timeout =
            priority === "interactive"
              ? Math.min(10_000, options.interactiveQueueTimeoutMs)
              : Math.min(30_000, options.backgroundQueueTimeoutMs);
          const waiter: Waiter = {
            owner,
            priority,
            start,
            deadline: start + timeout,
            checkpointStart: heldByCheckpoint(priority) ? now() : undefined,
            checkpointMs: 0,
            timer: undefined,
            done: false,
            resume: (result) => {
              if (typeof result === "number") {
                reserved = result;
                resume(Effect.succeed(result));
              } else resume(Effect.fail(result));
            },
          };
          waiting = waiter;
          queues[priority].push(waiter);
          notePeak();
          // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- This queue-owned real-time deadline outlives caller masking and is cleared on election, cancellation or shutdown.
          waiter.timer = NodeTimers.setTimeout(() => expire(waiter), timeout);
          dispatch();
          return Effect.sync(cancelWait);
        });
        // Register ownership before restoring cancellation: an elected callback can be interrupted.
        const scope = yield* Scope.Scope;
        let watchdog: ReturnType<typeof NodeTimers.setTimeout> | undefined;
        let timedOut = false;
        const retired = yield* Deferred.make<void>();
        let starting: Fiber.Fiber<Connection | undefined> | undefined;
        const released = yield* Deferred.make<void>();
        let releasing = false;
        const runFork = Effect.runForkWith(yield* Effect.context<never>());
        const release = (exit: Exit.Exit<unknown, unknown>) =>
          Effect.uninterruptible(
            Effect.suspend(() => {
              if (releasing) return Deferred.await(released);
              // Cancellation can synchronously resume acquisition and re-enter this finalizer.
              releasing = true;
              active = false;
              if (reserved !== undefined) mark(reserved, timedOut ? "retiring" : "draining");
              cancelWait();
              return Deferred.complete(
                released,
                Effect.gen(function* () {
                  // Startup cancellation must drain before this slot can be elected again.
                  if (starting !== undefined) yield* Fiber.interrupt(starting);
                  if (reserved === undefined) return;
                  const slotId = reserved;
                  if (timedOut) yield* Deferred.await(retired);
                  const safe = yield* slots[slotId]!.settled;
                  NodeTimers.clearTimeout(watchdog);
                  observe({
                    phase: "lease",
                    priority,
                    slotId,
                    generation: slots[slotId]!.generation(),
                    durationMs: now() - start,
                    queueDepth: depth(),
                    outcome: timedOut
                      ? "timeout"
                      : !safe
                        ? "unavailable"
                        : Exit.hasInterrupts(exit)
                          ? "cancelled"
                          : Exit.isFailure(exit)
                            ? "failed"
                            : "ok",
                  });
                  if (safe) occupied[slotId] = false;
                  mark(slotId, safe ? "idle" : "quarantined");
                  yield* checkpoint.readerReleased();
                  dispatch();
                }).pipe(Effect.ensuring(Effect.sync(() => NodeTimers.clearTimeout(watchdog)))),
              ).pipe(Effect.andThen(Deferred.await(released)));
            }),
          );
        yield* Scope.addFinalizerExit(scope, release);
        return yield* Effect.gen(function* () {
          const slotId = yield* restore(wait);
          const slot = slots[slotId]!;
          if (!active) return yield* admissionError("generation-retired");
          const startup = now();
          let acquiredConnection = slot.readyConnection?.();
          if (acquiredConnection === undefined) {
            // Fork while masked and publish before joining so scope closure can cancel and drain it.
            starting = yield* Effect.forkChild(restore(slot.acquire));
            acquiredConnection = yield* restore(Fiber.join(starting));
          }
          const connection = acquiredConnection;
          observe({
            phase: "startup",
            priority,
            slotId,
            generation: slot.generation(),
            durationMs: now() - startup,
            outcome: connection === undefined ? "unavailable" : "ok",
            queueDepth: depth(),
          });
          if (connection === undefined) return yield* admissionError("reader-unavailable");
          if (!active) return yield* admissionError("generation-retired");
          mark(slotId, "leased");
          // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- A real-time watchdog must initiate native worker retirement even when its owner fiber is uninterruptible; release clears it.
          watchdog = NodeTimers.setTimeout(
            () => {
              timedOut = true;
              active = false;
              // Publish the barrier before retirement can synchronously close the borrower's scope.
              runFork(
                Deferred.complete(retired, slot.retire("SQLite reader lease watchdog expired")),
              );
              // Retirement proof returns capacity even if the owner cannot close its lease scope.
              runFork(release(Exit.void));
              owner.interruptUnsafe();
            },
            Math.min(60_000, options.leaseWatchdogMs),
          );
          const generation = slot.generation();
          const guard = <A, E>(
            execute: () => Effect.Effect<A, E>,
          ): Effect.Effect<A, E | SqlError> =>
            Effect.suspend((): Effect.Effect<A, E | SqlError> =>
              active && slot.generation() === generation
                ? execute()
                : Effect.fail(admissionError("generation-retired")),
            ).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true));
          const scopedConnection: Connection = {
            execute: (...args) => guard(() => connection.execute(...args)),
            executeRaw: (...args) => guard(() => connection.executeRaw(...args)),
            executeValues: (...args) => guard(() => connection.executeValues(...args)),
            executeValuesUnprepared: (...args) =>
              guard(() => connection.executeValuesUnprepared(...args)),
            executeUnprepared: (...args) => guard(() => connection.executeUnprepared(...args)),
            executeStream: (...args) =>
              Stream.unwrap(guard(() => Effect.succeed(connection.executeStream(...args)))),
          };
          return { slotId, generation, connection: scopedConnection } satisfies ReaderLease;
        }).pipe(Effect.onError((cause) => release(Exit.failCause(cause))));
      }).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true)),
    );
  return { acquire };
});
