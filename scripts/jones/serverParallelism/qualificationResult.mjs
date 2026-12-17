import { nativeBlockReceiptPredicate } from "./native-block-proof.mjs";

// One gate for CLI reports. A truthy string, absent predicate or empty set never qualifies.
export function qualificationDecision(predicates, required = []) {
  const values = {
    ...Object.fromEntries(required.map((name) => [name, "unknown"])),
    ...predicates,
  };
  const entries = Object.entries(values);
  if (entries.length === 0)
    return { outcome: "unknown", passed: false, failed: [], unknown: ["predicates"] };
  const failed = entries.filter(([, value]) => value === false).map(([name]) => name);
  // A comparison its own A/A did not support in the same run: neither pass nor fail.
  const inconclusive = entries
    .filter(([, value]) => value === "inconclusive")
    .map(([name]) => name);
  const unknown = entries
    .filter(([, value]) => value !== true && value !== false && value !== "inconclusive")
    .map(([name]) => name);
  return {
    outcome: failed.length
      ? "failed"
      : inconclusive.length
        ? "inconclusive"
        : unknown.length
          ? "unknown"
          : "passed",
    passed: failed.length === 0 && inconclusive.length === 0 && unknown.length === 0,
    failed,
    inconclusive,
    unknown,
  };
}

/** A report outcome as an aggregate predicate value; anything else stays unknown. */
export const outcomePredicate = (outcome) =>
  outcome === "passed"
    ? true
    : outcome === "failed"
      ? false
      : outcome === "inconclusive"
        ? "inconclusive"
        : "unknown";

/**
 * Every command passed, except a non-zero exit already recorded by its own
 * readable report: that exit is accounted for by the report's predicate.
 * The absolute-only projection also accounts for unknown native comparisons
 * when it has a readable absolute-only result from the same report.
 */
export function commandsSucceeded(results, reports, { absoluteOnly = false } = {}) {
  return (
    results.length > 0 &&
    results.every(
      (result) =>
        result.outcome === "passed" ||
        (result.capturedExit === true &&
          result.code === 1 &&
          reports.some(
            (report) =>
              report.name === result.name &&
              report.error === undefined &&
              (["failed", "inconclusive"].includes(report.outcome) ||
                (absoluteOnly &&
                  report.outcome === "unknown" &&
                  ["passed", "failed", "unknown"].includes(report.interpretation?.absoluteOnly))),
          )),
    )
  );
}

export const requiredNativePredicates = [
  "productiveOverlap",
  "serializedNegativeControl",
  "normalTargets",
  "writerTarget",
  "writerP95Target",
  "shutdownProved",
  "noSteadyChurn",
  "churnFailuresAbsent",
  "resourcesComplete",
  "observationComplete",
  "lifecycleBounds",
  "guardianResourcesObserved",
  "aggregateResourceBudget",
  "childRssWithinBudget",
  "churnThroughput",
];

/** Exact receipt fan-in, independently of subprocess success. Per-OS CI requires all eight cases. */
export function nativeBlockMatrixDecision(receipts, expected) {
  if (
    !Array.isArray(receipts) ||
    !Array.isArray(expected) ||
    ![8, 16].includes(expected.length) ||
    expected.some(
      (value) =>
        !value ||
        !["linux-x64", "macos-arm64"].includes(value.os) ||
        !["source", "bundle", "electron", "sea"].includes(value.form) ||
        !["laptop", "vps"].includes(value.profile) ||
        !/^[a-f0-9]{64}$/.test(value.build ?? ""),
    )
  )
    return { predicate: "unknown", cases: [] };
  const oses = [...new Set(expected.map((value) => value.os))];
  if (oses.some((os) => expected.filter((value) => value.os === os).length !== 8))
    return { predicate: "unknown", cases: [] };
  const key = (value) => JSON.stringify([value.os, value.form, value.profile]);
  if (new Set(expected.map(key)).size !== expected.length)
    return { predicate: "unknown", cases: [] };
  const cases = expected.map((binding) => {
    const matches = receipts.filter(
      (receipt) => receipt?.proof && key(receipt.proof) === key(binding),
    );
    const predicate =
      matches.length === 1 &&
      matches[0].artifactsVerified === true &&
      matches[0].outcome === "passed" &&
      matches[0].predicate === true &&
      matches[0].skipped !== true
        ? nativeBlockReceiptPredicate(matches[0].proof, binding)
        : "unknown";
    return { ...binding, predicate };
  });
  const unexpected = receipts.some(
    (receipt) =>
      !receipt?.proof || !expected.some((binding) => key(binding) === key(receipt.proof)),
  );
  return {
    predicate: unexpected
      ? "unknown"
      : cases.some((value) => value.predicate === false)
        ? false
        : cases.every((value) => value.predicate === true)
          ? true
          : "unknown",
    cases,
  };
}

/** Predicates only the full runtime matrix can establish. */
export const fullMatrixOnlyPredicates = [
  "cleanupProved",
  "fullMatrix",
  "nativeExecutionAtParentLoss",
];

/**
 * Per-OS fan-in. `source-evidence` cannot produce full-matrix evidence: those
 * predicates are reported unknown beside its gate, which uses scoped cleanup.
 * Only `full` can qualify the matrix.
 */
export function aggregateQualification({
  scope,
  profiles,
  forms,
  predicates,
  reports,
  results,
  blockReceipts,
  blockExpected,
  admissionClosed,
}) {
  const lifecycleReports = reports.filter((value) =>
    /^(baseline|native|packaging)-/.test(value.name),
  );
  const expectedLifecycleReports = profiles.length * (2 + 2 * forms.length);
  const scopedCleanupProved =
    !admissionClosed &&
    lifecycleReports.length === expectedLifecycleReports &&
    lifecycleReports.every((value) => value.cleanupProved === true);
  const faults = results.filter((value) => value.name.startsWith("fault-"));
  const matrixCells = profiles.length * forms.length;
  const fullMatrixPredicates = {
    cleanupProved:
      scopedCleanupProved &&
      blockReceipts.length === matrixCells &&
      blockReceipts.every((value) => value.cleanupProved === true) &&
      faults.length === matrixCells &&
      faults.every((value) => value.outcome === "passed" && value.capturedExit === true),
    fullMatrix: blockExpected.length === 8,
    nativeExecutionAtParentLoss: predicates.nativeExecutionAtParentLoss ?? "unknown",
  };
  const scoped = Object.fromEntries(
    Object.entries(predicates).filter(([name]) => !fullMatrixOnlyPredicates.includes(name)),
  );
  if (scope === "full") {
    const gating = { ...scoped, ...fullMatrixPredicates };
    const decision = qualificationDecision(gating);
    return {
      ...decision,
      predicates: gating,
      fullMatrixPredicates,
      scopedCleanupProved,
      qualifiesFullMatrix: decision.passed,
    };
  }
  const gating = { ...scoped, scopedCleanupProved };
  return {
    ...qualificationDecision(gating),
    predicates: gating,
    fullMatrixPredicates: Object.fromEntries(
      fullMatrixOnlyPredicates.map((name) => [name, "unknown"]),
    ),
    scopedCleanupProved,
    qualifiesFullMatrix: false,
  };
}
