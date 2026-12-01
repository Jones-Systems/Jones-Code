import { assert, describe, it } from "@effect/vitest";
import {
  comparativePredicates,
  comparisonDetail,
  splitComparativePredicates,
  type ComparisonChurnWindow,
  type ComparisonWindow,
} from "./qualificationComparison.ts";

const window = (p95: number | null, p99: number | null, loop: number): ComparisonWindow => ({
  writer: { p95, p99 },
  loop: { p99: loop },
});
const churn = (workingSet: number, durationMs: number, p99: number | null) =>
  ({ workingSet, durationMs, latency: { p99 } }) satisfies ComparisonChurnWindow;
const baselineChurn = [churn(9, 1_000, 100), churn(16, 2_000, 200)];

describe("comparativePredicates", () => {
  it("keeps every predicate unknown without baseline evidence", () => {
    assert.deepEqual(comparativePredicates([window(1, 1, 1)], [churn(9, 1, 1)], {}), {
      writerTarget: "unknown",
      writerP95Target: "unknown",
      loopComparison: "unknown",
      churnThroughput: "unknown",
    });
    assert.equal(
      comparativePredicates([], [], { churn: baselineChurn.slice(0, 1) }).churnThroughput,
      "unknown",
    );
  });

  it("applies the writer p99 floor and ratio at their exact boundaries", () => {
    const floor = { writerP99Ms: 10 };
    assert.isTrue(comparativePredicates([window(1, 50, 1)], [], floor).writerTarget);
    assert.isFalse(comparativePredicates([window(1, 50.001, 1)], [], floor).writerTarget);
    const ratio = { writerP99Ms: 100 };
    assert.isTrue(comparativePredicates([window(1, 120, 1)], [], ratio).writerTarget);
    assert.isFalse(comparativePredicates([window(1, 120.001, 1)], [], ratio).writerTarget);
    assert.isFalse(comparativePredicates([window(1, null, 1)], [], ratio).writerTarget);
  });

  it("requires every window's writer p95 within 1.1x of the baseline", () => {
    const baseline = { writerP95Ms: 2 };
    assert.isTrue(
      comparativePredicates([window(2.2, 1, 1), window(1, 1, 1)], [], baseline).writerP95Target,
    );
    assert.isFalse(
      comparativePredicates([window(1, 1, 1), window(2.201, 1, 1)], [], baseline).writerP95Target,
    );
    assert.isFalse(comparativePredicates([window(null, 1, 1)], [], baseline).writerP95Target);
  });

  it("keeps the zero-margin loop comparison against the baseline median", () => {
    const baseline = { loopP99Ms: 13 };
    assert.isTrue(comparativePredicates([window(1, 1, 13)], [], baseline).loopComparison);
    assert.isFalse(
      comparativePredicates([window(1, 1, 12), window(1, 1, 13.001)], [], baseline).loopComparison,
    );
    // By construction a baseline whose median is its own limit fails against itself.
    const own = [window(1, 1, 12), window(1, 1, 13), window(1, 1, 14)];
    assert.isFalse(comparativePredicates(own, [], baseline).loopComparison);
  });

  it("matches churn by working set and bounds duration and p99 latency", () => {
    const baseline = { churn: baselineChurn };
    assert.isTrue(
      comparativePredicates([], [churn(9, 1_100, 110), churn(16, 2_200, 220)], baseline)
        .churnThroughput,
    );
    assert.isFalse(
      comparativePredicates([], [churn(9, 1_100.1, 1), churn(16, 1, 1)], baseline).churnThroughput,
    );
    assert.isFalse(
      comparativePredicates([], [churn(9, 1, 110.1), churn(16, 1, 1)], baseline).churnThroughput,
    );
    assert.isFalse(
      comparativePredicates([], [churn(10, 1, 1), churn(16, 1, 1)], baseline).churnThroughput,
    );
    assert.isFalse(
      comparativePredicates([], [churn(9, 1, 1)], { churn: [churn(9, 0, 1), churn(16, 1, 1)] })
        .churnThroughput,
    );
  });
});

describe("comparisonDetail", () => {
  it("counts windows within each limit so repeated runs give pass rates", () => {
    const detail = comparisonDetail(
      [window(1, 60, 12), window(3, 1, 14), window(1, 1, 13)],
      [churn(9, 1_200, 100), churn(16, 2_000, 300)],
      { writerP95Ms: 2, writerP99Ms: 10, loopP99Ms: 13, churn: baselineChurn },
    );
    assert.deepEqual(detail, {
      writerP99: { within: 2, of: 3 },
      writerP95: { within: 2, of: 3 },
      loop: { within: 2, of: 3 },
      churnDuration: { within: 1, of: 2 },
      churnLatency: { within: 1, of: 2 },
    });
    assert.deepEqual(comparisonDetail([], [], {}), {
      writerP99: null,
      writerP95: null,
      loop: null,
      churnDuration: null,
      churnLatency: null,
    });
  });
});

describe("splitComparativePredicates", () => {
  it("keeps a loop comparison failure out of the gating predicates", () => {
    const predicates = comparativePredicates(
      [window(1, 1, 14)],
      [churn(9, 1_000, 100), churn(16, 2_000, 200)],
      { writerP95Ms: 1, writerP99Ms: 1, loopP99Ms: 13, churn: baselineChurn },
    );
    assert.isFalse(predicates.loopComparison);
    assert.deepEqual(splitComparativePredicates(predicates), {
      gating: { writerTarget: true, writerP95Target: true, churnThroughput: true },
      informational: { loopComparison: false },
    });
  });
});
