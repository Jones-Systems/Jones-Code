// Comparative qualification predicates. Pure so the same rules score a real
// candidate and an A/A calibration run (a second baseline standing in as the
// candidate). Every numeric tolerance here is the accepted qualification limit.

export interface ComparisonBaseline {
  readonly writerP99Ms?: number | undefined;
  readonly writerP95Ms?: number | undefined;
  readonly loopP99Ms?: number | undefined;
  readonly churn?: readonly ComparisonChurnWindow[] | undefined;
  /** Raw baseline writer samples per window, for the report-only pooled form. */
  readonly writerSamplesMs?: readonly (readonly number[] | undefined)[] | undefined;
}

export interface ComparisonWindow {
  readonly writer: { readonly p95: number | null; readonly p99: number | null };
  readonly loop: { readonly p99: number };
  /** Every writer transaction latency in the window; report-only forms only. */
  readonly writerSamplesMs?: readonly number[] | undefined;
}

export interface ComparisonChurnWindow {
  readonly workingSet: number;
  readonly durationMs: number;
  readonly latency: { readonly p99: number | null };
  /** Wall time of each of the three passes; report-only forms only. */
  readonly passDurationsMs?: readonly number[] | undefined;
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
        ? churnOutcome(churnWindows, churn, (result) => result.duration && result.latency)
        : "unknown",
  };
}

/**
 * Every candidate window must pass against its matched reference. A window with
 * no reference fails; a reference working set the candidate never reported
 * leaves the result unknown, so an empty or partial run cannot pass vacuously.
 */
function churnOutcome(
  churnWindows: readonly ComparisonChurnWindow[],
  churn: readonly ComparisonChurnWindow[],
  accept: (result: { readonly duration: boolean; readonly latency: boolean }) => boolean,
): ComparisonOutcome {
  if (!churnWindows.every((window) => accept(churnWindowWithinLimit(window, churn)))) return false;
  return churn.every(
    (reference) =>
      churnWindows.filter((window) => window.workingSet === reference.workingSet).length === 1,
  )
    ? true
    : "unknown";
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

const median = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

/** Nearest-rank p95, as `percentiles` in combinedQualification.ts computes it. */
const p95 = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? null;
};

function isTimingSamples(samples: unknown): samples is readonly number[] {
  if (!Array.isArray(samples) || samples.length === 0) return false;
  for (const sample of samples) {
    if (typeof sample !== "number" || !Number.isFinite(sample) || sample < 0) return false;
  }
  return true;
}

function pooledWriterSamples(samples: readonly (readonly number[] | undefined)[]): number[] | null {
  if (!Array.isArray(samples) || samples.length < 3) return null;
  for (const window of samples) {
    if (!isTimingSamples(window)) return null;
  }
  return samples.flat();
}

const within = (value: number | null, reference: number | null, ratio: number) =>
  value === null || reference === null || !Number.isFinite(reference) || reference <= 0
    ? ("unknown" as const)
    : value <= ratio * reference;

/**
 * Statistic forms scored side by side, at the unchanged ratios, so repeated
 * A/A calibration can show which form a baseline passes against itself. Report
 * only: the gating predicates above are unchanged until the owner adopts a form.
 * Within each list the current gating form comes first, then simplest first.
 */
export const comparisonFormOrder = {
  writerP95: ["everyWindow", "medianWindow", "pooled"],
  churnDuration: ["everyWindow", "medianPass"],
} as const;

export function comparisonForms(
  windows: readonly ComparisonWindow[],
  churnWindows: readonly ComparisonChurnWindow[],
  baseline: ComparisonBaseline,
) {
  const { writerP95Ms, churn, writerSamplesMs } = baseline;
  const ratio = comparisonLimits.writerP95Ratio;
  const candidatePooled = pooledWriterSamples(windows.map((window) => window.writerSamplesMs));
  const baselinePooled = writerSamplesMs ? pooledWriterSamples(writerSamplesMs) : null;
  const churnReady = churn?.length === 2;
  const medianPass = ({ passDurationsMs }: ComparisonChurnWindow) =>
    isTimingSamples(passDurationsMs) && passDurationsMs.length === 3
      ? median(passDurationsMs)
      : null;
  const medianPassOutcome = (): ComparisonOutcome => {
    if (!churnReady) return "unknown";
    const results = churn.map((reference) => {
      const matches = churnWindows.filter((window) => window.workingSet === reference.workingSet);
      return matches.length === 1
        ? within(medianPass(matches[0]!), medianPass(reference), comparisonLimits.churnRatio)
        : "unknown";
    });
    const unmatched = churnWindows.some(
      (window) => !churn.some((reference) => reference.workingSet === window.workingSet),
    );
    return unmatched || results.includes(false)
      ? false
      : results.every((value) => value === true)
        ? true
        : "unknown";
  };
  return {
    writerP95: {
      everyWindow:
        writerP95Ms === undefined
          ? ("unknown" as const)
          : windows.every((window) => writerP95WithinLimit(window, writerP95Ms)),
      medianWindow:
        writerP95Ms === undefined ||
        windows.length < 3 ||
        windows.some((window) => window.writer.p95 === null)
          ? ("unknown" as const)
          : within(median(windows.map((window) => window.writer.p95!)), writerP95Ms, ratio),
      pooled:
        candidatePooled && baselinePooled
          ? within(p95(candidatePooled), p95(baselinePooled), ratio)
          : ("unknown" as const),
    },
    churnDuration: {
      everyWindow: churnReady
        ? churnOutcome(churnWindows, churn, (result) => result.duration)
        : ("unknown" as const),
      medianPass: medianPassOutcome(),
    },
    // Owner decision D1 candidate: churn latency p99 on its own (a maximum over
    // a poll-quantized distribution). Today it gates inside churnThroughput.
    churnLatencyP99: churnReady
      ? churnOutcome(churnWindows, churn, (result) => result.latency)
      : ("unknown" as const),
  };
}

export type ComparisonForms = ReturnType<typeof comparisonForms>;
