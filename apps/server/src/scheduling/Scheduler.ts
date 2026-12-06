import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import {
  CurrentScheduleScan,
  makeScheduleScanClock,
  type ScheduleScan,
} from "../jones/scheduledTasks/dispatchTelemetry.ts";
import { detectClockJump, makeSourceHealth } from "../jones/scheduledTasks/schedulerHealth.ts";

type ScanTrigger = ScheduleScan["scanTrigger"];

export class Scheduler extends Context.Service<
  Scheduler,
  {
    readonly register: <E, R>(
      name: string,
      runDueWork: Effect.Effect<void, E, R>,
    ) => Effect.Effect<void, never, R | Scope.Scope>;
  }
>()("t3/scheduling/Scheduler") {}

const TICK_INTERVAL_MS = 5_000;

const make = Effect.gen(function* () {
  const sources = yield* Ref.make(new Map<symbol, (trigger: ScanTrigger) => Effect.Effect<void>>());
  const register: Scheduler["Service"]["register"] = Effect.fnUntraced(function* <E, R>(
    name: string,
    runDueWork: Effect.Effect<void, E, R>,
  ) {
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<R>();
    const permit = yield* Semaphore.make(1);
    const scan = makeScheduleScanClock();
    const health = makeSourceHealth(name);
    const run = (trigger: ScanTrigger) =>
      scan(trigger).pipe(
        Effect.flatMap((value) => Effect.provideService(runDueWork, CurrentScheduleScan, value)),
        withoutParentSpan,
        Effect.provideContext(context),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("Scheduler source failed", { source: name, cause }),
        ),
        health.holding,
        permit.withPermitsIfAvailable(1),
        Effect.flatMap(Option.match({ onNone: () => health.dropped, onSome: () => Effect.void })),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    const id = Symbol(name);
    yield* Effect.acquireRelease(
      Ref.update(sources, (current) => new Map(current).set(id, run)),
      () =>
        Ref.update(sources, (current) => {
          const next = new Map(current);
          next.delete(id);
          return next;
        }),
    );
    // Due work waits for startup recovery, which would cancel runs it started.
    yield* forkParked(run("startup"));
  });
  const tick = (trigger: ScanTrigger) =>
    Ref.get(sources).pipe(
      Effect.flatMap((current) =>
        Effect.forEach(current.values(), (run) => run(trigger), { discard: true }),
      ),
    );
  // A suspend or clock change shows as wall time beyond the sleep; due work is then scanned at once.
  const sleepThenTick = Effect.gen(function* () {
    const sleptFromMs = yield* Clock.currentTimeMillis;
    yield* Effect.sleep(Duration.millis(TICK_INTERVAL_MS));
    const jump = detectClockJump(sleptFromMs, yield* Clock.currentTimeMillis, TICK_INTERVAL_MS);
    if (jump !== undefined) yield* Effect.logWarning("scheduler.clock-jump", jump);
    yield* tick(jump === undefined ? "periodic" : "clock-jump");
  });
  yield* forkParked(sleepThenTick.pipe(Effect.forever));
  return Scheduler.of({ register });
});

export const layer = Layer.effect(Scheduler, make);
