import { assert, describe, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  HOST_ADMISSION_MAX_BATCH_CAP,
  HOST_ADMISSION_MAX_COOLDOWN_MS,
  HOST_ADMISSION_MAX_LOAD_THRESHOLD_PERCENT,
  HOST_ADMISSION_MAX_SWAP_RECHECK_MS,
  HOST_ADMISSION_MAX_SWAP_THRESHOLD_MIB_PER_SEC,
  HOST_ADMISSION_MAX_SWAP_WINDOW_MS,
  HOST_ADMISSION_MIN_BATCH_CAP,
  HOST_ADMISSION_MIN_COOLDOWN_MS,
  HOST_ADMISSION_MIN_LOAD_THRESHOLD_PERCENT,
  HOST_ADMISSION_MIN_SWAP_RECHECK_MS,
  HOST_ADMISSION_MIN_SWAP_THRESHOLD_MIB_PER_SEC,
  HOST_ADMISSION_MIN_SWAP_WINDOW_MS,
  type HostStartAdmissionModeUpdateInput,
  type HostStartAdmissionSnapshot,
} from "@t3tools/contracts/jones/hostStartAdmission";
import * as Arbitrary from "effect/Arbitrary";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  HostStartAdmissionBroker,
  computeMacosSwapRateMiBPerSec,
  layerWithOptions,
  parseMacosVmStat,
  resolveHostAdmissionPolicy,
  type HostStartAdmissionLane,
  type HostStartAdmissionPolicy,
  type MacosVmStatSnapshot,
} from "./HostStartAdmissionBroker.ts";

// Fixed seed: every run explores the same inputs, so a failure always replays.
const SEED = 0x2_0211;
// `size` lets generated command sequences reach their full length instead of the small default.
const check = (runs: number, size?: number) => ({
  arbitrary: { seed: SEED, runs, ...(size === undefined ? {} : { size }) },
  timeout: 20_000,
});

const int = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));
const pick = <const A>(values: ReadonlyArray<A>) =>
  Arbitrary.map(int(0, values.length - 1), (index) => values[index]!);
const anyString = Arbitrary.schema(Schema.String);
const anyNumber = Arbitrary.schema(Schema.Number);

// Mirrors the broker's private limits; the properties below observe them only through behavior.
const ADMITTED_KEY_TTL_MS = 10 * 60_000;
const ADMITTED_KEY_MAX_ENTRIES = 2_000;

const assertPolicyInBounds = (policy: HostStartAdmissionPolicy) => {
  assert.isTrue(Number.isSafeInteger(policy.batchCap));
  assert.isAtLeast(policy.batchCap, HOST_ADMISSION_MIN_BATCH_CAP);
  assert.isAtMost(policy.batchCap, HOST_ADMISSION_MAX_BATCH_CAP);
  assert.isAtLeast(policy.cooldownMs, HOST_ADMISSION_MIN_COOLDOWN_MS);
  assert.isAtMost(policy.cooldownMs, HOST_ADMISSION_MAX_COOLDOWN_MS);
  assert.isAtLeast(policy.swapWindowMs, HOST_ADMISSION_MIN_SWAP_WINDOW_MS);
  assert.isAtMost(policy.swapWindowMs, HOST_ADMISSION_MAX_SWAP_WINDOW_MS);
  assert.isAtLeast(policy.swapThresholdMiBPerSec, HOST_ADMISSION_MIN_SWAP_THRESHOLD_MIB_PER_SEC);
  assert.isAtMost(policy.swapThresholdMiBPerSec, HOST_ADMISSION_MAX_SWAP_THRESHOLD_MIB_PER_SEC);
  assert.isAtLeast(policy.swapRecheckMs, HOST_ADMISSION_MIN_SWAP_RECHECK_MS);
  assert.isAtMost(policy.swapRecheckMs, HOST_ADMISSION_MAX_SWAP_RECHECK_MS);
  assert.isAtLeast(policy.loadThresholdPercent, HOST_ADMISSION_MIN_LOAD_THRESHOLD_PERCENT);
  assert.isAtMost(policy.loadThresholdPercent, HOST_ADMISSION_MAX_LOAD_THRESHOLD_PERCENT);
};

const assertSnapshotInBounds = (snapshot: HostStartAdmissionSnapshot) => {
  assert.isAtLeast(snapshot.batchCap, HOST_ADMISSION_MIN_BATCH_CAP);
  assert.isAtMost(snapshot.batchCap, HOST_ADMISSION_MAX_BATCH_CAP);
  assert.isAtLeast(snapshot.cooldownMs, HOST_ADMISSION_MIN_COOLDOWN_MS);
  assert.isAtMost(snapshot.cooldownMs, HOST_ADMISSION_MAX_COOLDOWN_MS);
  assert.isAtLeast(snapshot.batchUsed, 0);
  assert.isAtLeast(snapshot.queueDepth, 0);
};

describe("HostStartAdmissionBroker pure helpers (properties)", () => {
  const vmStatText = Arbitrary.map(
    Arbitrary.all([
      pick(["", "Mach Virtual Memory Statistics: ", "noise\n", "PAGE SIZE OF "]),
      pick(["(page size of ", "(Page Size Of ", "(page size of -", "(page size of 0x"]),
      pick(["0", "1", "4096", "16384", "00016384", "9007199254740993", "1".repeat(400)]),
      pick([" bytes)\n", " BYTES)\r\n", " byte)\n"]),
      pick(["Swapins:", "  swapins:", "Swapins :", "Pageins:"]),
      pick(["0", "17384.", "9007199254740991", "9007199254740992", "-5", "1".repeat(320)]),
      pick(["\n", "\r\n", " "]),
      pick(["Swapouts:", "\tSWAPOUTS:", "Swapouts"]),
      pick(["0", "2000.", "18384.", "9007199254740991", "1e3", "1".repeat(320)]),
      anyString,
    ]),
    (parts) => parts.join(""),
  );

  it.prop(
    "parseMacosVmStat is total: any text yields null or finite non-negative safe counters",
    [Arbitrary.flatMap(int(0, 1), (choice) => (choice === 0 ? anyString : vmStatText))],
    ([text]) => {
      const parsed = parseMacosVmStat(text);
      if (parsed === null) return;
      assert.deepEqual(Object.keys(parsed).sort(), ["pageSizeBytes", "swapins", "swapouts"]);
      assert.isTrue(Number.isSafeInteger(parsed.pageSizeBytes));
      assert.isAbove(parsed.pageSizeBytes, 0);
      assert.isTrue(Number.isSafeInteger(parsed.swapins));
      assert.isAtLeast(parsed.swapins, 0);
      assert.isTrue(Number.isSafeInteger(parsed.swapouts));
      assert.isAtLeast(parsed.swapouts, 0);
    },
    check(400),
  );

  it.prop(
    "parseMacosVmStat round-trips counters it printed itself",
    [int(1, 1 << 20), int(0, Number.MAX_SAFE_INTEGER), int(0, Number.MAX_SAFE_INTEGER)],
    ([pageSizeBytes, swapins, swapouts]) => {
      const text = `Mach Virtual Memory Statistics: (page size of ${pageSizeBytes} bytes)\nPages free:   1.\nSwapins:   ${swapins}.\nSwapouts:   ${swapouts}.\n`;
      assert.deepEqual(parseMacosVmStat(text), { pageSizeBytes, swapins, swapouts });
    },
    check(200),
  );

  const snapshot: Arbitrary.Arbitrary<MacosVmStatSnapshot> = Arbitrary.map(
    Arbitrary.all([
      int(1, 1 << 20),
      int(0, Number.MAX_SAFE_INTEGER),
      int(0, Number.MAX_SAFE_INTEGER),
    ]),
    ([pageSizeBytes, swapins, swapouts]) => ({ pageSizeBytes, swapins, swapouts }),
  );
  const elapsed = Arbitrary.flatMap(int(0, 3), (choice) =>
    choice === 0
      ? pick([0, -0, -1, 1, Number.MIN_VALUE, 1e-320, Number.NaN, Infinity, -Infinity])
      : choice === 1
        ? int(1, 3_600_000)
        : anyNumber,
  );

  it.prop(
    "computeMacosSwapRateMiBPerSec is never negative or non-finite",
    [snapshot, snapshot, elapsed],
    ([previous, current, elapsedMs]) => {
      const rate = computeMacosSwapRateMiBPerSec(previous, current, elapsedMs);
      if (rate === null) return;
      assert.isTrue(Number.isFinite(rate));
      assert.isAtLeast(rate, 0);
      assert.isTrue(Number.isFinite(elapsedMs) && elapsedMs > 0);
      assert.isAtLeast(current.swapins, previous.swapins);
      assert.isAtLeast(current.swapouts, previous.swapouts);
    },
    check(400),
  );

  it.prop(
    "computeMacosSwapRateMiBPerSec is exactly 0 for any positive interval when counters do not advance",
    [snapshot, int(1, 1 << 20), elapsed],
    ([previous, pageSizeBytes, elapsedMs]) => {
      const rate = computeMacosSwapRateMiBPerSec(
        previous,
        { ...previous, pageSizeBytes },
        elapsedMs,
      );
      if (Number.isFinite(elapsedMs) && elapsedMs > 0) assert.strictEqual(rate, 0);
      else assert.isNull(rate);
    },
    check(400),
  );

  it("regression: a subnormal positive interval with idle counters reads 0, not null", () => {
    const idle = { pageSizeBytes: 16_384, swapins: 7, swapouts: 9 };
    assert.strictEqual(computeMacosSwapRateMiBPerSec(idle, idle, Number.MIN_VALUE), 0);
    assert.strictEqual(computeMacosSwapRateMiBPerSec(idle, idle, 1e-320), 0);
  });

  const aliases = {
    macos_laptop: ["laptop", "macos_laptop", "macbook", "home"],
    macos_mini: ["mini", "mac-mini", "macos_mini"],
    linux: ["linux", "vps", "test"],
  } as const;
  const knownOverride = Arbitrary.map(
    Arbitrary.all([
      pick(Object.values(aliases).flat()),
      pick(["", " ", "\t", "\n "]),
      pick(["", " ", "\r\n"]),
      int(0, 2),
    ]),
    ([alias, before, after, casing]) =>
      `${before}${casing === 0 ? alias : casing === 1 ? alias.toUpperCase() : alias[0]!.toUpperCase() + alias.slice(1)}${after}`,
  );
  const overrideText = Arbitrary.flatMap(int(0, 2), (choice) =>
    choice === 0 ? knownOverride : choice === 1 ? anyString : Arbitrary.Constant(undefined),
  );

  it.prop(
    "resolveHostAdmissionPolicy stays inside validated bounds and falls back to the host default for unknown overrides",
    [
      pick(["darwin", "linux", "windows", "unknown"] as const),
      pick([
        undefined,
        null,
        "laptop",
        "mac-mini",
        "mac-studio",
        "desktop",
        "cloud",
        "server",
      ] as const),
      overrideText,
    ],
    ([os, machineKind, profileOverride]) => {
      const policy = resolveHostAdmissionPolicy({ os, machineKind, profileOverride });
      assertPolicyInBounds(policy);
      const normalized = profileOverride?.trim().toLowerCase();
      const known = (Object.keys(aliases) as Array<keyof typeof aliases>).find((profile) =>
        (aliases[profile] as ReadonlyArray<string>).includes(normalized ?? ""),
      );
      const fallback = resolveHostAdmissionPolicy({ os, machineKind });
      if (known === undefined) {
        assert.deepEqual(policy, fallback);
      } else {
        assert.strictEqual(policy.profile, known);
        assert.deepEqual(
          policy,
          resolveHostAdmissionPolicy({ os: "linux", profileOverride: known }),
        );
      }
      assert.strictEqual(policy.swapHoldEnabled, policy.profile !== "linux");
      assert.strictEqual(policy.loadHoldEnabled, policy.profile === "linux");
    },
    check(400),
  );
});

type Command =
  | { readonly _tag: "try"; readonly lane: HostStartAdmissionLane; readonly key: number }
  | { readonly _tag: "await"; readonly key: number }
  | { readonly _tag: "cancel"; readonly key: number }
  | { readonly _tag: "advance"; readonly ms: number }
  | { readonly _tag: "swap"; readonly rate: number }
  | { readonly _tag: "setMode"; readonly input: HostStartAdmissionModeUpdateInput };

const KEY_POOL = 12;
const ADVANCE_STEPS = [
  0, 1, 50, 250, 999, 1_000, 2_500, 5_000, 9_999, 10_000, 15_000, 30_001, 60_000, 600_001,
] as const;
const MODES: ReadonlyArray<HostStartAdmissionModeUpdateInput> = [
  { mode: "standard" },
  { mode: "fast" },
  { mode: "custom" },
  { mode: "custom", custom: { batchCap: 1, cooldownMs: 0 } },
  {
    mode: "custom",
    custom: { batchCap: 2, cooldownMs: 2_000, swapRecheckMs: 1_000, swapWindowMs: 1_000 },
  },
  { mode: "custom", custom: { batchCap: 6, cooldownMs: 500, swapThresholdMiBPerSec: 10 } },
  { mode: "custom", custom: { swapHoldEnabled: false } },
];
const TRY_LANES: ReadonlyArray<HostStartAdmissionLane> = [
  "worker_launch",
  "worker_launch",
  "worker_launch",
  "worker_launch",
  "worker_launch",
  "scheduled_wake",
  "scheduled_wake",
  "owner_input",
  "owner_input",
  "control",
];
// Longer than every cooldown, swap window and swap recheck any MODES entry can select.
const LIVENESS_STEP_MS = 60_000;

const command: Arbitrary.Arbitrary<Command> = Arbitrary.map(
  Arbitrary.all([
    int(0, 99),
    // Half the keys come from a hot set so idempotency, holds and cancels collide often.
    Arbitrary.flatMap(int(0, 1), (hot) => int(0, hot === 0 ? 3 : KEY_POOL - 1)),
    pick(TRY_LANES),
    pick(ADVANCE_STEPS),
    int(0, 400),
    pick(MODES),
  ]),
  ([kind, key, lane, ms, rate, input]): Command =>
    kind < 40
      ? { _tag: "try", lane, key }
      : kind < 52
        ? { _tag: "await", key }
        : kind < 62
          ? { _tag: "cancel", key }
          : kind < 82
            ? { _tag: "advance", ms }
            : kind < 92
              ? { _tag: "swap", rate }
              : { _tag: "setMode", input },
);

const keyOf = (index: number | string) => `run:r-${index}`;
const requestFor = (index: number | string, lane: HostStartAdmissionLane = "worker_launch") => ({
  key: keyOf(index),
  threadId: ThreadId.make(`thread:t-${index}`),
  runId: RunId.make(keyOf(index)),
  lane,
});
const holdTarget = (index: number | string) => ({
  threadId: ThreadId.make(`thread:t-${index}`),
  runId: RunId.make(keyOf(index)),
});

interface AdmissionEvent {
  readonly key: string;
  readonly lane: HostStartAdmissionLane;
  readonly atMs: number;
  /** Only `tryAdmit` reports this; `awaitAdmit` returns just the release. */
  readonly reportedAlreadyAdmitted?: boolean;
}

/** The compact reference model: idempotency TTL and the batch cap/cooldown window. */
class ReferenceModel {
  readonly admittedAt = new Map<string, number>();
  readonly cancelled = new Set<string>();
  batch: { start: number; count: number; fullAt: number | null } | null = null;
  /** False after a mode change until the broker reports an empty batch again. */
  synced = true;
  batchCap: number;
  cooldownMs: number;

  constructor(policy: HostStartAdmissionPolicy) {
    this.batchCap = policy.batchCap;
    this.cooldownMs = policy.cooldownMs;
  }

  isAdmitted(key: string, atMs: number) {
    const at = this.admittedAt.get(key);
    return at !== undefined && atMs - at <= ADMITTED_KEY_TTL_MS;
  }

  /** Applies an admission the broker granted and returns whether it was a fresh one. */
  apply(event: AdmissionEvent): boolean {
    assert.isFalse(
      this.cancelled.has(event.key),
      `${event.key} was admitted after its held entry was cancelled`,
    );
    if (event.lane === "control" || event.lane === "owner_input") {
      assert.isFalse(event.reportedAlreadyAdmitted);
      return false;
    }
    const already = this.isAdmitted(event.key, event.atMs);
    if (event.reportedAlreadyAdmitted !== undefined) {
      assert.strictEqual(event.reportedAlreadyAdmitted, already, `idempotency for ${event.key}`);
    }
    if (already) return false;
    this.admittedAt.delete(event.key);
    this.admittedAt.set(event.key, event.atMs);
    if (event.lane === "worker_launch") this.chargeBatch(event.atMs, event.key);
    return true;
  }

  private chargeBatch(atMs: number, key: string) {
    if (!this.synced) return;
    let batch = this.batch;
    if (batch !== null && batch.fullAt !== null) {
      assert.isFalse(
        this.cooldownMs > 0 && atMs < batch.fullAt + this.cooldownMs,
        `${key} admitted at ${atMs} inside the cooldown that began at ${batch.fullAt}`,
      );
      batch = null;
    }
    if (batch !== null && atMs - batch.start >= this.cooldownMs) batch = null;
    batch ??= { start: atMs, count: 0, fullAt: null };
    assert.isBelow(batch.count, this.batchCap, `${key} exceeded the batch cap`);
    batch.count += 1;
    if (batch.count >= this.batchCap) {
      if (this.cooldownMs > 0) batch.fullAt = atMs;
      else batch = null;
    }
    this.batch = batch;
  }

  batchUsedAt(nowMs: number): number {
    const batch = this.batch;
    if (batch === null) return 0;
    if (batch.fullAt !== null) return nowMs >= batch.fullAt + this.cooldownMs ? 0 : batch.count;
    return nowMs - batch.start >= this.cooldownMs ? 0 : batch.count;
  }

  changeMode(snapshot: HostStartAdmissionSnapshot) {
    this.batchCap = snapshot.batchCap;
    this.cooldownMs = snapshot.cooldownMs;
    this.batch = null;
    this.synced = false;
  }

  observe(snapshot: HostStartAdmissionSnapshot, nowMs: number) {
    assertSnapshotInBounds(snapshot);
    assert.strictEqual(snapshot.batchCap, this.batchCap);
    assert.strictEqual(snapshot.cooldownMs, this.cooldownMs);
    if (this.synced) {
      assert.strictEqual(snapshot.batchUsed, this.batchUsedAt(nowMs), "model batchUsed");
    } else if (snapshot.batchUsed === 0) {
      this.synced = true;
      this.batch = null;
    }
  }
}

const laptopPolicy = resolveHostAdmissionPolicy({ os: "darwin", machineKind: "laptop" });
const freshBroker = <A, E, R>(
  body: Effect.Effect<A, E, R>,
  policy: HostStartAdmissionPolicy = laptopPolicy,
) =>
  body.pipe(
    Effect.scoped,
    Effect.provide(layerWithOptions({ policy }).pipe(Layer.provideMerge(TestClock.layer()))),
    // Scheduled-wake hold and admission logs are covered by the example-based tests.
    Effect.provideService(References.MinimumLogLevel, "None"),
  );

const nowMillis = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));

const runModel = (commands: ReadonlyArray<Command>) =>
  Effect.gen(function* () {
    const broker = yield* HostStartAdmissionBroker;
    const model = new ReferenceModel(laptopPolicy);
    const events: Array<AdmissionEvent> = [];
    let applied = 0;
    const awaiting = new Map<string, Fiber.Fiber<void>>();
    const finished = new Set<string>();

    const drainEvents = () => {
      for (; applied < events.length; applied++) model.apply(events[applied]!);
    };
    const observe = Effect.gen(function* () {
      drainEvents();
      const snapshot = (yield* broker.snapshot)!;
      model.observe(snapshot, yield* nowMillis);
      return snapshot;
    });

    yield* observe;
    for (const step of commands) {
      switch (step._tag) {
        case "try": {
          const key = keyOf(step.key);
          model.cancelled.delete(key);
          const before = yield* observe;
          const atMs = yield* nowMillis;
          const decision = yield* broker.tryAdmit(requestFor(step.key, step.lane));
          const after = (yield* broker.snapshot)!;
          const bypass = step.lane === "control" || step.lane === "owner_input";
          if (bypass) {
            // Owner input and Stop never queue behind workers, even during cooldown or swap hold.
            assert.isTrue(decision.admitted);
            assert.strictEqual(after.batchUsed, before.batchUsed);
            assert.strictEqual(after.queueDepth, before.queueDepth);
          }
          if (decision.admitted) {
            const fresh = model.apply({
              key,
              lane: step.lane,
              atMs,
              reportedAlreadyAdmitted: decision.alreadyAdmitted,
            });
            applied = events.length;
            if (!bypass) {
              assert.isUndefined(yield* broker.getHoldStatus(holdTarget(step.key)));
              if (fresh) assert.notStrictEqual(before.holdReason, "macos_swap_hold");
            }
            if (fresh && step.lane === "worker_launch") {
              assert.strictEqual(before.state, "open");
              assert.isBelow(before.batchUsed, before.batchCap);
              assert.strictEqual(
                after.batchUsed,
                after.cooldownMs === 0 && before.batchUsed + 1 >= before.batchCap
                  ? 0
                  : before.batchUsed + 1,
              );
            } else {
              // Re-admission within the TTL and scheduled wakes use no batch capacity.
              assert.strictEqual(after.batchUsed, before.batchUsed);
            }
          } else {
            assert.isFalse(bypass);
            assert.isFalse(model.isAdmitted(key, atMs), "an admitted key was held again");
            assert.strictEqual(decision.status.reason, before.holdReason);
            if (step.lane === "scheduled_wake") {
              assert.strictEqual(decision.status.reason, "macos_swap_hold");
            }
            assert.isDefined(yield* broker.getHoldStatus(holdTarget(step.key)));
          }
          break;
        }
        case "await": {
          const key = keyOf(step.key);
          if (awaiting.has(key)) break;
          model.cancelled.delete(key);
          finished.delete(key);
          const fiber = yield* broker.awaitAdmit(requestFor(step.key)).pipe(
            Effect.andThen(nowMillis),
            Effect.flatMap((atMs) =>
              Effect.sync(() => {
                events.push({ key, lane: "worker_launch", atMs });
                finished.add(key);
                awaiting.delete(key);
              }),
            ),
            // Runs until it finishes or parks on its wake timer, before the next command.
            Effect.forkChild({ startImmediately: true }),
          );
          if (!finished.has(key)) {
            awaiting.set(key, fiber);
            assert.isDefined(yield* broker.getHoldStatus(holdTarget(step.key)));
          }
          break;
        }
        case "cancel": {
          const key = keyOf(step.key);
          const fiber = awaiting.get(key);
          if (fiber !== undefined) {
            yield* Fiber.interrupt(fiber);
            awaiting.delete(key);
          } else {
            yield* broker.cancelHeld({ key });
          }
          drainEvents();
          model.cancelled.add(key);
          assert.isUndefined(yield* broker.getHoldStatus(holdTarget(step.key)));
          break;
        }
        case "advance":
          yield* TestClock.adjust(step.ms);
          break;
        case "swap":
          yield* broker.recordSwapSample(step.rate);
          break;
        case "setMode": {
          drainEvents();
          const snapshot = yield* broker.setMode(step.input);
          assertSnapshotInBounds(snapshot);
          assert.strictEqual(snapshot.mode, step.input.mode);
          model.changeMode(snapshot);
          break;
        }
      }
      yield* observe;
    }

    // Liveness: with no new swap pressure, every waiter is eventually admitted.
    for (let round = 0; round < 4 * KEY_POOL && awaiting.size > 0; round++) {
      yield* TestClock.adjust(LIVENESS_STEP_MS);
      yield* observe;
    }
    assert.strictEqual(awaiting.size, 0, `waiters still held: ${[...awaiting.keys()].join(", ")}`);
    yield* TestClock.adjust(LIVENESS_STEP_MS);
    yield* observe;
    const atMs = yield* nowMillis;
    const late = yield* broker.tryAdmit(requestFor("liveness"));
    assert.isTrue(late.admitted, "a fresh worker start was not admitted after cooldown");
    model.apply({
      key: keyOf("liveness"),
      lane: "worker_launch",
      atMs,
      reportedAlreadyAdmitted: late.admitted && late.alreadyAdmitted,
    });
    yield* observe;
  });

describe("HostStartAdmissionBroker stateful model (properties)", () => {
  it.effect.prop(
    "interleaved requests, cancels, clock advances, swap samples and mode changes match the reference model",
    [Arbitrary.array(command, { minLength: 10, maxLength: 80 })],
    ([commands]) => freshBroker(runModel(commands)),
    check(120, 100),
  );

  it.effect.prop(
    "the admitted-key map stays bounded: the oldest keys past its capacity are forgotten",
    [int(1, 40), int(0, 2_039)],
    ([overflow, probe]) =>
      freshBroker(
        Effect.gen(function* () {
          const broker = yield* HostStartAdmissionBroker;
          const total = ADMITTED_KEY_MAX_ENTRIES + overflow;
          // Scheduled wakes skip the batch cap, so thousands admit at one instant.
          for (let index = 0; index < total; index++) {
            const decision = yield* broker.tryAdmit(requestFor(index, "scheduled_wake"));
            assert.isTrue(decision.admitted && !decision.alreadyAdmitted);
          }
          const target = probe % total;
          const decision = yield* broker.tryAdmit(requestFor(target, "scheduled_wake"));
          assert.isTrue(decision.admitted);
          // Admission prunes before it records, so at most MAX_ENTRIES + 1 keys are ever retained.
          assert.strictEqual(decision.admitted && decision.alreadyAdmitted, target >= overflow);
        }),
        resolveHostAdmissionPolicy({ os: "linux" }),
      ),
    check(8),
  );
});
