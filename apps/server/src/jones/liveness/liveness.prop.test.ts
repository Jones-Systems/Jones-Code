import { ObligationKind } from "@t3tools/contracts/jones/threadWait";
import { assert, describe, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  LIVENESS_SWEEP_STALE_AFTER_MS,
  buildLivenessHealthSnapshot,
  type LivenessHealthSnapshot,
  type LivenessHealthSnapshotInput,
} from "./LivenessHealthSnapshot.ts";
import {
  RESTART_BACKOFF_BASE_MS,
  RESTART_BACKOFF_CAP_MS,
  ReactorId,
  STALE_AFTER_MISSED_BEATS,
  evaluateBoot,
  evaluateReactor,
  isValidBeatEveryMs,
  make,
  restartDelayMs,
  sortKinds,
  type LivenessFinding,
  type ReactorForker,
  type ReactorHealth,
  type ReactorRecord,
  type ReactorRequirement,
  type RecordedReactorState,
} from "./ReactorRegistry.ts";

// Fixed seed: every run explores the same inputs, so a failure always replays.
const SEED = 0x1_6c16;
const check = (runs: number) => ({ arbitrary: { seed: SEED, runs }, timeout: 20_000 });

const int = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));
const pick = <const A>(values: ReadonlyArray<A>) =>
  Arbitrary.map(int(0, values.length - 1), (index) => values[index]!);
const subset = <A>(values: ReadonlyArray<A>) =>
  Arbitrary.map(
    Arbitrary.array(Arbitrary.schema(Schema.Boolean), {
      minLength: values.length,
      maxLength: values.length,
    }),
    (keep) => values.filter((_, index) => keep[index]),
  );

const RECORDED_STATES = ["unstarted", "running", "restarting", "failed"] as const;
const ANOMALOUS_BEATS = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 86_400_001] as const;
const ANOMALOUS_TIMES = [null, Number.NaN, Number.NEGATIVE_INFINITY] as const;
const IDS = ["a", "b", "c", "d"].map((id) => ReactorId.make(id));

const recordOf = (
  state: RecordedReactorState,
  beatEveryMs: number,
  lastLifeAt: number | null,
  serves: ReadonlyArray<ObligationKind> = ["delegated_task"],
  id = IDS[0]!,
): ReactorRecord => ({
  spec: { id, serves, mode: "event", beatEveryMs, restart: "supervised" },
  state,
  lastLifeAt,
  lastBeatAt: lastLifeAt,
  processedCount: 0,
  restartCount: 0,
  lastError: null,
});

// Each invariant returns its first violation, or null. The implementation must never violate one;
// each planted fault below must, which proves the invariants can fail.
type Evaluate = typeof evaluateReactor;

const reactorViolation = (record: ReactorRecord, now: number, evaluate: Evaluate) => {
  const { health, finding } = evaluate(record, now);
  const beat = record.spec.beatEveryMs;
  const life = record.lastLifeAt;
  const trusted =
    isValidBeatEveryMs(beat) &&
    Number.isFinite(now) &&
    life !== null &&
    Number.isFinite(life) &&
    now >= life;
  const failing = health.state === "stale" || health.state === "failed";
  if ((health.recoveryCode === "RC-16") !== failing) return "RC-16 iff stale or failed";
  if ((finding !== null) !== failing) return "a finding iff RC-16";
  if (finding !== null && finding.kinds.join() !== sortKinds(record.spec.serves).join()) {
    return "a finding names the kinds the reactor serves";
  }
  if (!Number.isSafeInteger(health.missedBeats) || health.missedBeats < 0) {
    return "missedBeats is a whole, non-negative count";
  }
  if (record.state === "unstarted") return health.state === "unstarted" ? null : "unstarted kept";
  if (record.state === "failed") return health.state === "failed" ? null : "failed stays failed";
  if (!trusted) {
    return health.state === "stale" && finding?.reason === "clock_anomaly"
      ? null
      : "an untrustworthy time fails closed";
  }
  const elapsed = now - life;
  if (elapsed > STALE_AFTER_MISSED_BEATS * beat) {
    return health.state === "stale" && finding?.reason === "missed_beats"
      ? null
      : "stale after three missed beats";
  }
  if (health.state !== record.state) return "live within three beats";
  return health.missedBeats === Math.floor(elapsed / beat) ? null : "missedBeats counts intervals";
};

type Build = typeof buildLivenessHealthSnapshot;

const snapshotViolation = (input: LivenessHealthSnapshotInput, build: Build) => {
  const snapshot: LivenessHealthSnapshot = build(input);
  const { now, sweep } = input;
  const stale =
    sweep === null ||
    sweep === undefined ||
    !Number.isFinite(now) ||
    !Number.isFinite(sweep.sweptAt) ||
    sweep.sweptAt > now ||
    now - sweep.sweptAt > LIVENESS_SWEEP_STALE_AFTER_MS;
  if (snapshot.sweepStale !== stale) return "sweepStale follows the sweep's age";
  if (stale) {
    if (snapshot.status !== "health check stale") return "a stale sweep is never healthy";
    return snapshot.unknownKinds.length === ObligationKind.literals.length
      ? null
      : "a stale sweep vouches for no kind";
  }
  const degrading =
    !sweep.bootAsserted ||
    sweep.findings.length > 0 ||
    sweep.reactors.some((reactor) => reactor.state !== "running" || reactor.recoveryCode !== null);
  if (snapshot.status !== (degrading ? "degraded" : "healthy")) return "healthy only when clean";
  const unknown = new Set(snapshot.unknownKinds);
  const expected = [
    ...sweep.findings.flatMap((entry) => entry.kinds),
    ...sweep.reactors
      .filter((reactor) => reactor.state !== "running" || reactor.recoveryCode !== null)
      .flatMap((reactor) => reactor.serves),
  ];
  return expected.every((kind) => unknown.has(kind)) ? null : "unvouched kinds are unknown";
};

const bootViolation = (
  records: ReadonlyMap<ReactorId, ReactorRecord>,
  required: ReadonlyArray<ReactorRequirement>,
  evaluate: typeof evaluateBoot,
) => {
  const assertion = evaluate(records, required);
  const missing = new Set(
    required
      .filter(({ reactorId }) => (records.get(reactorId)?.state ?? "unstarted") === "unstarted")
      .map(({ reactorId }) => reactorId),
  );
  if (assertion.booted !== (missing.size === 0)) return "booted iff no required reactor is missing";
  if (assertion.findings.length !== missing.size) return "one finding per missing reactor";
  for (const entry of assertion.findings) {
    if (!missing.has(entry.reactorId) || entry.recoveryCode !== "RC-16") return "RC-16 per miss";
    const record = records.get(entry.reactorId);
    if (entry.reason !== (record === undefined ? "not_forked" : "not_started")) return "reason";
    const kinds = [
      ...required
        .filter(({ reactorId }) => reactorId === entry.reactorId)
        .flatMap(({ kinds: served }) => served),
      ...(record?.spec.serves ?? []),
    ];
    if (!kinds.every((kind) => entry.kinds.includes(kind))) return "a miss names every kind";
  }
  const unknown = sortKinds(assertion.findings.flatMap((entry) => entry.kinds));
  return unknown.join() === assertion.unknownKinds.join() ? null : "unknownKinds is the union";
};

const beatEveryMs = Arbitrary.flatMap(int(0, 4), (choice) =>
  choice === 0 ? pick<number>(ANOMALOUS_BEATS) : int(1, 120_000),
);
// Times cluster on the three-beat boundary, so the off-by-one is explored on every run.
const reactorInput = Arbitrary.flatMap(
  Arbitrary.all([pick(RECORDED_STATES), beatEveryMs, int(0, 1_000_000_000), int(0, 6)]),
  ([state, beat, life, shape]) =>
    Arbitrary.map(int(-50_000, 500_000), (offset): [ReactorRecord, number] => {
      const boundary = STALE_AFTER_MISSED_BEATS * beat;
      switch (shape) {
        case 0:
          return [recordOf(state, beat, life), life + boundary];
        case 1:
          return [recordOf(state, beat, life), life + boundary + 1];
        case 2:
          return [recordOf(state, beat, ANOMALOUS_TIMES[Math.abs(offset) % 3] ?? null), life];
        case 3:
          return [recordOf(state, beat, life), [Number.NaN, Number.POSITIVE_INFINITY][offset & 1]!];
        default:
          return [recordOf(state, beat, life), life + offset];
      }
    }),
);

const KINDS = ["delegated_task", "pr_checks", "pr_merge", "owner_question", "goal"] as const;
const healthArb = Arbitrary.map(
  Arbitrary.all([
    pick(IDS),
    pick(["unstarted", "running", "restarting", "stale", "failed"] as const),
    subset(KINDS),
    int(0, 3),
  ]),
  ([id, state, serves, code]): ReactorHealth => ({
    id,
    serves,
    mode: "event",
    restart: "supervised",
    state,
    lastBeatAt: null,
    missedBeats: 0,
    processedCount: 0,
    restartCount: 0,
    lastError: null,
    // Mostly consistent with the state, sometimes contradicting it, as a faulty sweep might.
    recoveryCode:
      code === 0
        ? state === "running"
          ? "RC-16"
          : null
        : state === "stale" || state === "failed"
          ? "RC-16"
          : null,
  }),
);
const findingArb = Arbitrary.map(
  Arbitrary.all([pick(IDS), pick(["not_forked", "missed_beats"] as const), subset(KINDS)]),
  ([reactorId, reason, kinds]): LivenessFinding => ({
    recoveryCode: "RC-16",
    reactorId,
    reason,
    kinds,
  }),
);
const NOW = 2_000_000_000;
const snapshotInput = Arbitrary.flatMap(int(0, 9), (shape) =>
  shape === 0
    ? pick<LivenessHealthSnapshotInput>([
        { now: NOW, sweep: null },
        { now: NOW, sweep: undefined },
      ])
    : Arbitrary.map(
        Arbitrary.all([
          pick<number>([
            -1,
            0,
            LIVENESS_SWEEP_STALE_AFTER_MS,
            LIVENESS_SWEEP_STALE_AFTER_MS + 1,
            Number.NaN,
          ]),
          int(-1_000, 120_000),
          Arbitrary.schema(Schema.Boolean),
          Arbitrary.array(healthArb, { maxLength: 4 }),
          Arbitrary.array(findingArb, { maxLength: 2 }),
          int(0, 3),
        ]),
        ([edgeAge, age, bootAsserted, reactors, findings, mix]): LivenessHealthSnapshotInput => ({
          now: NOW,
          sweep: {
            sweptAt: NOW - (shape < 5 ? edgeAge : age),
            bootAsserted: mix === 0 ? bootAsserted : true,
            reactors:
              mix <= 1
                ? reactors
                : reactors.map((reactor) => ({ ...reactor, state: "running", recoveryCode: null })),
            findings: mix <= 1 ? findings : [],
          },
        }),
      ),
);

const recordsArb = Arbitrary.map(
  Arbitrary.all([
    Arbitrary.array(pick(RECORDED_STATES), { minLength: IDS.length, maxLength: IDS.length }),
    subset(IDS),
  ]),
  ([states, registered]) =>
    new Map(
      registered.map((id, index) => [
        id,
        recordOf(states[index]!, 1_000, 0, [KINDS[index % KINDS.length]!], id),
      ]),
    ) as ReadonlyMap<ReactorId, ReactorRecord>,
);
const requiredArb = Arbitrary.array(
  Arbitrary.map(Arbitrary.all([pick(IDS), subset(KINDS)]), ([reactorId, kinds]) => ({
    reactorId,
    kinds,
  })),
  { maxLength: 6 },
);

describe("liveness invariants (properties)", () => {
  it.prop(
    "a reactor is RC-16 stale past three missed beats or on any time anomaly, else as recorded",
    [reactorInput],
    ([[record, now]]) => {
      assert.isNull(reactorViolation(record, now, evaluateReactor));
    },
    check(2_000),
  );

  it.prop(
    "a snapshot is healthy only for a fresh, booted, clean sweep, and never when stale",
    [snapshotInput],
    ([input]) => {
      assert.isNull(snapshotViolation(input, buildLivenessHealthSnapshot));
    },
    check(2_000),
  );

  it.prop(
    "a snapshot does not depend on the order of its reactors or findings",
    [snapshotInput],
    ([input]) => {
      if (input.sweep === null || input.sweep === undefined) return;
      const reversed = {
        ...input,
        sweep: {
          ...input.sweep,
          reactors: input.sweep.reactors.toReversed(),
          findings: input.sweep.findings.toReversed(),
        },
      };
      // Equal ids keep input order, so compare with duplicates removed.
      const ids = input.sweep.reactors.map((reactor) => reactor.id);
      const findingKeys = input.sweep.findings.map((entry) => `${entry.reactorId}:${entry.reason}`);
      if (new Set(ids).size !== ids.length || new Set(findingKeys).size !== findingKeys.length) {
        return;
      }
      assert.deepStrictEqual(
        buildLivenessHealthSnapshot(reversed),
        buildLivenessHealthSnapshot(input),
      );
    },
    check(500),
  );

  it.prop(
    "boot holds exactly when every required reactor is registered and started",
    [recordsArb, requiredArb],
    ([records, required]) => {
      assert.isNull(bootViolation(records, required, evaluateBoot));
    },
    check(1_000),
  );

  it.prop(
    "restart backoff doubles from the base and never exceeds the cap",
    [int(-10, 10_000)],
    ([failures]) => {
      const delay = restartDelayMs(failures);
      assert.isAtLeast(delay, RESTART_BACKOFF_BASE_MS);
      assert.isAtMost(delay, RESTART_BACKOFF_CAP_MS);
      assert.isAtLeast(restartDelayMs(failures + 1), delay);
    },
    check(500),
  );

  // Registration order with repeated ids: only each id's first fork may register or run.
  const forkNow: ReactorForker = (supervisor) => Effect.forkScoped(supervisor).pipe(Effect.asVoid);
  it.effect.prop(
    "registers each id once and rejects every later fork of it",
    [Arbitrary.array(pick(IDS), { maxLength: 12 })],
    ([sequence]) =>
      Effect.gen(function* () {
        const registry = yield* make({ fork: forkNow });
        const outcomes: Array<boolean> = [];
        for (const [index, id] of sequence.entries()) {
          const exit = yield* registry
            .fork(
              {
                id,
                serves: [KINDS[index % KINDS.length]!],
                mode: "sweep",
                beatEveryMs: 1_000,
                restart: "process",
              },
              Effect.never,
            )
            .pipe(Effect.exit);
          outcomes.push(Exit.isSuccess(exit));
        }
        const firsts = sequence.map((id, index) => sequence.indexOf(id) === index);
        assert.deepStrictEqual(outcomes, firsts);
        const health = yield* registry.health();
        assert.deepStrictEqual(
          health.map((reactor) => reactor.id),
          [...new Set(sequence)].toSorted(),
        );
        // The first registration's spec is the one kept.
        for (const reactor of health) {
          assert.deepStrictEqual(reactor.serves, [
            KINDS[sequence.indexOf(reactor.id) % KINDS.length]!,
          ]);
        }
      }).pipe(Effect.scoped),
    check(200),
  );
});

// Planted faults are plausible wrong implementations. Each must break an invariant on this fixed
// corpus; one that slipped through would show the invariants cannot fail.
const reactorCorpus: ReadonlyArray<[ReactorRecord, number]> = RECORDED_STATES.flatMap((state) =>
  [1, 1_000, 30_000, ...ANOMALOUS_BEATS].flatMap((beat) =>
    [0, 5_000, ...ANOMALOUS_TIMES].flatMap((life) =>
      [-1, 0, 1, 3 * beat - 1, 3 * beat, 3 * beat + 1, 10 * beat, Number.NaN].map(
        (offset): [ReactorRecord, number] => [recordOf(state, beat, life), (life ?? 0) + offset],
      ),
    ),
  ),
);

const reactorFaults: Record<string, Evaluate> = {
  "stale at exactly three beats": (record, now) => {
    const result = evaluateReactor(record, now);
    const life = record.lastLifeAt ?? Number.NaN;
    return record.state === "running" && now - life === 3 * record.spec.beatEveryMs
      ? evaluateReactor({ ...record, lastLifeAt: life - 1 }, now)
      : result;
  },
  "allows a fourth missed beat": (record, now) =>
    evaluateReactor(
      record,
      now - record.spec.beatEveryMs > (record.lastLifeAt ?? 0)
        ? now - record.spec.beatEveryMs
        : now,
    ),
  "trusts a clock that went backwards": (record, now) =>
    evaluateReactor(record, Math.max(now, record.lastLifeAt ?? now)),
  "trusts a reactor with no recorded start": (record, now) =>
    evaluateReactor(record.lastLifeAt === null ? { ...record, lastLifeAt: now } : record, now),
  "trusts an impossible beat interval": (record, now) =>
    evaluateReactor(
      isValidBeatEveryMs(record.spec.beatEveryMs)
        ? record
        : { ...record, spec: { ...record.spec, beatEveryMs: 1_000 } },
      now,
    ),
  "drops the finding of a stale reactor": (record, now) => {
    const result = evaluateReactor(record, now);
    return result.health.state === "stale" ? { ...result, finding: null } : result;
  },
  "revives a failed reactor that beat recently": (record, now) =>
    evaluateReactor(record.state === "failed" ? { ...record, state: "running" } : record, now),
  "reports staleness without RC-16": (record, now) => {
    const result = evaluateReactor(record, now);
    return result.health.state === "stale"
      ? { ...result, health: { ...result.health, recoveryCode: null } }
      : result;
  },
};

const snapshotCorpus: ReadonlyArray<LivenessHealthSnapshotInput> = [
  { now: NOW, sweep: null },
  { now: NOW, sweep: undefined },
  ...[-1, 0, LIVENESS_SWEEP_STALE_AFTER_MS, LIVENESS_SWEEP_STALE_AFTER_MS + 1, Number.NaN].flatMap(
    (age) =>
      [true, false].flatMap((bootAsserted) =>
        (["running", "restarting", "failed"] as const).flatMap((state) =>
          [
            [],
            [
              {
                recoveryCode: "RC-16" as const,
                reactorId: IDS[1]!,
                reason: "not_forked" as const,
                kinds: ["goal" as const],
              },
            ],
          ].map((findings): LivenessHealthSnapshotInput => ({
            now: NOW,
            sweep: {
              sweptAt: NOW - age,
              bootAsserted,
              reactors: [
                {
                  id: IDS[0]!,
                  serves: ["pr_checks"],
                  mode: "event",
                  restart: "supervised",
                  state,
                  lastBeatAt: null,
                  missedBeats: 0,
                  processedCount: 0,
                  restartCount: 0,
                  lastError: null,
                  recoveryCode: state === "failed" ? "RC-16" : null,
                },
              ],
              findings,
            },
          })),
        ),
      ),
  ),
];

const snapshotFaults: Record<string, Build> = {
  "ignores the sweep's age": (input) =>
    buildLivenessHealthSnapshot(
      input.sweep ? { ...input, sweep: { ...input.sweep, sweptAt: input.now } } : input,
    ),
  "allows one extra millisecond": (input) =>
    buildLivenessHealthSnapshot(
      input.sweep && input.now - input.sweep.sweptAt === LIVENESS_SWEEP_STALE_AFTER_MS + 1
        ? { ...input, sweep: { ...input.sweep, sweptAt: input.sweep.sweptAt + 1 } }
        : input,
    ),
  "reads a missing sweep as an empty healthy one": (input) =>
    buildLivenessHealthSnapshot(
      input.sweep
        ? input
        : {
            ...input,
            sweep: { sweptAt: input.now, bootAsserted: true, reactors: [], findings: [] },
          },
    ),
  "trusts findings and ignores reactor states": (input) =>
    buildLivenessHealthSnapshot(
      input.sweep
        ? {
            ...input,
            sweep: {
              ...input.sweep,
              reactors: input.sweep.reactors.map((reactor) =>
                input.sweep!.findings.some((entry) => entry.reactorId === reactor.id)
                  ? reactor
                  : { ...reactor, state: "running" as const, recoveryCode: null },
              ),
            },
          }
        : input,
    ),
  "ignores whether boot was asserted": (input) =>
    buildLivenessHealthSnapshot(
      input.sweep ? { ...input, sweep: { ...input.sweep, bootAsserted: true } } : input,
    ),
  "keeps vouching for kinds when stale": (input) => {
    const snapshot = buildLivenessHealthSnapshot(input);
    return snapshot.sweepStale ? { ...snapshot, unknownKinds: [] } : snapshot;
  },
};

const recordsCorpus: ReadonlyArray<ReadonlyMap<ReactorId, ReactorRecord>> = [
  new Map(),
  ...RECORDED_STATES.map(
    (state) =>
      new Map([[IDS[0]!, recordOf(state, 1_000, 0, ["goal"])]]) as ReadonlyMap<
        ReactorId,
        ReactorRecord
      >,
  ),
];
const requiredCorpus: ReadonlyArray<ReadonlyArray<ReactorRequirement>> = [
  [],
  [{ reactorId: IDS[0]!, kinds: ["pr_checks"] }],
  [
    { reactorId: IDS[0]!, kinds: ["pr_checks"] },
    { reactorId: IDS[1]!, kinds: ["delegated_task"] },
  ],
];

const bootFaults: Record<string, typeof evaluateBoot> = {
  "checks registration only": (records, required) =>
    evaluateBoot(
      new Map([...records].map(([id, record]) => [id, { ...record, state: "running" as const }])),
      required,
    ),
  "forgets the kinds of a reactor nothing forked": (records, required) => {
    const assertion = evaluateBoot(records, required);
    const findings = assertion.findings.map((entry) =>
      entry.reason === "not_forked" ? { ...entry, kinds: [] } : entry,
    );
    return {
      ...assertion,
      findings,
      unknownKinds: sortKinds(findings.flatMap((entry) => entry.kinds)),
    };
  },
  "passes boot despite findings": (records, required) => ({
    ...evaluateBoot(records, required),
    booted: true,
  }),
};

describe("liveness invariants fail closed on planted faults", () => {
  it("the corpus satisfies every invariant against the real implementation", () => {
    for (const [record, now] of reactorCorpus) {
      assert.isNull(reactorViolation(record, now, evaluateReactor), `${record.state} ${now}`);
    }
    for (const input of snapshotCorpus) {
      assert.isNull(snapshotViolation(input, buildLivenessHealthSnapshot));
    }
    for (const records of recordsCorpus) {
      for (const required of requiredCorpus) {
        assert.isNull(bootViolation(records, required, evaluateBoot));
      }
    }
  });

  it.each(Object.entries(reactorFaults))("catches a reactor evaluator that %s", (_, fault) => {
    assert.isTrue(
      reactorCorpus.some(([record, now]) => reactorViolation(record, now, fault) !== null),
    );
  });

  it.each(Object.entries(snapshotFaults))("catches a snapshot builder that %s", (_, fault) => {
    assert.isTrue(snapshotCorpus.some((input) => snapshotViolation(input, fault) !== null));
  });

  it.each(Object.entries(bootFaults))("catches a boot check that %s", (_, fault) => {
    assert.isTrue(
      recordsCorpus.some((records) =>
        requiredCorpus.some((required) => bootViolation(records, required, fault) !== null),
      ),
    );
  });

  it("catches a restart backoff that is not capped", () => {
    const uncapped = (failures: number) => RESTART_BACKOFF_BASE_MS * 2 ** Math.max(failures - 1, 0);
    assert.isTrue([1, 5, 7, 10].some((failures) => uncapped(failures) > RESTART_BACKOFF_CAP_MS));
    assert.isTrue(
      [1, 5, 7, 10].every((failures) => restartDelayMs(failures) <= RESTART_BACKOFF_CAP_MS),
    );
  });
});
