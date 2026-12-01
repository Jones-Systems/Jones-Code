import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { qualificationFixtureId } from "../../../apps/server/src/jones/serverParallelism/qualificationFixture.ts";
import { baselineUsable, scoreCalibration } from "./calibration.mjs";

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
