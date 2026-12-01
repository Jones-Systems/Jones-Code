import { assert, describe, it } from "@effect/vitest";
import {
  comparativePredicates,
  comparisonDetail,
  comparisonForms,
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

describe("churn coverage", () => {
  it("leaves churn unknown when the candidate omits a reference working set", () => {
    const baseline = { churn: baselineChurn };
    assert.equal(comparativePredicates([], [], baseline).churnThroughput, "unknown");
    assert.equal(
      comparativePredicates([], [churn(9, 1_000, 100)], baseline).churnThroughput,
      "unknown",
    );
    assert.equal(
      comparativePredicates([], [churn(9, 1_000, 100), churn(9, 1_000, 100)], baseline)
        .churnThroughput,
      "unknown",
    );
    // A failing window still fails even when coverage is incomplete.
    assert.isFalse(comparativePredicates([], [churn(9, 2_000, 100)], baseline).churnThroughput);
  });
});

describe("comparisonForms", () => {
  const sampled = (p95: number, samples: readonly number[]): ComparisonWindow => ({
    writer: { p95, p99: p95 },
    loop: { p99: 1 },
    writerSamplesMs: samples,
  });
  const passes = (workingSet: number, durationMs: number, p99: number, passes: number[]) =>
    ({
      ...churn(workingSet, durationMs, p99),
      passDurationsMs: passes,
    }) satisfies ComparisonChurnWindow;
  // Twenty samples each, so nearest-rank p95 is the 19th value.
  const flat = (value: number, high = value) => [...Array.from({ length: 19 }, () => value), high];

  it("scores the writer p95 forms side by side at the unchanged 1.1x ratio", () => {
    const baseline = {
      writerP95Ms: 1,
      writerSamplesMs: [flat(1), flat(1), flat(1)],
    };
    // A first window with a slow tail fails every-window but not the median or pooled forms.
    const tail = [...Array.from({ length: 18 }, () => 1), 1.3, 1.3];
    const noisy = [sampled(1.3, tail), sampled(1, flat(1)), sampled(1.05, flat(1.05))];
    assert.deepEqual(comparisonForms(noisy, [], baseline).writerP95, {
      everyWindow: false,
      medianWindow: true,
      pooled: true,
    });
    const slower = [sampled(1.2, flat(1.2)), sampled(1.2, flat(1.2)), sampled(1, flat(1))];
    assert.deepEqual(comparisonForms(slower, [], baseline).writerP95, {
      everyWindow: false,
      medianWindow: false,
      pooled: false,
    });
    // At the exact boundary each form passes.
    const boundary = [sampled(1.1, flat(1.1)), sampled(1.1, flat(1.1)), sampled(1.1, flat(1.1))];
    assert.deepEqual(comparisonForms(boundary, [], baseline).writerP95, {
      everyWindow: true,
      medianWindow: true,
      pooled: true,
    });
  });

  it("keeps a form unknown without its raw material", () => {
    const windows = [window(1, 1, 1), window(1, 1, 1), window(1, 1, 1)];
    assert.deepEqual(comparisonForms(windows, [], { writerP95Ms: 1 }).writerP95, {
      everyWindow: true,
      medianWindow: true,
      pooled: "unknown",
    });
    assert.equal(
      comparisonForms([window(null, 1, 1), window(1, 1, 1), window(1, 1, 1)], [], {
        writerP95Ms: 1,
      }).writerP95.medianWindow,
      "unknown",
    );
    assert.deepEqual(comparisonForms([], [], {}), {
      writerP95: { everyWindow: "unknown", medianWindow: "unknown", pooled: "unknown" },
      churnDuration: { everyWindow: "unknown", medianPass: "unknown" },
      churnLatencyP99: "unknown",
    });
  });

  it("scores churn duration per window and by median pass, and latency p99 alone", () => {
    const baseline = {
      churn: [
        passes(9, 3_000, 100, [1_000, 1_000, 1_000]),
        passes(16, 6_000, 200, [2_000, 2_000, 2_000]),
      ],
    };
    // One slow pass moves the window total over 1.1x but not the median pass.
    const candidate = [
      passes(9, 3_400, 130, [1_400, 1_000, 1_000]),
      passes(16, 6_000, 200, [2_000, 2_000, 2_000]),
    ];
    const forms = comparisonForms([], candidate, baseline);
    assert.deepEqual(forms.churnDuration, { everyWindow: false, medianPass: true });
    assert.isFalse(forms.churnLatencyP99);
    assert.deepEqual(
      comparisonForms([], [passes(9, 3_000, 100, [1_000, 1_000, 1_000])], baseline).churnDuration,
      { everyWindow: "unknown", medianPass: "unknown" },
    );
    assert.isFalse(
      comparisonForms([], [...candidate, passes(10, 1, 1, [1, 1, 1])], baseline).churnDuration
        .medianPass,
    );
    assert.equal(
      comparisonForms([], [churn(9, 3_000, 100), churn(16, 6_000, 200)], baseline).churnDuration
        .medianPass,
      "unknown",
    );
  });

  it("keeps malformed report-only samples from affecting a valid gating comparison", () => {
    const windows = [sampled(1, flat(1)), sampled(1, flat(1)), sampled(1, flat(1))];
    const candidate = [
      passes(9, 3_000, 100, [1_000, 1_000, 1_000]),
      passes(16, 6_000, 200, [2_000, 2_000, 2_000]),
    ];
    const gating = { writerP99Ms: 1, writerP95Ms: 1, loopP99Ms: 1 };
    const expected = comparativePredicates(windows, candidate, { ...gating, churn: candidate });
    assert.deepEqual(expected, {
      writerTarget: true,
      writerP95Target: true,
      loopComparison: true,
      churnThroughput: true,
    });

    for (const malformed of [{ length: 3 }, [1_000, 1_000, "invalid"], [1_000, 1_000, NaN]]) {
      const baseline = {
        ...gating,
        churn: [
          { ...candidate[0]!, passDurationsMs: malformed as readonly number[] },
          candidate[1]!,
        ],
        writerSamplesMs: [flat(1), [1, NaN], flat(1)],
      };
      assert.deepEqual(comparativePredicates(windows, candidate, baseline), expected);
      const forms = comparisonForms(windows, candidate, baseline);
      assert.deepEqual(forms.churnDuration, { everyWindow: true, medianPass: "unknown" });
      assert.isTrue(forms.churnLatencyP99);
      assert.deepEqual(forms.writerP95, {
        everyWindow: true,
        medianWindow: true,
        pooled: "unknown",
      });
    }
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
