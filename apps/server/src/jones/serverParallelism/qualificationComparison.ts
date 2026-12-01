// Comparative qualification predicates. Pure so the same rules score a real
// candidate and an A/A calibration run (a second baseline standing in as the
// candidate). Every numeric tolerance here is the accepted qualification limit.

export interface ComparisonBaseline {
  readonly writerP99Ms?: number | undefined;
  readonly writerP95Ms?: number | undefined;
  readonly loopP99Ms?: number | undefined;
  readonly churn?: readonly ComparisonChurnWindow[] | undefined;
}

export interface ComparisonWindow {
  readonly writer: { readonly p95: number | null; readonly p99: number | null };
  readonly loop: { readonly p99: number };
}

export interface ComparisonChurnWindow {
  readonly workingSet: number;
  readonly durationMs: number;
  readonly latency: { readonly p99: number | null };
}

export type ComparisonOutcome = boolean | "unknown";

export interface ComparativePredicates {
  readonly writerTarget: ComparisonOutcome;
  readonly writerP95Target: ComparisonOutcome;
  readonly loopComparison: ComparisonOutcome;
  readonly churnThroughput: ComparisonOutcome;
}

const comparisonLimits = {
  writerP99FloorMs: 50,
  writerP99Ratio: 1.2,
  writerP95Ratio: 1.1,
  churnRatio: 1.1,
} as const;

const writerP99Limit = (baselineP99Ms: number) =>
  Math.max(comparisonLimits.writerP99FloorMs, comparisonLimits.writerP99Ratio * baselineP99Ms);

const writerP99WithinLimit = (window: ComparisonWindow, baselineP99Ms: number) =>
  (window.writer.p99 ?? Infinity) <= writerP99Limit(baselineP99Ms);

const writerP95WithinLimit = (window: ComparisonWindow, baselineP95Ms: number) =>
  (window.writer.p95 ?? Infinity) <= comparisonLimits.writerP95Ratio * baselineP95Ms;

// Zero margin against the baseline median. Informational only (see splitComparativePredicates).
const loopWithinLimit = (window: ComparisonWindow, baselineLoopP99Ms: number) =>
  window.loop.p99 <= baselineLoopP99Ms;

function churnWindowWithinLimit(
  window: ComparisonChurnWindow,
  baseline: readonly ComparisonChurnWindow[],
) {
  const reference = baseline.find((item) => item.workingSet === window.workingSet);
  if (!reference || !Number.isFinite(reference.durationMs) || reference.durationMs <= 0)
    return { duration: false, latency: false };
  return {
    duration: window.durationMs <= comparisonLimits.churnRatio * reference.durationMs,
    latency:
      (window.latency.p99 ?? Infinity) <=
      comparisonLimits.churnRatio * (reference.latency.p99 ?? 0),
  };
}

/** The four candidate-versus-baseline predicates. Absent baseline evidence stays unknown. */
export function comparativePredicates(
  windows: readonly ComparisonWindow[],
  churnWindows: readonly ComparisonChurnWindow[],
  baseline: ComparisonBaseline,
): ComparativePredicates {
  const { writerP99Ms, writerP95Ms, loopP99Ms, churn } = baseline;
  return {
    writerTarget:
      writerP99Ms === undefined
        ? "unknown"
        : windows.every((window) => writerP99WithinLimit(window, writerP99Ms)),
    writerP95Target:
      writerP95Ms === undefined
        ? "unknown"
        : windows.every((window) => writerP95WithinLimit(window, writerP95Ms)),
    loopComparison:
      loopP99Ms === undefined
        ? "unknown"
        : windows.every((window) => loopWithinLimit(window, loopP99Ms)),
    churnThroughput:
      churn?.length === 2
        ? churnWindows.every((window) => {
            const result = churnWindowWithinLimit(window, churn);
            return result.duration && result.latency;
          })
        : "unknown",
  };
}

/**
 * Owner decision (M Jones, 2026-12-01): the loop p99 comparison is computed and
 * reported but no longer gates qualification. The others keep gating.
 */
export function splitComparativePredicates(predicates: ComparativePredicates) {
  const { loopComparison, ...gating } = predicates;
  return { gating, informational: { loopComparison } };
}

/** Per-window counts behind each predicate, so repeated calibration runs yield pass rates. */
export function comparisonDetail(
  windows: readonly ComparisonWindow[],
  churnWindows: readonly ComparisonChurnWindow[],
  baseline: ComparisonBaseline,
) {
  const count = (values: readonly boolean[]) => ({
    within: values.filter(Boolean).length,
    of: values.length,
  });
  const { writerP99Ms, writerP95Ms, loopP99Ms, churn } = baseline;
  const churnResults =
    churn?.length === 2 ? churnWindows.map((window) => churnWindowWithinLimit(window, churn)) : [];
  return {
    writerP99:
      writerP99Ms === undefined
        ? null
        : count(windows.map((window) => writerP99WithinLimit(window, writerP99Ms))),
    writerP95:
      writerP95Ms === undefined
        ? null
        : count(windows.map((window) => writerP95WithinLimit(window, writerP95Ms))),
    loop:
      loopP99Ms === undefined
        ? null
        : count(windows.map((window) => loopWithinLimit(window, loopP99Ms))),
    churnDuration: churn?.length === 2 ? count(churnResults.map((item) => item.duration)) : null,
    churnLatency: churn?.length === 2 ? count(churnResults.map((item) => item.latency)) : null,
  };
}
