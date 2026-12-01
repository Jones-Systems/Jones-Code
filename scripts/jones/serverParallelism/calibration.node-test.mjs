import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { qualificationFixtureId } from "../../../apps/server/src/jones/serverParallelism/qualificationFixture.ts";
import {
  baselineLimits,
  baselineUsable,
  calibrationMatrix,
  interpretCandidatePredicates,
  nativeBaselineOptions,
  scoreCalibration,
} from "./calibration.mjs";

const source = "a".repeat(40);
const binding = { profile: "laptop", source };
const churn = (workingSet, durationMs, p99) => ({ workingSet, durationMs, latency: { p99 } });
const baseline = ({ writer = [2, 2, 2], loop = [13, 13, 13], capped = [1_000, 2_000] } = {}) => ({
  schema: "jones.server-parallelism.baseline/v1",
  fixtureId: qualificationFixtureId,
  profile: "laptop",
  source,
  outcome: "passed",
  cleanupProved: true,
  acquisitions: 500,
  files: 512,
  windows: writer.map((p95, index) => ({
    writer: { p95, p99: p95 * 2 },
    loop: { p99: loop[index] },
  })),
  writer: {
    p95: [...writer].sort((a, b) => a - b)[1],
    p99: [...writer].sort((a, b) => a - b)[1] * 2,
  },
  loop: { p99: [...loop].sort((a, b) => a - b)[1] },
  churnWindows: [churn(9, 1, 1), churn(16, 1, 1)],
  cappedChurnWindows: [churn(9, capped[0], 100), churn(16, capped[1], 200)],
});

NodeTest.test("an identical baseline passes the calibration gate", () => {
  const score = scoreCalibration(baseline(), baseline(), binding);
  NodeAssert.equal(score.eligible, false);
  NodeAssert.equal(score.usable, true);
  NodeAssert.equal(score.gate, true);
  NodeAssert.deepEqual(score.gating, {
    writerTarget: true,
    writerP95Target: true,
    churnThroughput: true,
  });
  NodeAssert.deepEqual(score.detail.writerP95, { within: 3, of: 3 });
});

NodeTest.test("a gating predicate failing A/A fails the calibration gate", () => {
  const score = scoreCalibration(baseline(), baseline({ writer: [2, 2, 2.3] }), binding);
  NodeAssert.equal(score.gating.writerP95Target, false);
  NodeAssert.equal(score.gate, false);
  NodeAssert.deepEqual(score.detail.writerP95, { within: 2, of: 3 });
});

NodeTest.test("the churn comparator uses the matched-residency windows", () => {
  const slower = baseline({ capped: [1_200, 2_000] });
  NodeAssert.equal(scoreCalibration(baseline(), slower, binding).gating.churnThroughput, false);
  const uncappedOnly = { ...baseline(), cappedChurnWindows: undefined };
  NodeAssert.equal(
    scoreCalibration(uncappedOnly, baseline(), binding).gating.churnThroughput,
    "unknown",
  );
});

NodeTest.test("the loop comparison is reported with its own counts but does not gate", () => {
  const score = scoreCalibration(baseline(), baseline({ loop: [12, 13, 14] }), binding);
  NodeAssert.equal(score.reported.loopComparison, false);
  NodeAssert.deepEqual(score.detail.loop, { within: 2, of: 3 });
  NodeAssert.equal(score.gate, true);
});

NodeTest.test("unusable or mismatched baselines leave calibration unknown", () => {
  NodeAssert.equal(baselineUsable(baseline(), binding), true);
  NodeAssert.equal(baselineUsable(baseline(), { profile: "vps", source }), false);
  NodeAssert.equal(
    baselineUsable(baseline(), { profile: "laptop", source: "b".repeat(40) }),
    false,
  );
  NodeAssert.equal(baselineUsable({ ...baseline(), cleanupProved: false }, binding), false);
  NodeAssert.equal(baselineUsable({ ...baseline(), loop: { p99: 0 } }, binding), false);
  NodeAssert.equal(baselineUsable(undefined, binding), false);
  const score = scoreCalibration(baseline(), { ...baseline(), outcome: "failed" }, binding);
  NodeAssert.equal(score.usable, false);
  NodeAssert.equal(score.gate, "unknown");
  NodeAssert.equal(score.detail, null);
});

NodeTest.test("empty or partial matched-residency churn never passes calibration", () => {
  for (const capped of [[], [churn(9, 1_000, 100)], undefined]) {
    const score = scoreCalibration(
      baseline(),
      { ...baseline(), cappedChurnWindows: capped },
      binding,
    );
    NodeAssert.equal(score.gating.churnThroughput, "unknown");
    NodeAssert.notEqual(score.gate, true);
  }
});

NodeTest.test("candidate options come from baselineLimits and use matched-residency churn", () => {
  const reference = baseline({ capped: [1_234, 2_345] });
  const options = nativeBaselineOptions(baselineLimits(reference));
  NodeAssert.deepEqual(options.baselineChurn, reference.cappedChurnWindows);
  NodeAssert.notDeepEqual(options.baselineChurn, reference.churnWindows);
  NodeAssert.equal(options.baselineWriterP99Ms, reference.writer.p99);
  NodeAssert.equal(options.baselineWriterP95Ms, reference.writer.p95);
  NodeAssert.equal(options.baselineLoopP99Ms, reference.loop.p99);
  NodeAssert.equal(options.baselineWriterSamplesMs.length, 3);
});

NodeTest.test("a comparison whose A/A did not pass is inconclusive for the candidate", () => {
  const candidate = {
    writerTarget: true,
    writerP95Target: false,
    churnThroughput: false,
    normalTargets: true,
  };
  const failedAa = scoreCalibration(baseline(), baseline({ writer: [2, 2, 2.3] }), binding);
  const interpreted = interpretCandidatePredicates(candidate, failedAa);
  NodeAssert.deepEqual(interpreted.inconclusive, ["writerP95Target"]);
  NodeAssert.deepEqual(interpreted.predicates, {
    writerTarget: true,
    writerP95Target: "inconclusive",
    churnThroughput: false,
    normalTargets: true,
  });
  // Unknown A/A cannot certify either direction; unknown candidate values stay unknown.
  const unknownAa = interpretCandidatePredicates({ ...candidate, writerTarget: "unknown" }, {});
  NodeAssert.deepEqual(unknownAa.inconclusive, ["writerP95Target", "churnThroughput"]);
  NodeAssert.equal(unknownAa.predicates.writerTarget, "unknown");
  NodeAssert.equal(unknownAa.predicates.normalTargets, true);
  const passedAa = scoreCalibration(baseline(), baseline(), binding);
  NodeAssert.deepEqual(interpretCandidatePredicates(candidate, passedAa).predicates, candidate);
});

const sampledBaseline = (firstWindow, passes = [500, 500, 500]) => {
  const flat = (value) => Array.from({ length: 20 }, () => value);
  const tail = [...Array.from({ length: 18 }, () => 2), firstWindow, firstWindow];
  const value = baseline({ writer: [firstWindow, 2, 2] });
  return {
    ...value,
    windows: value.windows.map((window, index) => ({
      ...window,
      writerSamplesMs: index === 0 ? tail : flat(2),
    })),
    cappedChurnWindows: value.cappedChurnWindows.map((window) => ({
      ...window,
      passDurationsMs: passes,
    })),
  };
};

NodeTest.test("six identical baselines keep the current forms", () => {
  const matrix = calibrationMatrix(
    Array.from({ length: 6 }, () => sampledBaseline(2)),
    binding,
  );
  NodeAssert.equal(matrix.eligible, false);
  NodeAssert.equal(matrix.complete, true);
  NodeAssert.equal(matrix.expectedPairings, 30);
  NodeAssert.equal(matrix.pairings.length, 30);
  NodeAssert.deepEqual(matrix.predicates.writerP95Target, {
    passed: 30,
    failed: 0,
    unknown: 0,
    of: 30,
  });
  NodeAssert.deepEqual(matrix.recommendation, {
    writerP95: { result: "current-form-passes", form: "everyWindow" },
    churnDuration: { result: "current-form-passes", form: "everyWindow" },
  });
});

NodeTest.test("a slow first window selects the simplest passing writer p95 form", () => {
  // Window 0's tail is slow in every baseline, as in the R2 Linux data.
  const matrix = calibrationMatrix(
    Array.from({ length: 6 }, () => sampledBaseline(2.5)),
    binding,
  );
  NodeAssert.equal(matrix.forms.writerP95.everyWindow.passed, 0);
  NodeAssert.equal(matrix.forms.writerP95.medianWindow.passed, 30);
  NodeAssert.deepEqual(matrix.recommendation.writerP95, {
    result: "adopt-form",
    form: "medianWindow",
  });
});

NodeTest.test("the adoption rule needs 19 of 20 as a rate; below it no form passes", () => {
  // One baseline 1.2x slower in every window fails the 5 pairings where it stands
  // in as the candidate (25 of 30 pass) for the per-window, median and pooled forms.
  const baselines = [...Array.from({ length: 5 }, () => sampledBaseline(2)), sampledBaseline(2.4)];
  baselines[5] = {
    ...baselines[5],
    windows: baselines[5].windows.map((window) => ({
      ...window,
      writer: { ...window.writer, p95: 2.4 },
      writerSamplesMs: Array.from({ length: 20 }, () => 2.4),
    })),
    writer: { ...baselines[5].writer, p95: 2.4 },
  };
  const matrix = calibrationMatrix(baselines, binding);
  NodeAssert.equal(matrix.forms.writerP95.medianWindow.failed, 5);
  NodeAssert.deepEqual(matrix.recommendation.writerP95, { result: "no-form-passes", form: null });
});

NodeTest.test("incomplete matrices are inconclusive, never pass or fail", () => {
  const short = calibrationMatrix(
    Array.from({ length: 5 }, () => sampledBaseline(2)),
    binding,
  );
  NodeAssert.equal(short.complete, false);
  NodeAssert.deepEqual(short.recommendation.writerP95, { result: "inconclusive", form: null });
  const unusable = calibrationMatrix(
    [...Array.from({ length: 5 }, () => sampledBaseline(2)), { outcome: "failed" }],
    binding,
  );
  NodeAssert.equal(unusable.usableBaselines, 5);
  NodeAssert.deepEqual(unusable.recommendation.churnDuration, {
    result: "inconclusive",
    form: null,
  });
});
