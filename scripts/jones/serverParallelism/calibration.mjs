// A/A calibration: a second unchanged baseline scored as if it were the candidate.
// If the comparator rejects the baseline against itself, a candidate result
// from the same comparator is not evidence about the candidate.
import {
  comparativePredicates,
  comparisonDetail,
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

export const baselineLimits = (baseline) => ({
  writerP99Ms: baseline.writer.p99,
  writerP95Ms: baseline.writer.p95,
  loopP99Ms: baseline.loop.p99,
  churn: baseline.cappedChurnWindows,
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
    meaning:
      "Ineligible A/A calibration: a second unchanged baseline scored as the candidate. The gate covers the gating comparative predicates; reported predicates carry their own pass rate.",
  };
}
