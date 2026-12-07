// A/A calibration: a second unchanged baseline scored as if it were the candidate.
// If the comparator rejects the baseline against itself, a candidate result
// from the same comparator is not evidence about the candidate.
import {
  comparativePredicates,
  comparisonDetail,
  comparisonFormOrder,
  comparisonForms,
} from "../../../apps/server/src/jones/serverParallelism/qualificationComparison.ts";
import { qualificationFixtureId } from "../../../apps/server/src/jones/serverParallelism/qualificationFixture.ts";

/** Comparative predicates that must hold A/A before a candidate comparison can qualify. */
export const calibrationGatingPredicates = ["writerTarget", "writerP95Target", "churnThroughput"];

/**
 * Reported with its own pass rate but not gating, as in candidate qualification
 * (owner decision). With zero margin against the baseline median it fails A/A by construction.
 */
export const calibrationReportedPredicates = ["loopComparison"];

/** Same-source, same-profile, cleanly retired baseline evidence. */
export function baselineUsable(value, { profile, source }) {
  return (
    value?.schema === "jones.server-parallelism.baseline/v1" &&
    value.fixtureId === qualificationFixtureId &&
    value.profile === profile &&
    typeof source === "string" &&
    /^[a-f0-9]{40}$/.test(source) &&
    value.source === source &&
    value.outcome === "passed" &&
    value.cleanupProved === true &&
    value.windows?.length >= 3 &&
    value.acquisitions >= 500 &&
    value.files === 512 &&
    [value.writer?.p95, value.writer?.p99, value.loop?.p99].every(
      (limit) => Number.isFinite(limit) && limit > 0,
    )
  );
}

/** The one mapping from a baseline report to comparison limits, for candidates and A/A alike. */
export const baselineLimits = (baseline) => ({
  writerP99Ms: baseline.writer.p99,
  writerP95Ms: baseline.writer.p95,
  loopP99Ms: baseline.loop.p99,
  // Matched residency: the per-key LRU baseline at the candidate's total cap.
  churn: baseline.cappedChurnWindows,
  writerSamplesMs: baseline.windows.map((window) => window.writerSamplesMs),
});

/** runNativeQualification's baseline options, derived from baselineLimits() only. */
export const nativeBaselineOptions = (limits) => ({
  baselineWriterP99Ms: limits.writerP99Ms,
  baselineWriterP95Ms: limits.writerP95Ms,
  baselineLoopP99Ms: limits.loopP99Ms,
  baselineChurn: limits.churn,
  baselineWriterSamplesMs: limits.writerSamplesMs,
});

const gate = (values) =>
  values.some((value) => value === false)
    ? false
    : values.every((value) => value === true)
      ? true
      : "unknown";

/** Score `calibration` against `reference` exactly as qualify.mjs scores a candidate. */
export function scoreCalibration(reference, calibration, binding) {
  const usable = baselineUsable(reference, binding) && baselineUsable(calibration, binding);
  const predicates = usable
    ? comparativePredicates(
        calibration.windows,
        calibration.cappedChurnWindows ?? [],
        baselineLimits(reference),
      )
    : Object.fromEntries(
        [...calibrationGatingPredicates, ...calibrationReportedPredicates].map((name) => [
          name,
          "unknown",
        ]),
      );
  return {
    schema: "jones.server-parallelism.calibration/v1",
    eligible: false,
    profile: binding.profile,
    source: binding.source,
    usable,
    gate: gate(calibrationGatingPredicates.map((name) => predicates[name])),
    gating: Object.fromEntries(calibrationGatingPredicates.map((name) => [name, predicates[name]])),
    reported: Object.fromEntries(
      calibrationReportedPredicates.map((name) => [name, predicates[name]]),
    ),
    detail: usable
      ? comparisonDetail(
          calibration.windows,
          calibration.cappedChurnWindows ?? [],
          baselineLimits(reference),
        )
      : null,
    // Report-only statistic forms at the unchanged ratios (owner decisions D1/D3).
    forms: usable
      ? comparisonForms(
          calibration.windows,
          calibration.cappedChurnWindows ?? [],
          baselineLimits(reference),
        )
      : null,
    meaning:
      "Ineligible A/A calibration: a second unchanged baseline scored as the candidate. The gate covers the gating comparative predicates; reported predicates carry their own pass rate.",
  };
}

/**
 * A candidate's comparative result says nothing about the candidate when the
 * same comparator did not pass A/A in that run. Such a result is marked
 * `inconclusive`: neither a pass nor a regression. Unknown stays unknown.
 */
export function interpretCandidatePredicates(predicates, score) {
  const interpreted = { ...predicates };
  const inconclusive = [];
  for (const name of calibrationGatingPredicates) {
    const value = predicates?.[name];
    if (typeof value === "boolean" && score?.gating?.[name] !== true) {
      interpreted[name] = "inconclusive";
      inconclusive.push(name);
    }
  }
  return { predicates: interpreted, inconclusive };
}

/**
 * Adoption rule from the R2 diagnosis, at least 19 of 20 ordered pairings, applied
 * as a rate: 29 of 30 for six baselines.
 */
export const adoptionPassRate = 19 / 20;
export const calibrationMatrixBaselines = 6;

const tally = (values) => ({
  passed: values.filter((value) => value === true).length,
  failed: values.filter((value) => value === false).length,
  unknown: values.filter((value) => value !== true && value !== false).length,
  of: values.length,
});

/**
 * Score every ordered pairing of unchanged baselines and name the first form in
 * comparisonFormOrder meeting the adoption rule. The recommendation informs an
 * owner decision and gates nothing; incomplete evidence is inconclusive.
 */
export function calibrationMatrix(baselines, binding, expected = calibrationMatrixBaselines) {
  const usable = baselines.map((value) => baselineUsable(value, binding));
  const pairings = [];
  for (const [i, reference] of baselines.entries())
    for (const [j, calibration] of baselines.entries()) {
      if (i === j) continue;
      const score = scoreCalibration(reference, calibration, binding);
      pairings.push({
        reference: i,
        candidate: j,
        gating: score.gating,
        reported: score.reported,
        forms: score.forms,
      });
    }
  const expectedPairings = expected * (expected - 1);
  const cohortsComplete =
    baselines.length === expected && usable.every(Boolean) && pairings.length === expectedPairings;
  const predicates = Object.fromEntries(
    [...calibrationGatingPredicates, ...calibrationReportedPredicates].map((name) => [
      name,
      tally(pairings.map((pairing) => pairing.gating[name] ?? pairing.reported[name])),
    ]),
  );
  const complete =
    cohortsComplete && calibrationGatingPredicates.every((name) => predicates[name].unknown === 0);
  const forms = {
    ...Object.fromEntries(
      Object.entries(comparisonFormOrder).map(([statistic, order]) => [
        statistic,
        Object.fromEntries(
          order.map((form) => [
            form,
            tally(pairings.map((pairing) => pairing.forms?.[statistic]?.[form] ?? "unknown")),
          ]),
        ),
      ]),
    ),
    churnLatencyP99: tally(pairings.map((pairing) => pairing.forms?.churnLatencyP99 ?? "unknown")),
  };
  const recommendation = Object.fromEntries(
    Object.entries(comparisonFormOrder).map(([statistic, order]) => {
      if (!cohortsComplete) return [statistic, { result: "inconclusive", form: null }];
      // An unscored form may still be the first one that meets the adoption rate.
      for (const form of order) {
        const count = forms[statistic][form];
        if (count.unknown > 0) return [statistic, { result: "inconclusive", form: null }];
        if (count.passed >= adoptionPassRate * expectedPairings)
          return [
            statistic,
            { result: form === order[0] ? "current-form-passes" : "adopt-form", form },
          ];
      }
      return [statistic, { result: "no-form-passes", form: null }];
    }),
  );
  return {
    schema: "jones.server-parallelism.calibration-matrix/v1",
    eligible: false,
    profile: binding.profile,
    source: binding.source,
    baselines: baselines.length,
    usableBaselines: usable.filter(Boolean).length,
    expectedPairings,
    complete,
    adoptionRule: { passRate: adoptionPassRate, ratiosUnchanged: true },
    predicates,
    forms,
    recommendation,
    pairings,
    meaning:
      "Ineligible A/A matrix: every ordered pairing of unchanged same-source baselines scored as a candidate. Each recommendation names the first form (current form first, then simplest) passing at least 19 of 20 pairings at unchanged ratios; adopting a new form is an owner decision, and no-form-passes sends that predicate to the owner as informational. Incomplete evidence is inconclusive, never a pass or a fail.",
  };
}
