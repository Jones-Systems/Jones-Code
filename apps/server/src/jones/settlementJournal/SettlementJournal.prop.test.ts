import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  RecentlySettledTraySnapshot,
  SETTLEMENT_JOURNAL_RETENTION_MS,
  type SettlementAttempt,
  SettlementAttempt as SettlementAttemptSchema,
  type SettlementJournalEntry,
  SettlementOutcome,
  SettlementPath,
  isSettlementStateOutcome,
} from "@t3tools/contracts/jones/settlementJournal";
import { assert, describe, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { type SettlementJournal, isoAt } from "./SettlementJournal.ts";
import * as SettlementJournalMemory from "./SettlementJournalMemory.ts";
import { projectRecentlySettledTray } from "./projectRecentlySettledTray.ts";
import { buildJournal, sqliteJournalLayer } from "./testkit.ts";

type Journal = SettlementJournal["Service"];
type Tray = RecentlySettledTraySnapshot;
type Entry = SettlementJournalEntry;

// Fixed seed: every run explores the same operation sequences, so a failure always replays.
const SEED = 20_261_211;
const RUNS = 150;
const MAX_OPS = 60;
// `size` lets a generated sequence reach its full length instead of the small default.
const check = (runs: number) => ({
  arbitrary: { seed: SEED, runs, size: MAX_OPS },
  timeout: 120_000,
});

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const RETENTION = SETTLEMENT_JOURNAL_RETENTION_MS;
const DAY = 24 * 60 * 60 * 1000;
const iso = isoAt;
const THREADS = ["thread-0", "thread-1", "thread-2", "thread-3"].map((id) => ThreadId.make(id));
const ACTORS = ["owner", "agent", "system_recovery"] as const;
const BLOCKERS = ["active_run", "pr_watch", "pending_request"] as const;

interface AttemptOp {
  readonly _tag: "attempt";
  readonly thread: number;
  readonly outcome: SettlementOutcome;
  readonly path: number;
  readonly actor: number;
  readonly actorThread: number | null;
  /** A keyed request takes its path and actor from the key, so repeats differ only as drifted. */
  readonly request: { readonly key: number; readonly drift: "none" | "path" | "actor" } | null;
  readonly blockers: ReadonlyArray<string>;
  readonly reason: string | null;
}
type Op =
  | AttemptOp
  | {
      readonly _tag: "unattributed";
      readonly thread: number;
      readonly missing: "path" | "actor" | "outcome";
    }
  | { readonly _tag: "advance"; readonly ms: number }
  | { readonly _tag: "stepBack"; readonly ms: number }
  /** Moves the clock to just before, exactly at or just after the end of a thread's retention. */
  | { readonly _tag: "expire"; readonly thread: number; readonly delta: -1 | 0 | 1 };

const toAttempt = (op: AttemptOp): SettlementAttempt => {
  const { request } = op;
  const pathIndex = request === null ? op.path : request.key + (request.drift === "path" ? 1 : 0);
  const actorIndex =
    request === null ? op.actor : request.key + (request.drift === "actor" ? 1 : 0);
  const actorThread = request === null ? op.actorThread : op.thread;
  return {
    threadId: THREADS[op.thread]!,
    path: SettlementPath.literals[pathIndex % SettlementPath.literals.length]!,
    actor: {
      _tag: ACTORS[actorIndex % ACTORS.length]!,
      ...(actorThread === null ? {} : { actorThreadId: THREADS[actorThread]! }),
      ...(request === null ? {} : { clientRequestId: `request-${request.key}` }),
    },
    outcome: op.outcome,
    blockerCodes: op.blockers,
    reason: op.reason,
  };
};

const unattributedAttempt = (op: Extract<Op, { _tag: "unattributed" }>): unknown => {
  const { [op.missing]: _missing, ...rest } = toAttempt({
    _tag: "attempt",
    thread: op.thread,
    outcome: "settled",
    path: 0,
    actor: 0,
    actorThread: null,
    request: null,
    blockers: [],
    reason: null,
  });
  return rest;
};

const int = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));
const pick = <const A>(values: ReadonlyArray<A>) =>
  Arbitrary.map(int(0, values.length - 1), (index) => values[index]!);
const oneOf = <A>(...choices: ReadonlyArray<Arbitrary.Arbitrary<A>>) =>
  Arbitrary.flatMap(int(0, choices.length - 1), (index) => choices[index]!);

const attemptOp: Arbitrary.Arbitrary<Op> = Arbitrary.map(
  Arbitrary.all({
    thread: int(0, THREADS.length - 1),
    // Weighted towards settles and reopens, so threads move in and out of the tray.
    outcome: pick(["settled", "settled", "refused", "cancelled", "reopened", "reopened"] as const),
    path: int(0, SettlementPath.literals.length - 1),
    actor: int(0, ACTORS.length - 1),
    actorThread: oneOf(Arbitrary.Constant(null), int(0, THREADS.length - 1)),
    request: oneOf(
      Arbitrary.Constant(null),
      Arbitrary.Constant(null),
      Arbitrary.all({
        key: int(0, 2),
        drift: pick(["none", "none", "none", "path", "actor"] as const),
      }),
    ),
    blockerMask: int(0, 7),
    reason: pick([null, null, "Owner asked", "  Turn ended  "] as const),
  }),
  ({ blockerMask, ...op }) => ({
    _tag: "attempt" as const,
    ...op,
    blockers: BLOCKERS.filter((_, index) => (blockerMask & (1 << index)) !== 0),
  }),
);
const clockOp: Arbitrary.Arbitrary<Op> = oneOf<Op>(
  Arbitrary.map(
    oneOf(pick([0, 0, 1, 1_000, DAY, RETENTION - 1, RETENTION, RETENTION + 1]), int(0, 3 * DAY)),
    (ms) => ({ _tag: "advance" as const, ms }),
  ),
  Arbitrary.map(pick([1, 1_000, DAY]), (ms) => ({ _tag: "stepBack" as const, ms })),
  Arbitrary.map(
    Arbitrary.all({ thread: int(0, THREADS.length - 1), delta: pick([-1, 0, 1] as const) }),
    (op) => ({ _tag: "expire" as const, ...op }),
  ),
);
const unattributedOp: Arbitrary.Arbitrary<Op> = Arbitrary.map(
  Arbitrary.all({
    thread: int(0, THREADS.length - 1),
    missing: pick(["path", "actor", "outcome"] as const),
  }),
  (op) => ({ _tag: "unattributed" as const, ...op }),
);
const operations = Arbitrary.array(
  oneOf(
    attemptOp,
    attemptOp,
    attemptOp,
    attemptOp,
    attemptOp,
    attemptOp,
    clockOp,
    clockOp,
    clockOp,
    unattributedOp,
  ),
  { maxLength: MAX_OPS },
);

type StepResult =
  | { readonly _tag: "clock" }
  | { readonly _tag: "entry"; readonly entry: Entry }
  | { readonly _tag: "invalid" }
  | { readonly _tag: "conflict"; readonly mismatch: string; readonly existingEntryId: string }
  | { readonly _tag: "other"; readonly detail: string };

interface Observation {
  readonly nowMs: number;
  readonly histories: ReadonlyArray<ReadonlyArray<Entry>>;
  readonly tray: Tray;
}

interface Step {
  readonly op: Op;
  readonly attempt: unknown;
  readonly result: StepResult;
  readonly before: Observation;
  readonly after: Observation;
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner).sort(([left], [right]) => left.localeCompare(right)),
        )
      : inner,
  );

const resultOf = (exit: Exit.Exit<Entry, { readonly _tag: string }>): StepResult => {
  if (Exit.isSuccess(exit)) return { _tag: "entry", entry: exit.value };
  const error = Cause.findErrorOption(exit.cause);
  if (Option.isNone(error)) return { _tag: "other", detail: String(Cause.squash(exit.cause)) };
  const failure = error.value as {
    readonly _tag: string;
    readonly mismatch?: string;
    readonly existingEntryId?: string;
  };
  if (failure._tag === "SettlementJournalInvalidAttempt") return { _tag: "invalid" };
  if (failure._tag === "SettlementJournalRequestConflict") {
    return {
      _tag: "conflict",
      mismatch: failure.mismatch ?? "",
      existingEntryId: failure.existingEntryId ?? "",
    };
  }
  return { _tag: "other", detail: failure._tag };
};

const observe = (journal: Journal, nowMs: number) =>
  Effect.all({
    histories: Effect.forEach(THREADS, (threadId) => journal.history(threadId)),
    tray: journal.recentlySettledTray,
  }).pipe(Effect.map(({ histories, tray }): Observation => ({ nowMs, histories, tray })));

const allEntries = (observation: Observation) =>
  observation.histories.flat().toSorted((left, right) => (left.id < right.id ? -1 : 1));
const latestStateChange = (history: ReadonlyArray<Entry>) =>
  history.findLast((entry) => isSettlementStateOutcome(entry.outcome));
const trayThreads = (tray: Tray) => new Set<string>(tray.items.map((item) => item.threadId));
const isValidAttempt = Schema.is(SettlementAttemptSchema);
const decodeTrayOption = Schema.decodeOption(RecentlySettledTraySnapshot);

// Each returns the ways a step broke it. They read only results and observations, never the
// implementation, so the same checks hold the memory journal, the SQLite journal and every
// planted fault below.

type Invariant = (step: Step) => ReadonlyArray<string>;

const INVARIANTS = {
  /** Every entry names its dispatch path, actor and outcome. */
  attribution: ({ after }) =>
    after.histories.flatMap((history, thread) =>
      history.flatMap((entry) =>
        entry.threadId === THREADS[thread] &&
        typeof entry.id === "string" &&
        entry.id.length > 0 &&
        SettlementPath.literals.includes(entry.path) &&
        ACTORS.includes(entry.actor?._tag) &&
        SettlementOutcome.literals.includes(entry.outcome)
          ? []
          : [`entry ${entry.id} on ${THREADS[thread]} is unattributed`],
      ),
    ),

  /** No entry changes or disappears, and a step appends at most the one entry it returned. */
  appendOnly: ({ before, after, result }) => {
    const issues: Array<string> = [];
    let appended = 0;
    after.histories.forEach((history, thread) => {
      const previous = before.histories[thread] ?? [];
      if (canonical(history.slice(0, previous.length)) !== canonical(previous)) {
        issues.push(`history of ${THREADS[thread]} was rewritten`);
      }
      appended += Math.max(0, history.length - previous.length);
    });
    if (appended > 1) issues.push(`one step appended ${appended} entries`);
    if (appended === 1) {
      const added = allEntries(after).at(-1);
      if (result._tag !== "entry" || canonical(result.entry) !== canonical(added)) {
        issues.push("the appended entry is not the one returned");
      }
    }
    return issues;
  },

  /** An unattributed or unexplained attempt fails as invalid and writes nothing. */
  failsClosed: ({ op, attempt, result, before, after }) => {
    if (op._tag !== "attempt" && op._tag !== "unattributed") return [];
    const valid = isValidAttempt(attempt);
    if (valid) return result._tag === "invalid" ? ["a valid attempt was refused as invalid"] : [];
    return [
      ...(result._tag === "invalid" ? [] : [`an invalid attempt ended as ${result._tag}`]),
      ...(canonical(before.histories) === canonical(after.histories)
        ? []
        : ["an invalid attempt changed the journal"]),
    ];
  },

  /** A client request id maps to one entry per thread; a different attempt under it fails closed. */
  idempotency: ({ op, attempt, result, before, after }) => {
    const issues: Array<string> = [];
    after.histories.forEach((history, thread) => {
      const keys = history.flatMap((entry) =>
        entry.actor.clientRequestId === undefined ? [] : [entry.actor.clientRequestId],
      );
      if (new Set(keys).size !== keys.length) {
        issues.push(`a client request id repeats on ${THREADS[thread]}`);
      }
    });
    if (op._tag !== "attempt" || !isValidAttempt(attempt)) return issues;
    const key = attempt.actor.clientRequestId;
    if (key === undefined) return issues;
    const existing = before.histories[op.thread]?.find(
      (entry) => entry.actor.clientRequestId === key,
    );
    if (existing === undefined) {
      return result._tag === "entry" ? issues : [...issues, "a new request was not recorded"];
    }
    const mismatch =
      existing.outcome !== attempt.outcome
        ? "outcome"
        : existing.path !== attempt.path
          ? "path"
          : existing.actor._tag !== attempt.actor._tag ||
              existing.actor.actorThreadId !== attempt.actor.actorThreadId
            ? "actor"
            : null;
    if (canonical(before.histories) !== canonical(after.histories)) {
      issues.push("a repeated request changed the journal");
    }
    if (mismatch === null) {
      return result._tag === "entry" && canonical(result.entry) === canonical(existing)
        ? issues
        : [...issues, "a repeated request did not return its first entry"];
    }
    return result._tag === "conflict" &&
      result.mismatch === mismatch &&
      result.existingEntryId === existing.id
      ? issues
      : [...issues, `a request with a different ${mismatch} did not fail closed`];
  },

  /** A tray item always describes a settle entry of that thread. */
  trayOnlySettled: ({ after }) =>
    after.tray.items.flatMap((item) => {
      const thread = THREADS.indexOf(item.threadId);
      const entry = after.histories[thread]?.find((candidate) => candidate.id === item.entryId);
      if (entry === undefined) return [`tray item ${item.entryId} has no entry`];
      if (entry.outcome !== "settled")
        return [`a ${entry.outcome} entry put ${item.threadId} in the tray`];
      return canonical({
        path: entry.path,
        actor: entry.actor,
        reason: entry.reason,
        settledAt: entry.createdAt,
        retentionExpiresAt: entry.retentionExpiresAt,
      }) ===
        canonical({
          path: item.path,
          actor: item.actor,
          reason: item.reason,
          settledAt: item.settledAt,
          retentionExpiresAt: item.retentionExpiresAt,
        })
        ? []
        : [`tray item ${item.entryId} misdescribes its entry`];
    }),

  /** A tray item is its thread's latest settle or reopen, so a reopen removes the thread at once. */
  trayHonorsReopen: ({ after }) =>
    after.tray.items.flatMap((item) => {
      const latest = latestStateChange(after.histories[THREADS.indexOf(item.threadId)] ?? []);
      return latest?.id === item.entryId
        ? []
        : [
            `${item.threadId} is listed by ${item.entryId}, not its latest ${latest?.outcome ?? "change"}`,
          ];
    }),

  /** No tray item has reached the end of its retention. */
  trayRetention: ({ after }) =>
    after.tray.items.flatMap((item) =>
      Date.parse(item.retentionExpiresAt) > after.nowMs
        ? []
        : [`${item.threadId} is listed after its retention ended`],
    ),

  /** Every thread whose latest change is a settle inside retention is in the tray and counted. */
  trayComplete: ({ after }) => {
    const expected = after.histories.flatMap((history, thread) => {
      const latest = latestStateChange(history);
      return latest?.outcome === "settled" && Date.parse(latest.retentionExpiresAt) > after.nowMs
        ? [THREADS[thread]!]
        : [];
    });
    const listed = trayThreads(after.tray);
    return [
      ...expected.flatMap((threadId) =>
        listed.has(threadId) ? [] : [`${threadId} is missing from the tray`],
      ),
      ...(after.tray.total === expected.length
        ? []
        : [`the tray counts ${after.tray.total}, not ${expected.length}`]),
    ];
  },

  /** The tray is a valid snapshot for now, newest first with ties by descending entry id. */
  trayOrder: ({ after }) => {
    const issues: Array<string> = [];
    if (Option.isNone(decodeTrayOption(after.tray))) {
      issues.push("the tray does not decode as a snapshot");
    }
    if (after.tray.generatedAt !== iso(after.nowMs)) issues.push("the tray is not for now");
    after.tray.items.forEach((item, index) => {
      const next = after.tray.items[index + 1];
      if (next === undefined) return;
      const order = Date.parse(next.settledAt) - Date.parse(item.settledAt);
      if (order > 0 || (order === 0 && next.entryId >= item.entryId)) {
        issues.push(`${next.entryId} is listed after ${item.entryId} out of order`);
      }
    });
    return issues;
  },

  /** Every entry stays in the tray window exactly thirty days from when it was recorded. */
  retentionWindow: ({ after }) =>
    allEntries(after).flatMap((entry) =>
      Date.parse(entry.retentionExpiresAt) - Date.parse(entry.createdAt) === RETENTION
        ? []
        : [`entry ${entry.id} does not retain for thirty days`],
    ),

  /** Ids follow append order without gaps, and recording times never go back in that order. */
  monotoneTime: ({ after }) =>
    allEntries(after).flatMap((entry, index, entries) => [
      ...(entry.id === `sje_${String(index + 1).padStart(12, "0")}`
        ? []
        : [`entry ${entry.id} is out of sequence`]),
      ...(index > 0 && Date.parse(entry.createdAt) < Date.parse(entries[index - 1]!.createdAt)
        ? [`entry ${entry.id} was recorded before the entry ahead of it`]
        : []),
    ]),
} satisfies Record<string, Invariant>;
type InvariantName = keyof typeof INVARIANTS;

type Coverage = Map<string, number>;
const count = (coverage: Coverage | undefined, key: string) =>
  coverage?.set(key, (coverage.get(key) ?? 0) + 1);

const recordCoverage = (coverage: Coverage | undefined, step: Step) => {
  if (coverage === undefined) return;
  const { op, result, before, after } = step;
  const appended = allEntries(after).length > allEntries(before).length;
  if (result._tag === "entry") {
    count(coverage, appended ? `appended:${result.entry.outcome}` : "replay");
    if (appended && Date.parse(result.entry.createdAt) > after.nowMs) count(coverage, "clamped");
  }
  if (result._tag === "conflict") count(coverage, `conflict:${result.mismatch}`);
  if (result._tag === "invalid") count(coverage, `invalid:${op._tag}`);
  const left = [...trayThreads(before.tray)].filter(
    (thread) => !trayThreads(after.tray).has(thread),
  );
  if (op._tag === "attempt" && op.outcome === "reopened" && appended && left.length > 0) {
    count(coverage, "reopen-removed");
  }
  if (op._tag === "attempt" && op.outcome !== "settled" && op.outcome !== "reopened" && appended) {
    if (trayThreads(before.tray).has(THREADS[op.thread]!)) count(coverage, "refusal-kept-settled");
  }
  if (op._tag !== "attempt" && op._tag !== "unattributed" && left.length > 0)
    count(coverage, "expired");
  if (op._tag === "expire" && after.tray.items.length > 0)
    count(coverage, `expire-boundary:${op.delta}`);
  if (after.tray.items.length >= 2) count(coverage, "tray-many");
  if (new Set(after.tray.items.map((item) => item.settledAt)).size < after.tray.items.length) {
    count(coverage, "tray-tie");
  }
};

interface Run {
  readonly violations: ReadonlyArray<string>;
  /** Canonical results and observations, step by step, for comparing implementations. */
  readonly trace: ReadonlyArray<string>;
}

/**
 * Drives every journal through the same operations in lockstep under one test clock, and checks
 * every invariant against each journal after each step.
 */
const drive = Effect.fnUntraced(function* (
  journals: ReadonlyArray<Journal>,
  ops: ReadonlyArray<Op>,
  coverage?: Coverage,
) {
  let nowMs = T0;
  yield* TestClock.setTime(nowMs);
  const runs = journals.map(() => ({
    violations: [] as Array<string>,
    trace: [] as Array<string>,
  }));
  let before = yield* Effect.forEach(journals, (journal) => observe(journal, nowMs));
  for (const [index, op] of ops.entries()) {
    let attempt: unknown = undefined;
    if (op._tag === "advance") nowMs += op.ms;
    if (op._tag === "stepBack") nowMs -= op.ms;
    if (op._tag === "expire") {
      const latest = before[0]!.histories[op.thread]?.at(-1);
      if (latest !== undefined) nowMs = Date.parse(latest.createdAt) + RETENTION + op.delta;
    }
    yield* TestClock.setTime(nowMs);
    if (op._tag === "attempt") attempt = toAttempt(op);
    if (op._tag === "unattributed") attempt = unattributedAttempt(op);
    const results = yield* Effect.forEach(journals, (journal) =>
      attempt === undefined
        ? Effect.succeed<StepResult>({ _tag: "clock" })
        : Effect.map(Effect.exit(journal.record(attempt as SettlementAttempt)), resultOf),
    );
    const after = yield* Effect.forEach(journals, (journal) => observe(journal, nowMs));
    journals.forEach((_, journal) => {
      const step: Step = {
        op,
        attempt,
        result: results[journal]!,
        before: before[journal]!,
        after: after[journal]!,
      };
      for (const [name, invariant] of Object.entries(INVARIANTS) as Array<
        [InvariantName, Invariant]
      >) {
        for (const issue of invariant(step))
          runs[journal]!.violations.push(`${name}: ${issue} (step ${index})`);
      }
      runs[journal]!.trace.push(canonical({ result: step.result, after: step.after }));
      if (journal === 0) recordCoverage(coverage, step);
    });
    before = after;
  }
  return runs as ReadonlyArray<Run>;
});

const memoryAndSqlite = Effect.all([
  buildJournal(SettlementJournalMemory.layer),
  buildJournal(sqliteJournalLayer),
]);

const assertEquivalent = (runs: ReadonlyArray<Run>) => {
  const [memory, sqlite] = runs;
  assert.deepStrictEqual(memory?.violations, [], "memory journal broke an invariant");
  assert.deepStrictEqual(sqlite?.violations, [], "SQLite journal broke an invariant");
  memory?.trace.forEach((step, index) => {
    assert.strictEqual(sqlite?.trace[index], step, `the journals diverge at step ${index}`);
  });
  assert.strictEqual(sqlite?.trace.length, memory?.trace.length);
};

// Each wraps a correct journal to reintroduce one regression the named invariant must catch.

const mapHistory = (
  inner: Journal,
  map: (history: ReadonlyArray<Entry>) => ReadonlyArray<Entry>,
): Journal => ({
  ...inner,
  history: (threadId) => Effect.map(inner.history(threadId), map),
});
const withTray = (
  inner: Journal,
  tray: (entries: ReadonlyArray<Entry>, nowMs: number) => Tray,
): Journal => ({
  ...inner,
  recentlySettledTray: Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const histories = yield* Effect.forEach(THREADS, (threadId) => inner.history(threadId));
    return tray(
      histories.flat().toSorted((left, right) => (left.id < right.id ? -1 : 1)),
      nowMs,
    );
  }),
});
const reorder = (tray: Tray, items: Tray["items"]): Tray => ({ ...tray, items });

const FAULTS: Record<
  string,
  { readonly invariant: InvariantName; readonly plant: (inner: Journal) => Journal }
> = {
  "history loses the actor": {
    invariant: "attribution",
    plant: (inner) =>
      mapHistory(inner, (history) =>
        history.map((entry) => ({ ...entry, actor: {} as Entry["actor"] })),
      ),
  },
  "a reopen rewrites the settle before it": {
    invariant: "appendOnly",
    plant: (inner) =>
      mapHistory(inner, (history) =>
        history.some((entry) => entry.outcome === "reopened")
          ? history.map((entry) =>
              entry.outcome === "settled" ? { ...entry, outcome: "reopened" } : entry,
            )
          : history,
      ),
  },
  "a replayed request is stored twice": {
    invariant: "idempotency",
    plant: (inner) => {
      const copies: Array<Entry> = [];
      return {
        ...inner,
        record: (attempt) =>
          Effect.gen(function* () {
            const known = yield* inner.history(attempt.threadId).pipe(Effect.orDie);
            const entry = yield* inner.record(attempt);
            if (known.some((candidate) => candidate.id === entry.id)) {
              copies.push({ ...entry, id: `${entry.id}-copy` as Entry["id"] });
            }
            return entry;
          }),
        history: (threadId) =>
          Effect.map(inner.history(threadId), (history) => [
            ...history,
            ...copies.filter((entry) => entry.threadId === threadId),
          ]),
      };
    },
  },
  "a conflicting request is recorded anyway": {
    invariant: "idempotency",
    plant: (inner) => ({
      ...inner,
      record: (attempt) =>
        inner.record(attempt).pipe(
          Effect.catchTags({
            SettlementJournalRequestConflict: () =>
              inner.record({
                ...attempt,
                actor: {
                  _tag: attempt.actor._tag,
                  ...(attempt.actor.actorThreadId === undefined
                    ? {}
                    : { actorThreadId: attempt.actor.actorThreadId }),
                },
              }),
          }),
        ),
    }),
  },
  "an unattributed attempt gets a default actor": {
    invariant: "failsClosed",
    plant: (inner) => ({
      ...inner,
      record: (attempt) =>
        inner.record(attempt).pipe(
          Effect.catchTags({
            SettlementJournalInvalidAttempt: () =>
              inner.record({
                threadId: attempt.threadId,
                path: "direct_tool",
                actor: { _tag: "system_recovery" },
                outcome: "cancelled",
                blockerCodes: [],
                reason: null,
              }),
          }),
        ),
    }),
  },
  "refusals count as settles": {
    invariant: "trayOnlySettled",
    plant: (inner) =>
      withTray(inner, (entries, nowMs) =>
        projectRecentlySettledTray(
          entries.map((entry) =>
            entry.outcome === "refused" || entry.outcome === "cancelled"
              ? { ...entry, outcome: "settled" }
              : entry,
          ),
          nowMs,
        ),
      ),
  },
  "the tray ignores reopens": {
    invariant: "trayHonorsReopen",
    plant: (inner) =>
      withTray(inner, (entries, nowMs) =>
        projectRecentlySettledTray(
          entries.filter((entry) => entry.outcome !== "reopened"),
          nowMs,
        ),
      ),
  },
  "retention ends one millisecond late": {
    invariant: "trayRetention",
    plant: (inner) =>
      withTray(inner, (entries, nowMs) => ({
        ...projectRecentlySettledTray(entries, nowMs - 1),
        generatedAt: iso(nowMs),
      })),
  },
  "retention never ends": {
    invariant: "trayRetention",
    plant: (inner) =>
      withTray(inner, (entries, nowMs) => ({
        ...projectRecentlySettledTray(entries, 0),
        generatedAt: iso(nowMs),
      })),
  },
  "the newest thread goes missing": {
    invariant: "trayComplete",
    plant: (inner) =>
      withTray(inner, (entries, nowMs) => {
        const tray = projectRecentlySettledTray(entries, nowMs);
        return { ...tray, items: tray.items.slice(1), total: Math.max(0, tray.total - 1) };
      }),
  },
  "the tray lists oldest first": {
    invariant: "trayOrder",
    plant: (inner) =>
      withTray(inner, (entries, nowMs) => {
        const tray = projectRecentlySettledTray(entries, nowMs);
        return reorder(tray, tray.items.toReversed());
      }),
  },
  "ties list the lower id first": {
    invariant: "trayOrder",
    plant: (inner) =>
      withTray(inner, (entries, nowMs) => {
        const tray = projectRecentlySettledTray(entries, nowMs);
        return reorder(
          tray,
          tray.items.toSorted(
            (left, right) =>
              Date.parse(right.settledAt) - Date.parse(left.settledAt) ||
              (left.entryId < right.entryId ? -1 : 1),
          ),
        );
      }),
  },
  "retention is a day too long": {
    invariant: "retentionWindow",
    plant: (inner) =>
      mapHistory(inner, (history) =>
        history.map((entry) => ({
          ...entry,
          retentionExpiresAt: iso(Date.parse(entry.retentionExpiresAt) + DAY),
        })),
      ),
  },
  "a clock that steps back is recorded as is": {
    invariant: "monotoneTime",
    plant: (inner) => {
      const clockAt = new Map<string, number>();
      const unclamped = (entry: Entry): Entry => {
        const ms = clockAt.get(entry.id);
        return ms === undefined
          ? entry
          : { ...entry, createdAt: iso(ms), retentionExpiresAt: iso(ms + RETENTION) };
      };
      return {
        ...inner,
        record: (attempt) =>
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            const entry = yield* inner.record(attempt);
            if (!clockAt.has(entry.id)) clockAt.set(entry.id, nowMs);
            return unclamped(entry);
          }),
        history: (threadId) =>
          Effect.map(inner.history(threadId), (history) => history.map(unclamped)),
      };
    },
  },
};

const attempt = (
  thread: number,
  outcome: SettlementOutcome,
  extra: Partial<AttemptOp> = {},
): AttemptOp => ({
  _tag: "attempt",
  thread,
  outcome,
  path: 2,
  actor: 0,
  actorThread: null,
  request: null,
  blockers: outcome === "refused" ? ["active_run"] : [],
  reason: null,
  ...extra,
});

/** One scripted history that exposes every planted fault. */
const SCENARIO: ReadonlyArray<Op> = [
  attempt(0, "settled", { request: { key: 0, drift: "none" } }),
  attempt(1, "refused"),
  attempt(1, "cancelled", { reason: "Turn interrupted" }),
  // Settled in the same millisecond as thread 0: a tie broken by entry id.
  attempt(2, "settled"),
  attempt(3, "settled"),
  attempt(3, "reopened"),
  // A retry, then the same request id with a different outcome.
  attempt(0, "settled", { request: { key: 0, drift: "none" } }),
  attempt(0, "refused", { request: { key: 0, drift: "none" }, blockers: ["pr_watch"] }),
  { _tag: "unattributed", thread: 1, missing: "actor" },
  attempt(0, "refused", { blockers: [] }),
  { _tag: "advance", ms: 1_000 },
  attempt(3, "settled"),
  { _tag: "stepBack", ms: 5_000 },
  attempt(1, "refused", { reason: "Owner is reviewing" }),
  // Exactly when the settles of threads 0 and 2 leave the tray.
  { _tag: "expire", thread: 2, delta: 0 },
];

// The property's seed and size, so the coverage and fault checks see the sequences it explores.
const sampledSequences = Arbitrary.sampleEffect(operations, {
  seed: SEED,
  count: RUNS,
  size: MAX_OPS,
});

describe("settlement journal properties", () => {
  it.effect.prop(
    "memory and SQLite journals agree on every result, history and tray, and keep every invariant",
    [operations],
    ([ops]) =>
      Effect.scoped(Effect.flatMap(memoryAndSqlite, (journals) => drive(journals, ops))).pipe(
        Effect.map(assertEquivalent),
      ),
    check(RUNS),
  );

  it.effect("the sampled sequences reach every outcome, request, tray and retention path", () =>
    Effect.gen(function* () {
      const coverage: Coverage = new Map();
      for (const ops of yield* sampledSequences) {
        assertEquivalent(
          yield* Effect.scoped(
            Effect.flatMap(memoryAndSqlite, (journals) => drive(journals, ops, coverage)),
          ),
        );
      }
      for (const key of [
        ...SettlementOutcome.literals.map((outcome) => `appended:${outcome}`),
        "replay",
        "conflict:outcome",
        "conflict:path",
        "conflict:actor",
        "invalid:attempt",
        "invalid:unattributed",
        "clamped",
        "reopen-removed",
        "refusal-kept-settled",
        "expired",
        "expire-boundary:-1",
        "expire-boundary:0",
        "expire-boundary:1",
        "tray-many",
        "tray-tie",
      ]) {
        assert.isAbove(coverage.get(key) ?? 0, 0, `no sampled sequence reached ${key}`);
      }
    }),
  );

  it.effect("both journals keep every invariant through the fault scenario", () =>
    Effect.scoped(Effect.flatMap(memoryAndSqlite, (journals) => drive(journals, SCENARIO))).pipe(
      Effect.map(assertEquivalent),
    ),
  );

  it("plants a fault for every invariant", () => {
    assert.deepStrictEqual(
      new Set(Object.values(FAULTS).map((fault) => fault.invariant)),
      new Set(Object.keys(INVARIANTS)),
    );
  });

  it.effect.each(Object.entries(FAULTS).map(([name, fault]) => ({ name, ...fault })))(
    "$invariant catches a planted fault: $name",
    (fault) =>
      Effect.gen(function* () {
        const scripted = yield* Effect.scoped(
          Effect.flatMap(buildJournal(SettlementJournalMemory.layer), (journal) =>
            drive([fault.plant(journal)], SCENARIO),
          ),
        );
        assert.isTrue(
          scripted[0]!.violations.some((issue) => issue.startsWith(`${fault.invariant}:`)),
          `the scenario did not trip ${fault.invariant}: ${scripted[0]!.violations.join("; ")}`,
        );
        // The randomized sequences find it too, so the property above would have failed.
        let caught = false;
        for (const ops of yield* sampledSequences) {
          const [run] = yield* Effect.scoped(
            Effect.flatMap(buildJournal(SettlementJournalMemory.layer), (journal) =>
              drive([fault.plant(journal)], ops),
            ),
          );
          caught = run!.violations.some((issue) => issue.startsWith(`${fault.invariant}:`));
          if (caught) break;
        }
        assert.isTrue(caught, `no sampled sequence tripped ${fault.invariant}`);
      }),
  );
});
