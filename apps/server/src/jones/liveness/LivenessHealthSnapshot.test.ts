import { ObligationId, ObligationKind } from "@t3tools/contracts/jones/threadWait";
import { assert, describe, it } from "@effect/vitest";

import { projectThreadWait } from "../threadWait/projectThreadWait.ts";
import {
  LIVENESS_HEALTH_SCHEMA,
  LIVENESS_SWEEP_STALE_AFTER_MS,
  buildLivenessHealthSnapshot,
  withLivenessCoverage,
} from "./LivenessHealthSnapshot.ts";
import {
  ReactorId,
  type LivenessFinding,
  type LivenessSweep,
  type ReactorHealth,
} from "./ReactorRegistry.ts";

const NOW = 1_000_000;

const reactor = (id: string, overrides: Partial<ReactorHealth> = {}): ReactorHealth => ({
  id: ReactorId.make(id),
  serves: ["delegated_task"],
  mode: "event",
  restart: "supervised",
  state: "running",
  lastBeatAt: NOW - 500,
  missedBeats: 0,
  processedCount: 3,
  restartCount: 0,
  lastError: null,
  recoveryCode: null,
  ...overrides,
});

const sweep = (overrides: Partial<LivenessSweep> = {}): LivenessSweep => ({
  sweptAt: NOW,
  bootAsserted: true,
  reactors: [reactor("tasks"), reactor("watch", { serves: ["pr_checks", "pr_merge"] })],
  findings: [],
  ...overrides,
});

const staleFinding: LivenessFinding = {
  recoveryCode: "RC-16",
  reactorId: ReactorId.make("watch"),
  reason: "missed_beats",
  kinds: ["pr_checks", "pr_merge"],
};

describe("buildLivenessHealthSnapshot", () => {
  it("is healthy only for a fresh sweep after boot with every reactor running", () => {
    const snapshot = buildLivenessHealthSnapshot({ now: NOW, sweep: sweep() });
    assert.deepStrictEqual(snapshot, {
      schema: LIVENESS_HEALTH_SCHEMA,
      status: "healthy",
      observedAt: NOW,
      sweptAt: NOW,
      sweepStale: false,
      bootAsserted: true,
      reactors: sweep().reactors,
      findings: [],
      unknownKinds: [],
    });
  });

  it("goes health-check stale one millisecond past 30 seconds", () => {
    const at = (age: number) => buildLivenessHealthSnapshot({ now: NOW + age, sweep: sweep() });
    assert.include(at(LIVENESS_SWEEP_STALE_AFTER_MS), { status: "healthy", sweepStale: false });
    const stale = at(LIVENESS_SWEEP_STALE_AFTER_MS + 1);
    assert.include(stale, { status: "health check stale", sweepStale: true });
    // Nothing current says which reactors run, so no kind is vouched for.
    assert.deepStrictEqual(stale.unknownKinds, ObligationKind.literals);
  });

  it("is never healthy without a sweep, or with one it cannot place in time", () => {
    const cases: ReadonlyArray<[number, LivenessSweep | null | undefined]> = [
      [NOW, null],
      [NOW, undefined],
      [NOW, sweep({ sweptAt: NOW + 1 })],
      [NOW, sweep({ sweptAt: Number.NaN })],
      [NOW, sweep({ sweptAt: Number.NEGATIVE_INFINITY })],
      [Number.NaN, sweep()],
      [Number.POSITIVE_INFINITY, sweep()],
    ];
    for (const [now, input] of cases) {
      const snapshot = buildLivenessHealthSnapshot({ now, sweep: input });
      assert.strictEqual(snapshot.status, "health check stale", `${now} ${input?.sweptAt}`);
      assert.isTrue(snapshot.sweepStale);
      assert.deepStrictEqual(snapshot.unknownKinds, ObligationKind.literals);
    }
    assert.strictEqual(buildLivenessHealthSnapshot({ now: NOW, sweep: null }).sweptAt, null);
  });

  it("is degraded by any RC-16 finding, and the finding's kinds are unknown", () => {
    const snapshot = buildLivenessHealthSnapshot({
      now: NOW,
      sweep: sweep({
        reactors: [
          reactor("tasks"),
          reactor("watch", {
            serves: ["pr_checks", "pr_merge"],
            state: "stale",
            missedBeats: 4,
            recoveryCode: "RC-16",
          }),
        ],
        findings: [staleFinding],
      }),
    });
    assert.strictEqual(snapshot.status, "degraded");
    assert.deepStrictEqual(snapshot.findings, [staleFinding]);
    assert.deepStrictEqual(snapshot.unknownKinds, ["pr_checks", "pr_merge"]);
  });

  it("is degraded by a reactor that is not running even when the sweep omits its finding", () => {
    for (const state of ["unstarted", "restarting", "stale", "failed"] as const) {
      const snapshot = buildLivenessHealthSnapshot({
        now: NOW,
        sweep: sweep({ reactors: [reactor("tasks", { state, serves: ["goal"] })] }),
      });
      assert.strictEqual(snapshot.status, "degraded", state);
      assert.deepStrictEqual(snapshot.unknownKinds, ["goal"]);
    }
    // A recovery code on a reactor labelled running is distrusted too.
    const contradictory = buildLivenessHealthSnapshot({
      now: NOW,
      sweep: sweep({ reactors: [reactor("tasks", { recoveryCode: "RC-16" })] }),
    });
    assert.strictEqual(contradictory.status, "degraded");
  });

  it("is degraded until boot has been asserted", () => {
    const snapshot = buildLivenessHealthSnapshot({
      now: NOW,
      sweep: sweep({ bootAsserted: false }),
    });
    assert.include(snapshot, { status: "degraded", bootAsserted: false });
  });

  it("is a deterministic function of its input, whatever the input order", () => {
    const notForked: LivenessFinding = {
      recoveryCode: "RC-16",
      reactorId: ReactorId.make("ci"),
      reason: "not_forked",
      kinds: ["pr_checks"],
    };
    const reactors = [reactor("c"), reactor("a"), reactor("b", { state: "restarting" })];
    const findings = [staleFinding, notForked];
    const forward = buildLivenessHealthSnapshot({ now: NOW, sweep: sweep({ reactors, findings }) });
    const reversed = buildLivenessHealthSnapshot({
      now: NOW,
      sweep: sweep({ reactors: reactors.toReversed(), findings: findings.toReversed() }),
    });
    assert.deepStrictEqual(forward, reversed);
    assert.deepStrictEqual(
      forward.reactors.map((entry) => entry.id),
      ["a", "b", "c"],
    );
    assert.deepStrictEqual(
      forward.findings.map((entry) => entry.reactorId),
      ["ci", "watch"],
    );
  });
});

describe("withLivenessCoverage", () => {
  it("leaves kinds a dead reactor serves unobserved instead of idle in the thread wait", () => {
    const input = { obligations: [], unobservedKinds: [] };
    const covered = projectThreadWait(input);
    assert.strictEqual(covered.summary, "Not waiting");

    const snapshot = buildLivenessHealthSnapshot({
      now: NOW,
      sweep: sweep({ findings: [staleFinding] }),
    });
    const withLiveness = withLivenessCoverage(input, snapshot);
    assert.deepStrictEqual(withLiveness.unobservedKinds, ["pr_checks", "pr_merge"]);
    const state = projectThreadWait(withLiveness);
    assert.deepStrictEqual(state.coverage, {
      complete: false,
      unobservedKinds: ["pr_checks", "pr_merge"],
    });
    assert.strictEqual(state.summary, "No wait observed, but coverage is incomplete");
  });

  it("keeps reported obligations and merges kinds already unobserved", () => {
    const input = {
      obligations: [{ id: ObligationId.make("task-1"), kind: "delegated_task" as const }],
      unobservedKinds: ["goal", "pr_merge"] as const,
    };
    const merged = withLivenessCoverage(input, { unknownKinds: ["pr_checks", "pr_merge"] });
    assert.deepStrictEqual(merged.obligations, input.obligations);
    assert.deepStrictEqual(merged.unobservedKinds, ["pr_checks", "pr_merge", "goal"]);
  });
});
