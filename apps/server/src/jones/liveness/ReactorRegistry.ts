import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ObligationKind } from "@t3tools/contracts/jones/threadWait";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { forkParked } from "../../serverActivation.ts";

/**
 * RC-16: a reactor is not running, so the obligation kinds it serves are unknown. Server-internal:
 * the t3.thread-wait/v1 `RecoveryCode` union is closed at RC-12. Liveness state lives in memory;
 * a beat never writes to the database.
 */
export const LIVENESS_RECOVERY_CODE = "RC-16" as const;
export type LivenessRecoveryCode = typeof LIVENESS_RECOVERY_CODE;

/** A reactor is stale once more than this many beat intervals pass without a sign of life. */
export const STALE_AFTER_MISSED_BEATS = 3;
/** Beat intervals outside this range are rejected at registration and distrusted when evaluated. */
const MIN_BEAT_EVERY_MS = 1;
const MAX_BEAT_EVERY_MS = 24 * 60 * 60 * 1_000;
/** Supervised restarts wait `base * 2^(failures - 1)`, never longer than the cap. */
export const RESTART_BACKOFF_BASE_MS = 1_000;
export const RESTART_BACKOFF_CAP_MS = 60_000;
/** Bounds `lastError` so a large cause cannot grow the health payload. */
const LAST_ERROR_MAX_LENGTH = 512;

export const ReactorId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("ReactorId"),
);
export type ReactorId = typeof ReactorId.Type;
const isReactorId = Schema.is(ReactorId);

const REACTOR_MODES = ["event", "sweep", "event+sweep"] as const;
export type ReactorMode = (typeof REACTOR_MODES)[number];

/** `supervised` restarts in place; `process` leaves recovery to restarting the whole server. */
const REACTOR_RESTARTS = ["supervised", "process"] as const;
export type ReactorRestart = (typeof REACTOR_RESTARTS)[number];

export interface ReactorSpec {
  readonly id: ReactorId;
  /** The obligation kinds whose evidence is only current while this reactor runs. */
  readonly serves: ReadonlyArray<ObligationKind>;
  readonly mode: ReactorMode;
  readonly beatEveryMs: number;
  readonly restart: ReactorRestart;
}

export type ReactorState = "unstarted" | "running" | "stale" | "failed" | "restarting";

/** Times are epoch milliseconds from the Effect clock. */
export interface ReactorHealth {
  readonly id: ReactorId;
  readonly serves: ReadonlyArray<ObligationKind>;
  readonly mode: ReactorMode;
  readonly restart: ReactorRestart;
  readonly state: ReactorState;
  readonly lastBeatAt: number | null;
  /** Whole beat intervals since the last sign of life; zero when that time cannot be trusted. */
  readonly missedBeats: number;
  readonly processedCount: number;
  readonly restartCount: number;
  readonly lastError: string | null;
  /** Present exactly when the state is `stale` or `failed`. */
  readonly recoveryCode: LivenessRecoveryCode | null;
}

export type LivenessFindingReason =
  /** A source requires it, and nothing registered it. */
  | "not_forked"
  /** Registered, and its loop had not started when boot was asserted or swept. */
  | "not_started"
  /** More than three beat intervals passed without a sign of life. */
  | "missed_beats"
  /** The clock or the recorded times cannot be trusted, so its liveness is unknown. */
  | "clock_anomaly"
  /** Its loop ended and nothing restarts it in place. */
  | "loop_terminated";

export interface LivenessFinding {
  readonly recoveryCode: LivenessRecoveryCode;
  readonly reactorId: ReactorId;
  readonly reason: LivenessFindingReason;
  /** Unknown until the reactor runs again, in `ObligationKind` order. */
  readonly kinds: ReadonlyArray<ObligationKind>;
}

/** A reactor that must be running for some obligation source to vouch for its kinds. */
export interface ReactorRequirement {
  readonly reactorId: ReactorId;
  readonly kinds: ReadonlyArray<ObligationKind>;
}

/**
 * An obligation source whose kinds stay current only while the named reactors run. A thread-wait
 * `ObligationSource` with a `reactors` list satisfies it as is.
 */
export interface ReactorBackedSource {
  readonly kinds: ReadonlyArray<ObligationKind>;
  readonly reactors: ReadonlyArray<ReactorId>;
}

export interface BootAssertion {
  readonly booted: boolean;
  readonly findings: ReadonlyArray<LivenessFinding>;
  /** Kinds served by a missing reactor, in `ObligationKind` order. */
  readonly unknownKinds: ReadonlyArray<ObligationKind>;
}

/** One evaluation of every registered reactor and of the boot requirements. */
export interface LivenessSweep {
  readonly sweptAt: number;
  /** False until `assertBooted` has run: without it, unregistered reactors go unnoticed. */
  readonly bootAsserted: boolean;
  /** Sorted by id. */
  readonly reactors: ReadonlyArray<ReactorHealth>;
  /** Sorted by reactor id, then reason. */
  readonly findings: ReadonlyArray<LivenessFinding>;
}

/** What happened to a beat. Only `accepted` refreshes liveness. */
export type BeatOutcome = "accepted" | "unknown_reactor" | "not_running" | "invalid_progress";

// oxlint-disable-next-line effecttsgo/prefer-schema-tagged-error -- legacy Jones error class predates schema tagged errors
export class ReactorRegistrationError extends Data.TaggedError("ReactorRegistrationError")<{
  readonly reactorId: string;
  readonly reason: "duplicate" | "invalid_spec";
  readonly detail: string;
}> {}

/** The state a reactor's supervisor records. `stale` is never recorded, only evaluated. */
export type RecordedReactorState = Exclude<ReactorState, "stale">;

export interface ReactorRecord {
  readonly spec: ReactorSpec;
  readonly state: RecordedReactorState;
  /** The latest sign of life: a start or an accepted beat, whichever came last. */
  readonly lastLifeAt: number | null;
  readonly lastBeatAt: number | null;
  readonly processedCount: number;
  readonly restartCount: number;
  readonly lastError: string | null;
}

const KIND_ORDER = new Map(ObligationKind.literals.map((kind, index) => [kind, index]));
const isObligationKind = (value: unknown): value is ObligationKind =>
  KIND_ORDER.has(value as ObligationKind);

/** Distinct known kinds in contract order. Unknown values are dropped. */
export const sortKinds = (kinds: Iterable<ObligationKind>): ReadonlyArray<ObligationKind> =>
  [...new Set(kinds)]
    .filter(isObligationKind)
    .toSorted((a, b) => KIND_ORDER.get(a)! - KIND_ORDER.get(b)!);

export const isValidBeatEveryMs = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= MIN_BEAT_EVERY_MS && value <= MAX_BEAT_EVERY_MS;

/** Why a spec cannot be registered, or null when it can. */
const reactorSpecProblem = (spec: ReactorSpec): string | null => {
  if (!isReactorId(spec.id)) return "The id must be a trimmed, non-blank string";
  if (!REACTOR_MODES.includes(spec.mode)) return `Unknown mode ${String(spec.mode)}`;
  if (!REACTOR_RESTARTS.includes(spec.restart)) return `Unknown restart ${String(spec.restart)}`;
  if (!isValidBeatEveryMs(spec.beatEveryMs)) {
    return `beatEveryMs must be an integer from ${MIN_BEAT_EVERY_MS} to ${MAX_BEAT_EVERY_MS}`;
  }
  if (!Array.isArray(spec.serves) || !spec.serves.every(isObligationKind)) {
    return "serves must list only obligation kinds";
  }
  if (new Set(spec.serves).size !== spec.serves.length) return "serves lists a kind twice";
  return null;
};

/** The wait before restart number `failures` of a supervised reactor. Never above the cap. */
export const restartDelayMs = (failures: number): number =>
  Math.min(
    RESTART_BACKOFF_CAP_MS,
    RESTART_BACKOFF_BASE_MS * 2 ** Math.min(Math.max(failures, 1) - 1, 30),
  );

const finding = (
  reactorId: ReactorId,
  reason: LivenessFindingReason,
  kinds: Iterable<ObligationKind>,
): LivenessFinding => ({
  recoveryCode: LIVENESS_RECOVERY_CODE,
  reactorId,
  reason,
  kinds: sortKinds(kinds),
});

/**
 * Evaluates one reactor at `now`. Stale is strict: exactly three intervals since the last sign
 * of life is still running, one millisecond more is not. A time that cannot be trusted, such as a
 * clock that went backwards or a missing start, reads as stale instead of healthy.
 */
export const evaluateReactor = (
  record: ReactorRecord,
  now: number,
): { readonly health: ReactorHealth; readonly finding: LivenessFinding | null } => {
  const { spec } = record;
  const base = {
    id: spec.id,
    serves: spec.serves,
    mode: spec.mode,
    restart: spec.restart,
    lastBeatAt: record.lastBeatAt,
    processedCount: record.processedCount,
    restartCount: record.restartCount,
    lastError: record.lastError,
  };
  if (record.state === "unstarted") {
    return {
      health: { ...base, state: "unstarted", missedBeats: 0, recoveryCode: null },
      finding: null,
    };
  }
  const life = record.lastLifeAt;
  const trusted =
    isValidBeatEveryMs(spec.beatEveryMs) &&
    Number.isFinite(now) &&
    life !== null &&
    Number.isFinite(life) &&
    now >= life;
  const elapsed = trusted ? now - life : null;
  const missedBeats = elapsed === null ? 0 : Math.floor(elapsed / spec.beatEveryMs);
  const failing = (
    state: "stale" | "failed",
    reason: LivenessFindingReason,
  ): { readonly health: ReactorHealth; readonly finding: LivenessFinding } => ({
    health: { ...base, state, missedBeats, recoveryCode: LIVENESS_RECOVERY_CODE },
    finding: finding(spec.id, reason, spec.serves),
  });
  if (record.state === "failed") return failing("failed", "loop_terminated");
  if (elapsed === null) return failing("stale", "clock_anomaly");
  if (elapsed > STALE_AFTER_MISSED_BEATS * spec.beatEveryMs) {
    return failing("stale", "missed_beats");
  }
  return {
    health: { ...base, state: record.state, missedBeats, recoveryCode: null },
    finding: null,
  };
};

/** Merges the reactors every source names into one requirement per reactor. */
export const reactorRequirements = (
  sources: ReadonlyArray<ReactorBackedSource>,
): ReadonlyArray<ReactorRequirement> => {
  const kinds = new Map<ReactorId, Set<ObligationKind>>();
  for (const source of sources) {
    for (const reactorId of source.reactors) {
      const served = kinds.get(reactorId) ?? new Set<ObligationKind>();
      for (const kind of source.kinds) served.add(kind);
      kinds.set(reactorId, served);
    }
  }
  return [...kinds]
    .map(([reactorId, served]) => ({ reactorId, kinds: sortKinds(served) }))
    .toSorted((a, b) => compareIds(a.reactorId, b.reactorId));
};

const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const compareFindings = (a: LivenessFinding, b: LivenessFinding) =>
  compareIds(a.reactorId, b.reactorId) || compareIds(a.reason, b.reason);

/**
 * Checks boot requirements against the registry. A required reactor nothing registered, or one
 * whose loop has not started, is an RC-16 finding, and every kind it serves is unknown.
 */
export const evaluateBoot = (
  records: ReadonlyMap<ReactorId, ReactorRecord>,
  required: ReadonlyArray<ReactorRequirement>,
): BootAssertion => {
  const findings = reactorRequirements(
    required.map((requirement) => ({
      kinds: requirement.kinds,
      reactors: [requirement.reactorId],
    })),
  ).flatMap((requirement): ReadonlyArray<LivenessFinding> => {
    const record = records.get(requirement.reactorId);
    if (record === undefined)
      return [finding(requirement.reactorId, "not_forked", requirement.kinds)];
    if (record.state !== "unstarted") return [];
    return [
      finding(requirement.reactorId, "not_started", [...requirement.kinds, ...record.spec.serves]),
    ];
  });
  return {
    booted: findings.length === 0,
    findings,
    unknownKinds: sortKinds(findings.flatMap((entry) => entry.kinds)),
  };
};

/** Evaluates every reactor and, once boot was asserted, its requirements. */
const evaluateSweep = (
  records: ReadonlyMap<ReactorId, ReactorRecord>,
  required: ReadonlyArray<ReactorRequirement> | null,
  now: number,
): LivenessSweep => {
  const evaluated = [...records.values()]
    .toSorted((a, b) => compareIds(a.spec.id, b.spec.id))
    .map((record) => evaluateReactor(record, now));
  const findings = [
    ...(required === null ? [] : evaluateBoot(records, required).findings),
    ...evaluated.flatMap(({ finding }) => (finding === null ? [] : [finding])),
  ].toSorted(compareFindings);
  return {
    sweptAt: now,
    bootAsserted: required !== null,
    reactors: evaluated.map(({ health }) => health),
    findings,
  };
};

/** Describes how a loop ended, bounded to `LAST_ERROR_MAX_LENGTH`. */
const describeTermination = (exit: Exit.Exit<unknown, unknown>): string => {
  const text = Exit.isSuccess(exit)
    ? "Reactor loop returned"
    : Cause.hasInterruptsOnly(exit.cause)
      ? "Reactor loop was interrupted"
      : Cause.pretty(exit.cause);
  return text.length <= LAST_ERROR_MAX_LENGTH
    ? text
    : `${text.slice(0, LAST_ERROR_MAX_LENGTH - 1)}…`;
};

/**
 * Starts a reactor's supervisor in the caller's scope. Production parks it until the server
 * activates; tests pass a plain scoped fork so nothing waits on a server boot.
 */
export type ReactorForker = <R>(
  supervisor: Effect.Effect<void, never, R>,
) => Effect.Effect<void, never, Scope.Scope | R>;

export interface ReactorRegistryOptions {
  readonly fork?: ReactorForker;
}

export class ReactorRegistry extends Context.Service<
  ReactorRegistry,
  {
    /**
     * Registers the reactor and starts its loop under supervision. A loop is expected to run
     * until its scope closes; returning, failing or dying counts as a termination. A second
     * registration of an id fails and starts nothing.
     */
    readonly fork: <E, R>(
      spec: ReactorSpec,
      loop: Effect.Effect<unknown, E, R>,
    ) => Effect.Effect<void, ReactorRegistrationError, Scope.Scope | R>;
    /** Records a sign of life and adds `progress` processed items. Never touches storage. */
    readonly beat: (id: ReactorId, progress?: number) => Effect.Effect<BeatOutcome>;
    /**
     * Abandons the running loop of a supervised reactor and starts it again at once, for one that
     * hangs instead of ending. The old run is interrupted but not awaited, so a run that will not
     * stop cannot block its replacement. False when no run was there to replace.
     */
    readonly restart: (id: ReactorId, reason: string) => Effect.Effect<boolean>;
    /** Checks the requirements now and keeps them for every later sweep. */
    readonly assertBooted: (
      required: ReadonlyArray<ReactorRequirement>,
    ) => Effect.Effect<BootAssertion>;
    /** Every registered reactor at `now`, or at the clock's time. Sorted by id. */
    readonly health: (now?: number) => Effect.Effect<ReadonlyArray<ReactorHealth>>;
    readonly sweep: (now?: number) => Effect.Effect<LivenessSweep>;
  }
>()("t3/jones/liveness/ReactorRegistry") {}

const saturatingAdd = (a: number, b: number) => Math.min(Number.MAX_SAFE_INTEGER, a + b);

type Records = ReadonlyMap<ReactorId, ReactorRecord>;

export const make = Effect.fn("ReactorRegistry.make")(function* (
  options: ReactorRegistryOptions = {},
) {
  const forkSupervisor: ReactorForker = options.fork ?? forkParked;
  const records = yield* Ref.make<Records>(new Map());
  const required = yield* Ref.make<ReadonlyArray<ReactorRequirement> | null>(null);

  /** How to ask each running loop's supervisor to replace it. */
  const replacements = new Map<ReactorId, Deferred.Deferred<string>>();

  const update = (id: ReactorId, f: (record: ReactorRecord) => ReactorRecord) =>
    Ref.update(records, (current) => {
      const record = current.get(id);
      return record === undefined ? current : new Map(current).set(id, f(record));
    });

  // Untraced: it runs for the reactor's whole life, so its span would never end.
  const supervise = Effect.fnUntraced(function* <E, R>(
    spec: ReactorSpec,
    loop: Effect.Effect<unknown, E, R>,
  ): Effect.fn.Return<void, never, R> {
    let failures = 0;
    for (;;) {
      const startedAt = yield* Clock.currentTimeMillis;
      yield* update(spec.id, (record) => ({ ...record, state: "running", lastLifeAt: startedAt }));
      // The loop has a fiber of its own, so an interrupt it inherits from work it shares with other
      // fibers ends only that run. Closing the scope interrupts this fiber, and nothing below runs
      // for that.
      const replace = Deferred.makeUnsafe<string>();
      replacements.set(spec.id, replace);
      const outcome = yield* Effect.uninterruptibleMask((restore) =>
        Effect.flatMap(Effect.forkDetach(loop, { startImmediately: true }), (run) =>
          restore(
            Effect.raceFirst(
              Fiber.await(run).pipe(Effect.map((exit) => ({ exit }))),
              Deferred.await(replace).pipe(Effect.map((reason) => ({ reason, run }))),
            ),
          ).pipe(Effect.onInterrupt(() => Fiber.interrupt(run))),
        ),
      );
      replacements.delete(spec.id);
      const endedAt = yield* Clock.currentTimeMillis;
      const lifeAt = (yield* Ref.get(records)).get(spec.id)?.lastLifeAt ?? startedAt;
      if ("reason" in outcome) {
        // Left behind, so a run that will not stop holds up neither its replacement nor shutdown.
        outcome.run.interruptUnsafe();
        yield* Effect.logWarning("reactor loop replaced", {
          reactorId: spec.id,
          reason: outcome.reason,
          sinceLastSignOfLifeMs: endedAt - lifeAt,
        });
        yield* update(spec.id, (record) => ({
          ...record,
          restartCount: saturatingAdd(record.restartCount, 1),
          lastError: outcome.reason,
        }));
        continue;
      }
      const lastError = describeTermination(outcome.exit);
      yield* Effect.logWarning("reactor loop ended", {
        reactorId: spec.id,
        reason: lastError,
        sinceLastSignOfLifeMs: endedAt - lifeAt,
        restarts: spec.restart === "supervised",
      });
      if (spec.restart === "process") {
        yield* update(spec.id, (record) => ({ ...record, state: "failed", lastError }));
        return;
      }
      // A run that outlasted the longest backoff was healthy; its failure starts over.
      failures = endedAt - startedAt >= RESTART_BACKOFF_CAP_MS ? 1 : failures + 1;
      yield* update(spec.id, (record) => ({ ...record, state: "restarting", lastError }));
      yield* Effect.sleep(restartDelayMs(failures));
      yield* update(spec.id, (record) => ({
        ...record,
        restartCount: saturatingAdd(record.restartCount, 1),
      }));
    }
  });

  const fork = Effect.fn("ReactorRegistry.fork")(function* <E, R>(
    spec: ReactorSpec,
    loop: Effect.Effect<unknown, E, R>,
  ): Effect.fn.Return<void, ReactorRegistrationError, Scope.Scope | R> {
    const problem = reactorSpecProblem(spec);
    if (problem !== null) {
      return yield* new ReactorRegistrationError({
        reactorId: String(spec.id),
        reason: "invalid_spec",
        detail: problem,
      });
    }
    const registered = yield* Ref.modify(records, (current) =>
      current.has(spec.id)
        ? ([false, current] as const)
        : ([
            true,
            new Map(current).set(spec.id, {
              spec: { ...spec, serves: sortKinds(spec.serves) },
              state: "unstarted",
              lastLifeAt: null,
              lastBeatAt: null,
              processedCount: 0,
              restartCount: 0,
              lastError: null,
            }),
          ] as const),
    );
    if (!registered) {
      return yield* new ReactorRegistrationError({
        reactorId: spec.id,
        reason: "duplicate",
        detail: "A reactor with this id is already registered",
      });
    }
    yield* forkSupervisor(supervise(spec, loop));
  });

  // Untraced: every reactor beats on every pass, so this is a hot path.
  const beat = Effect.fnUntraced(function* (id: ReactorId, progress?: number) {
    if (progress !== undefined && !(Number.isSafeInteger(progress) && progress >= 0)) {
      return "invalid_progress" as const;
    }
    const now = yield* Clock.currentTimeMillis;
    return yield* Ref.modify(records, (current): readonly [BeatOutcome, Records] => {
      const record = current.get(id);
      if (record === undefined) return ["unknown_reactor", current];
      if (record.state !== "running") return ["not_running", current];
      return [
        "accepted",
        new Map(current).set(id, {
          ...record,
          lastLifeAt: now,
          lastBeatAt: now,
          processedCount: saturatingAdd(record.processedCount, progress ?? 0),
        }),
      ];
    });
  });

  const restart = Effect.fn("ReactorRegistry.restart")(function* (id: ReactorId, reason: string) {
    const replace = replacements.get(id);
    if (replace === undefined) return false;
    const record = (yield* Ref.get(records)).get(id);
    if (record?.spec.restart !== "supervised") return false;
    return yield* Deferred.succeed(replace, reason);
  });

  const sweep = Effect.fn("ReactorRegistry.sweep")(function* (now?: number) {
    const at = now ?? (yield* Clock.currentTimeMillis);
    return evaluateSweep(yield* Ref.get(records), yield* Ref.get(required), at);
  });

  const assertBooted = Effect.fn("ReactorRegistry.assertBooted")(function* (
    requirements: ReadonlyArray<ReactorRequirement>,
  ) {
    yield* Ref.set(required, [...requirements]);
    return evaluateBoot(yield* Ref.get(records), requirements);
  });

  const health = Effect.fn("ReactorRegistry.health")(function* (now?: number) {
    return (yield* sweep(now)).reactors;
  });

  return ReactorRegistry.of({ fork, beat, restart, assertBooted, health, sweep });
});

export const layer = Layer.effect(ReactorRegistry, make());
export const layerWith = (options: ReactorRegistryOptions) =>
  Layer.effect(ReactorRegistry, make(options));
