import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ProgressTripwire,
  TripwireEffectDecision,
  TripwireImpactFrame,
  TripwireKind,
  deriveScopeKey,
  tripwireEpisodeKey,
  type EvaluateTripwiresInput,
  type TripwireAdvance,
  type TripwireAgentMessage,
  type TripwireBasis,
  type TripwireCheckRun,
  type TripwireDelegationAdmission,
  type TripwireEpisode,
  type TripwireLevel,
  type TripwirePullRequestObservations,
  type TripwireRefusalMode,
  type TripwireRepeatedEffect,
  type TripwireThreadObservations,
} from "@t3tools/contracts/jones/progressTripwire";
import { WaitPrimary } from "@t3tools/contracts/jones/threadWait";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { peerSubjectKey, pullRequestSubjectKey, scopeSubjectKey } from "./evaluateTripwires.ts";
import {
  PLANTED_FAULTS,
  PROJECT,
  at,
  realSystem,
  type TripwireSystem,
} from "./progressTripwire.testkit.ts";

// Fixed runs and seed keep these properties deterministic and fast in PR CI.
const CHECK = { runs: 300, seed: 20261211, maxShrinks: 40 } as const;

const integer = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));
const pick = <A>(table: ReadonlyArray<A>) =>
  Arbitrary.map(integer(0, table.length - 1), (index) => table[index]!);
const oneOf = <A>(...choices: ReadonlyArray<Arbitrary.Arbitrary<A>>) =>
  Arbitrary.flatMap(integer(0, choices.length - 1), (index) => choices[index]!);
const listOf = <A>(item: Arbitrary.Arbitrary<A>, maximum: number) =>
  Arbitrary.flatMap(integer(0, maximum), (length) =>
    Arbitrary.array(item, { minLength: length, maxLength: length }),
  );
// Absent about a third of the time; optional properties are omitted rather than undefined.
const sometimes = <A>(item: Arbitrary.Arbitrary<A>) =>
  oneOf<A | undefined>(Arbitrary.Constant(undefined), item, item);
const present = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> =>
  value === undefined ? {} : ({ [key]: value } as Record<K, V>);

const NOW_MINUTES = 600;
const NOW = at(NOW_MINUTES);
// Every generated instant falls before this one.
const AFTER_EVERYTHING = at(NOW_MINUTES + 30);
const THREADS = ["thread-a", "thread-b", "thread-c"].map((id) => ThreadId.make(id));
const PULL_REQUESTS = ["pr-1", "pr-2"];
const HEADS = ["head-1", "head-2", "head-3", "head-4"];
const SCOPES = ["lane-1", "lane-2"].map((lane) =>
  deriveScopeKey(PROJECT, "main", "builder", { explicitScopeKey: lane }),
);
// Offsets from now, in minutes; the first is outside the default 24-hour redelegation window.
const OFFSETS = [-1500, -600, -300, -200, -150, -120, -90, -60, -45, -30, -20, -10, -5, -1, 0, 5];
const UNREADABLE = ["", "soon", "2026-12-11T18:00:00", "2026-02-30T08:00:00Z"];

const offset = pick(OFFSETS);
const time = oneOf(
  ...Array.from({ length: 12 }, () =>
    Arbitrary.map(offset, (minutes) => at(NOW_MINUTES + minutes)),
  ),
  pick(UNREADABLE),
);
const basis = pick<TripwireBasis>(["observed", "observed", "observed", "unknown"]);

const advance = oneOf<TripwireAdvance>(
  Arbitrary.map(
    Arbitrary.all({ checkpointId: pick(["c-1", "c-2"]), at: time, files: pick([0, 1, 3]) }),
    ({ checkpointId, at, files }) => ({
      kind: "checkpoint_diff",
      checkpointId,
      at,
      filesChanged: files,
      linesAdded: files * 2,
      linesRemoved: 0,
    }),
  ),
  Arbitrary.map(
    Arbitrary.all({ pullRequestId: pick(PULL_REQUESTS), headSha: pick(HEADS), at: time }),
    ({ pullRequestId, headSha, at }) => ({ kind: "pr_head_change", pullRequestId, headSha, at }),
  ),
  Arbitrary.map(
    Arbitrary.all({
      kind: pick(["child_result_accepted", "result_request_fulfilled", "inbox_answer"] as const),
      sourceId: pick(["s-1", "s-2"]),
      at: time,
    }),
    (value) => value,
  ),
);

const checkRun = Arbitrary.map(
  Arbitrary.all({
    headSha: pick(HEADS),
    attempt: integer(1, 4),
    requiredState: pick<TripwireCheckRun["requiredState"]>([
      "failure",
      "failure",
      "failure",
      "success",
      "pending",
      "missing",
      "unknown",
    ]),
    observedAt: time,
  }),
  (run): TripwireCheckRun => run,
);
const pullRequest = Arbitrary.map(
  Arbitrary.all({ pullRequestId: pick(PULL_REQUESTS), basis, runs: listOf(checkRun, 7) }),
  (value): TripwirePullRequestObservations => value,
);
const admission = Arbitrary.map(
  Arbitrary.all({
    taskId: pick(["task-1", "task-2", "task-3", "task-4", "task-5", "task-6"]),
    scopeKey: pick(SCOPES),
    admittedAt: time,
  }),
  (value): TripwireDelegationAdmission => value,
);

// Mostly well-formed spans, sometimes still open, rarely unreadable.
const SPAN_STARTS = [-600, -300, -120, -90, -60, -55, -50, -45, -40, -30, -10, 0];
const span = oneOf(
  ...Array.from({ length: 12 }, () =>
    Arbitrary.map(
      Arbitrary.all({
        start: pick(SPAN_STARTS),
        duration: pick([0, 10, 30, 45, 50, 60, 120, 600]),
        open: pick([false, true]),
      }),
      ({ start, duration, open }) => ({
        start: at(NOW_MINUTES + start),
        end: open ? null : at(NOW_MINUTES + start + duration),
      }),
    ),
  ),
  Arbitrary.map(Arbitrary.all({ start: time, end: time }), (value) => value),
);
const runtime = Arbitrary.map(
  Arbitrary.all({
    basis,
    runs: listOf(
      Arbitrary.map(
        Arbitrary.all({ runId: pick(["run-1", "run-2"]), span }),
        ({ runId, span }) => ({
          runId,
          startedAt: span.start,
          endedAt: span.end,
        }),
      ),
      2,
    ),
    waits: listOf(
      Arbitrary.map(
        Arbitrary.all({ primary: pick(WaitPrimary.literals), span }),
        ({ primary, span }) => ({
          primary,
          since: span.start,
          until: span.end,
        }),
      ),
      2,
    ),
    pauses: listOf(
      Arbitrary.map(span, ({ start, end }) => ({
        reason: "rate_limit" as const,
        since: start,
        until: end,
      })),
      1,
    ),
  }),
  (value) => value,
);
const message = Arbitrary.map(
  Arbitrary.all({
    messageId: pick(["m-1", "m-2", "m-3", "m-4", "m-5", "m-6"]),
    toThreadId: pick(THREADS),
    sentAt: time,
    awaited: pick([false, false, false, true]),
  }),
  (value): TripwireAgentMessage => value,
);

const thread = Arbitrary.map(
  Arbitrary.all({
    threadId: pick(THREADS),
    advances: sometimes(Arbitrary.all({ basis, items: listOf(advance, 2) })),
    pullRequests: sometimes(listOf(pullRequest, 2)),
    delegations: sometimes(Arbitrary.all({ basis, admissions: listOf(admission, 6) })),
    runtime: sometimes(runtime),
    agentMessages: sometimes(Arbitrary.all({ basis, sent: listOf(message, 8) })),
  }),
  ({ threadId, ...sections }): TripwireThreadObservations => ({
    threadId,
    ...present("advances", sections.advances),
    ...present("pullRequests", sections.pullRequests),
    ...present("delegations", sections.delegations),
    ...present("runtime", sections.runtime),
    ...present("agentMessages", sections.agentMessages),
  }),
);
// Two threads taking turns, so long exchanges are common rather than a rare accident.
const exchange = Arbitrary.map(
  Arbitrary.all({
    pair: pick([
      [THREADS[0]!, THREADS[1]!],
      [THREADS[1]!, THREADS[2]!],
    ]),
    turns: integer(1, 8),
    start: pick([-120, -60, -30, -10]),
    awaited: pick([false, false, false, true]),
    basis,
    advancesBasis: basis,
  }),
  ({ pair, turns, start, awaited, basis, advancesBasis }) =>
    pair.map((threadId, side): TripwireThreadObservations => ({
      threadId,
      advances: { basis: advancesBasis, items: [] },
      agentMessages: {
        basis,
        sent: Array.from({ length: turns }, (_, turn) => turn)
          .filter((turn) => turn % 2 === side)
          .map((turn) => ({
            messageId: `turn-${turn}`,
            toThreadId: pair[1 - side]!,
            sentAt: at(NOW_MINUTES + start + turn),
            awaited,
          })),
      },
    })),
);
const input = Arbitrary.map(
  Arbitrary.all({
    now: oneOf(...Array.from({ length: 15 }, () => Arbitrary.Constant(NOW)), pick(UNREADABLE)),
    threads: listOf(thread, 4),
    exchange: sometimes(exchange),
  }),
  ({ now, threads, exchange }): EvaluateTripwiresInput => ({
    now,
    threads: [...threads, ...(exchange ?? [])],
  }),
);

const effect = oneOf<TripwireRepeatedEffect>(
  Arbitrary.map(
    Arbitrary.all({ threadId: pick(THREADS), scopeKey: pick(SCOPES) }),
    ({ threadId, scopeKey }) => ({ kind: "delegate_task", threadId, scopeKey }),
  ),
  Arbitrary.map(
    Arbitrary.all({
      threadId: pick(THREADS),
      pullRequestId: pick(PULL_REQUESTS),
      headSha: pick(HEADS),
    }),
    ({ threadId, pullRequestId, headSha }) => ({
      kind: "ci_rerun",
      threadId,
      pullRequestId,
      headSha,
    }),
  ),
);
const request = Arbitrary.all({
  input,
  effect,
  refusal: pick<TripwireRefusalMode>(["refuse_repeat", "refuse_repeat", "off"]),
  override: pick([false, false, true]),
});

function shuffle<A>(values: ReadonlyArray<A>, seed: number): Array<A> {
  const result = [...values];
  let state = seed >>> 0 || 1;
  for (let index = result.length - 1; index > 0; index--) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    const other = state % (index + 1);
    [result[index], result[other]] = [result[other]!, result[index]!];
  }
  return result;
}

/** Reorders every list in the input, as an independent source might report it. */
const reorder = (value: EvaluateTripwiresInput, seed: number): EvaluateTripwiresInput => ({
  now: value.now,
  threads: shuffle(
    value.threads.map((observations, index) => {
      const next = seed + index * 7;
      return {
        threadId: observations.threadId,
        ...present(
          "advances",
          observations.advances && {
            ...observations.advances,
            items: shuffle(observations.advances.items, next + 1),
          },
        ),
        ...present(
          "pullRequests",
          observations.pullRequests &&
            shuffle(
              observations.pullRequests.map((entry, inner) => ({
                ...entry,
                runs: shuffle(entry.runs, next + inner + 2),
              })),
              next + 3,
            ),
        ),
        ...present(
          "delegations",
          observations.delegations && {
            ...observations.delegations,
            admissions: shuffle(observations.delegations.admissions, next + 4),
          },
        ),
        ...present(
          "runtime",
          observations.runtime && {
            ...observations.runtime,
            runs: shuffle(observations.runtime.runs, next + 5),
            waits: shuffle(observations.runtime.waits, next + 6),
            pauses: shuffle(observations.runtime.pauses, next + 7),
          },
        ),
        ...present(
          "agentMessages",
          observations.agentMessages && {
            ...observations.agentMessages,
            sent: shuffle(observations.agentMessages.sent, next + 8),
          },
        ),
      };
    }),
    seed,
  ),
});

const markUnknown = (value: EvaluateTripwiresInput): EvaluateTripwiresInput => ({
  ...value,
  threads: value.threads.map((observations) => ({
    threadId: observations.threadId,
    ...present("advances", observations.advances && { ...observations.advances, basis: "unknown" }),
    ...present(
      "pullRequests",
      observations.pullRequests?.map((entry) => ({ ...entry, basis: "unknown" as const })),
    ),
    ...present(
      "delegations",
      observations.delegations && { ...observations.delegations, basis: "unknown" },
    ),
    ...present("runtime", observations.runtime && { ...observations.runtime, basis: "unknown" }),
    ...present(
      "agentMessages",
      observations.agentMessages && { ...observations.agentMessages, basis: "unknown" },
    ),
  })),
});

const CANARY = "CANARY-free-text-must-not-be-read";
const TEXT_FIELDS = ["title", "body", "text", "message", "diff", "summary", "label", "prompt"];
/** Adds free-text fields to every object, as a careless adapter might pass them through. */
const taint = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(taint);
  if (value === null || typeof value !== "object") return value;
  return {
    ...Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, taint(inner)])),
    ...Object.fromEntries(TEXT_FIELDS.map((field) => [field, `${CANARY}:${field}`])),
  };
};

const isTripwire = Schema.is(ProgressTripwire);
const isDecision = Schema.is(TripwireEffectDecision);
const isFrame = Schema.is(TripwireImpactFrame);
const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
// Thread, then TW-1 to TW-4, then subject.
const compareTripwires = (left: ProgressTripwire, right: ProgressTripwire) =>
  compareText(left.threadId, right.threadId) ||
  TripwireKind.literals.indexOf(left.kind) - TripwireKind.literals.indexOf(right.kind) ||
  compareText(left.subjectKey, right.subjectKey);

const isRepeat = (value: EvaluateTripwiresInput, proposed: TripwireRepeatedEffect) => {
  const own = value.threads.filter(({ threadId }) => threadId === proposed.threadId);
  return proposed.kind === "delegate_task"
    ? own.some(({ delegations }) =>
        delegations?.admissions.some(({ scopeKey }) => scopeKey === proposed.scopeKey),
      )
    : own.some(({ pullRequests }) =>
        pullRequests?.some(
          ({ pullRequestId, runs }) =>
            pullRequestId === proposed.pullRequestId &&
            runs.some(({ headSha }) => headSha === proposed.headSha),
        ),
      );
};

/** INV-25: an unknown basis never trips, and unobserving every section clears everything. */
const inv25 = (system: TripwireSystem) => (value: EvaluateTripwiresInput) =>
  system.evaluate(value).every(({ basis, level }) => basis === "observed" || level === "clear") &&
  system
    .evaluate(markUnknown(value))
    .every(({ basis, level }) => basis === "unknown" && level === "clear");

const EPISODE_SUBJECTS = [
  { threadId: THREADS[0]!, kind: "ci_review_streak", subjectKey: pullRequestSubjectKey("pr-1") },
  { threadId: THREADS[0]!, kind: "message_cycle", subjectKey: peerSubjectKey("thread-b") },
  { threadId: THREADS[1]!, kind: "stalled_advance", subjectKey: "active_clock" },
] as const;
const STATES: ReadonlyArray<{
  readonly level: TripwireLevel;
  readonly basis: TripwireBasis;
} | null> = [
  null,
  { level: "clear", basis: "observed" },
  { level: "advised", basis: "observed" },
  { level: "open", basis: "observed" },
  { level: "open", basis: "observed" },
  { level: "clear", basis: "unknown" },
];
const COUNT_FOR = { clear: 0, advised: 2, open: 3 } as const;
const episodeTicks = listOf(
  Arbitrary.array(pick(STATES), {
    minLength: EPISODE_SUBJECTS.length,
    maxLength: EPISODE_SUBJECTS.length,
  }),
  12,
);

/**
 * INV-26: a frame exactly at each transition into `open` with no episode open, none on `advised`
 * or repeated `open`, and only an observed `clear` ends an episode.
 */
const inv26 =
  (system: TripwireSystem) => (ticks: ReadonlyArray<ReadonlyArray<(typeof STATES)[number]>>) => {
    let episodes: ReadonlyArray<TripwireEpisode> = [];
    const active = new Set<string>();
    for (const [index, states] of ticks.entries()) {
      const tripwires = EPISODE_SUBJECTS.flatMap((subject, position) => {
        const state = states[position];
        return state === null || state === undefined
          ? []
          : [
              {
                ...subject,
                level: state.level,
                count: COUNT_FOR[state.level],
                threshold: 3,
                since: at(index),
                lastAdvanceAt: null,
                basis: state.basis,
              } satisfies ProgressTripwire,
            ];
      });
      const step = system.step(episodes, tripwires, at(index));
      const expected: Array<string> = [];
      for (const tripwire of tripwires) {
        const key = tripwireEpisodeKey(tripwire);
        if (tripwire.basis !== "observed") continue;
        if (tripwire.level === "open" && !active.has(key)) {
          active.add(key);
          expected.push(key);
        } else if (tripwire.level === "clear") {
          active.delete(key);
        }
      }
      if (
        !sameJson(
          step.frames.map(({ tripwire }) => tripwireEpisodeKey(tripwire)),
          expected,
        )
      ) {
        return false;
      }
      if (!step.frames.every(isFrame)) return false;
      if (!sameJson(step.episodes.map(tripwireEpisodeKey).toSorted(), [...active].toSorted())) {
        return false;
      }
      episodes = step.episodes;
    }
    return true;
  };

/** INV-26 end to end: a repeated evaluation raises nothing new. */
const inv26Repeated = (system: TripwireSystem) => (value: EvaluateTripwiresInput) => {
  const tripwires = system.evaluate(value);
  const first = system.step([], tripwires, value.now);
  const second = system.step(first.episodes, tripwires, value.now);
  return (
    first.frames.length ===
      tripwires.filter(({ level, basis }) => level === "open" && basis === "observed").length &&
    second.frames.length === 0
  );
};

/** INV-27: free text passed alongside the inputs changes nothing and never reaches the output. */
const inv27 = (system: TripwireSystem) => (value: EvaluateTripwiresInput) => {
  const tainted = taint(value) as EvaluateTripwiresInput;
  const output = system.evaluate(tainted);
  return sameJson(output, system.evaluate(value)) && !JSON.stringify(output).includes(CANARY);
};
const inv27Decisions =
  (system: TripwireSystem) =>
  (value: {
    input: EvaluateTripwiresInput;
    effect: TripwireRepeatedEffect;
    refusal: TripwireRefusalMode;
    override: boolean;
  }) => {
    const tainted = system.decide({
      ...value,
      input: taint(value.input) as EvaluateTripwiresInput,
      effect: taint(value.effect) as TripwireRepeatedEffect,
    });
    return sameJson(tainted, system.decide(value)) && !JSON.stringify(tainted).includes(CANARY);
  };

/**
 * INV-28: decisions only admit or refuse. A refusal needs refusal mode, names the exact repeated
 * effect's own tripwire, and always yields to the explicit override; the input is never changed.
 */
const inv28 =
  (system: TripwireSystem) =>
  (value: {
    input: EvaluateTripwiresInput;
    effect: TripwireRepeatedEffect;
    refusal: TripwireRefusalMode;
    override: boolean;
  }) => {
    const before = JSON.stringify(value.input);
    const decision = system.decide(value);
    if (JSON.stringify(value.input) !== before || !isDecision(decision)) return false;
    if (value.refusal === "off" && decision.outcome !== "admitted") return false;
    if (value.override && decision.outcome === "refused") return false;
    if (decision.outcome !== "admitted") {
      const subject =
        value.effect.kind === "delegate_task"
          ? { kind: "redelegation", subjectKey: scopeSubjectKey(value.effect.scopeKey) }
          : {
              kind: "ci_review_streak",
              subjectKey: pullRequestSubjectKey(value.effect.pullRequestId),
            };
      if (
        decision.tripwire.threadId !== value.effect.threadId ||
        decision.tripwire.kind !== subject.kind ||
        decision.tripwire.subjectKey !== subject.subjectKey ||
        !isRepeat(value.input, value.effect)
      ) {
        return false;
      }
    }
    return (
      decision.outcome !== "refused" ||
      system.decide({ ...value, override: true }).outcome === "admitted_by_override"
    );
  };

/** INV-29: a later advance clears TW-3 and TW-4, and a later green clears TW-1, in one evaluation. */
const inv29 =
  (system: TripwireSystem) =>
  ({ input: value, threadId }: { input: EvaluateTripwiresInput; threadId: ThreadId }) => {
    const advanced: EvaluateTripwiresInput = {
      ...value,
      threads: [
        ...value.threads,
        {
          threadId,
          advances: {
            basis: "observed",
            items: [{ kind: "inbox_answer", sourceId: "answer", at: AFTER_EVERYTHING }],
          },
          pullRequests: PULL_REQUESTS.map((pullRequestId) => ({
            pullRequestId,
            basis: "observed",
            runs: [
              {
                headSha: "head-green",
                attempt: 1,
                requiredState: "success",
                observedAt: AFTER_EVERYTHING,
              },
            ],
          })),
        },
      ],
    };
    return system.evaluate(advanced).every((tripwire) => {
      const touches =
        tripwire.kind === "message_cycle"
          ? tripwire.threadId === threadId || tripwire.subjectKey === peerSubjectKey(threadId)
          : tripwire.threadId === threadId && tripwire.kind !== "redelegation";
      return (
        !touches ||
        (tripwire.level === "clear" && (tripwire.basis === "unknown" || tripwire.count === 0))
      );
    });
  };

const advancedInput = Arbitrary.all({ input, threadId: pick(THREADS) });

const check = <A>(arbitrary: Arbitrary.Arbitrary<A>, property: (value: A) => boolean) =>
  Arbitrary.checkEffect(
    arbitrary,
    (value) => {
      try {
        return property(value);
      } catch {
        return false;
      }
    },
    CHECK,
  );

const INVARIANTS = {
  "INV-25 an unknown basis never trips": [input, inv25],
  "INV-26 one Impact Frame per episode": [episodeTicks, inv26],
  "INV-26 a repeated evaluation raises nothing": [input, inv26Repeated],
  "INV-27 evaluation reads no free text": [input, inv27],
  "INV-27 decisions read no free text": [request, inv27Decisions],
  "INV-28 refusal is narrow and always overridable": [request, inv28],
  "INV-29 an advance or a green clears within one evaluation": [advancedInput, inv29],
} as const;

type InvariantName = keyof typeof INVARIANTS;
const run = (name: InvariantName, system: TripwireSystem) => {
  const [arbitrary, property] = INVARIANTS[name] as unknown as readonly [
    Arbitrary.Arbitrary<unknown>,
    (system: TripwireSystem) => (value: unknown) => boolean,
  ];
  return check(arbitrary, property(system));
};

const INVARIANT_CASES = (Object.keys(INVARIANTS) as Array<InvariantName>).map((name) => ({ name }));

describe("W25 progress tripwire invariants", () => {
  it.effect.each(INVARIANT_CASES)("$name", ({ name }) =>
    Effect.map(run(name, realSystem), (result) => {
      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
      expect(result._tag).toBe("Passed");
    }),
  );

  it.effect("is deterministic, ignores input order and always satisfies the contract", () =>
    Effect.map(
      check(Arbitrary.all({ input, seed: integer(0, 1_000_000) }), ({ input, seed }) => {
        const tripwires = realSystem.evaluate(input);
        const keys = tripwires.map(tripwireEpisodeKey);
        return (
          tripwires.every(isTripwire) &&
          new Set(keys).size === keys.length &&
          sameJson(tripwires, tripwires.toSorted(compareTripwires)) &&
          sameJson(realSystem.evaluate(reorder(input, seed)), tripwires) &&
          sameJson(realSystem.evaluate(input), tripwires)
        );
      }),
      (result) => expect(Arbitrary.formatCheckFailure(result)).toBeUndefined(),
    ),
  );

  it.effect("generates every level of every kind on an observed basis", () => {
    const seen = new Set<string>();
    return Effect.map(
      check(input, (value) => {
        for (const { kind, level, basis } of realSystem.evaluate(value)) {
          if (basis === "observed") seen.add(`${kind}:${level}`);
        }
        return true;
      }),
      () =>
        expect([...seen].toSorted()).toEqual(
          TripwireKind.literals
            .flatMap((kind) => ["advised", "clear", "open"].map((level) => `${kind}:${level}`))
            .toSorted(),
        ),
    );
  });
});

// Each invariant must be falsified by at least one plausible regression it exists to catch.
const CAUGHT_BY: ReadonlyArray<{
  readonly name: InvariantName;
  readonly fault: keyof typeof PLANTED_FAULTS;
}> = [
  { name: "INV-25 an unknown basis never trips", fault: "tripsOnUnknownBasis" },
  { name: "INV-26 one Impact Frame per episode", fault: "framesEveryOpenTick" },
  { name: "INV-26 one Impact Frame per episode", fault: "framesOnAdvised" },
  { name: "INV-26 one Impact Frame per episode", fault: "unknownEndsEpisode" },
  { name: "INV-26 a repeated evaluation raises nothing", fault: "framesEveryOpenTick" },
  { name: "INV-27 evaluation reads no free text", fault: "leaksExcessFields" },
  { name: "INV-27 decisions read no free text", fault: "leaksIntoDecisions" },
  { name: "INV-28 refusal is narrow and always overridable", fault: "overrideIgnored" },
  { name: "INV-28 refusal is narrow and always overridable", fault: "refusalIgnoresMode" },
  { name: "INV-28 refusal is narrow and always overridable", fault: "refusesWhenAdvised" },
  { name: "INV-28 refusal is narrow and always overridable", fault: "refusesOtherEffects" },
  { name: "INV-29 an advance or a green clears within one evaluation", fault: "greenDoesNotClear" },
  {
    name: "INV-29 an advance or a green clears within one evaluation",
    fault: "advancesIgnoredByStall",
  },
  {
    name: "INV-29 an advance or a green clears within one evaluation",
    fault: "advancesIgnoredByCycles",
  },
];

describe("W25 progress tripwire invariants catch planted faults", () => {
  it.effect.each(CAUGHT_BY)("$name catches $fault", ({ name, fault }) =>
    Effect.map(run(name, PLANTED_FAULTS[fault](realSystem)), (result) =>
      expect(result._tag).toBe("Falsified"),
    ),
  );

  it("covers every invariant", () => {
    expect(new Set(CAUGHT_BY.map(({ name }) => name))).toEqual(new Set(Object.keys(INVARIANTS)));
  });
});
