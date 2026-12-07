import type {
  PullRequestCheck,
  PullRequestCheckObservation,
  ThreadPullRequestWatch,
} from "@t3tools/contracts";

/** A first read this long after the watch started cannot have seen the checks run. */
export const LATE_BASELINE_MS = 3 * 60_000;

/**
 * Whether a watch's first read reports what it finds. A baseline normally hides results from
 * before the watch. It must not hide them when checks were running as the watch started, or when
 * the read itself was delayed (a host rate limit, a restart) past the point they finished: the
 * thread is waiting for exactly those results and nothing later would report them.
 */
export function baselineIsNews(
  watch: Pick<ThreadPullRequestWatch, "checksPending" | "startedAt">,
  now: number,
): boolean {
  return watch.checksPending === true || now - Date.parse(watch.startedAt) >= LATE_BASELINE_MS;
}

const failedCheck = (check: PullRequestCheck) =>
  check.status === "failure" || check.status === "cancelled" || check.status === "action-required";

export function observationInFlight(observation: PullRequestCheckObservation | undefined): boolean {
  return (
    observation !== undefined &&
    (!observation.enumerationComplete ||
      observation.workflowState !== "complete" ||
      (observation.requiredSetKnown &&
        ["unknown", "missing", "pending"].includes(observation.requiredState)))
  );
}

export interface ObservedPass {
  readonly kind: "checks-passed";
  readonly count: number;
  readonly required: boolean;
  readonly observed: {
    readonly successful: number;
    readonly skipped: number;
    readonly neutral: number;
  };
}

export type ObservedChange =
  | { readonly kind: "checks-failed"; readonly failed: ReadonlyArray<PullRequestCheck> }
  | ObservedPass
  | {
      readonly kind: "checks-finished";
      readonly passed: number;
      readonly failing: ReadonlyArray<PullRequestCheck>;
    };

export function evaluateObservedChecks(input: {
  readonly headSha: string | null;
  readonly checks: ReadonlyArray<PullRequestCheck>;
  readonly observation: PullRequestCheckObservation;
  readonly failedChecks: ReadonlyArray<string>;
  readonly passed: boolean;
  readonly passedChecks: ReadonlyArray<string>;
  readonly owedChecks: ReadonlyArray<string>;
  /** The watch's first read of the head it started on. */
  readonly baseline?: boolean;
  /** See `baselineIsNews`; read only for a baseline. */
  readonly baselineIsNews?: boolean;
}) {
  const state = classifyCheckObservation(input.headSha, input.checks, input.observation);
  const failures = state.sameHead ? input.checks.filter(failedCheck) : [];
  const newlyFailed = failures.filter((check) => !input.failedChecks.includes(check.name));
  // Absence in a partial read says nothing about a previously observed result.
  const failedChecks = state.complete
    ? failures.map((check) => check.name)
    : [...new Set([...input.failedChecks, ...failures.map((check) => check.name)])];
  const names = input.checks
    .filter((check) => check.status !== "pending")
    .map((check) => check.name);
  const grew = names.some((name) => !input.passedChecks.includes(name));
  const pass: ObservedPass | undefined =
    state.ready && (!input.passed || grew)
      ? {
          kind: "checks-passed",
          count: state.required ? state.gate.length : names.length,
          required: state.required,
          observed: {
            successful: state.successful,
            skipped: state.skipped,
            neutral: state.neutral,
          },
        }
      : undefined;
  const settled = state.complete && input.observation.workflowState === "complete";
  const pending =
    state.complete &&
    (input.observation.workflowState === "pending" ||
      input.checks.some((check) => check.status === "pending"));
  // Nothing left to run: only then can a failed gate be called finished.
  const quiet = settled && !input.checks.some((check) => check.status === "pending");
  const baseline = input.baseline === true;
  const changes: Array<ObservedChange> = [];
  if (newlyFailed.length > 0 && (!baseline || input.baselineIsNews === true)) {
    changes.push({ kind: "checks-failed", failed: newlyFailed });
  }
  // A gate that had already passed while optional checks still ran is not news at the start.
  if (pass !== undefined && (!baseline || (input.baselineIsNews === true && quiet))) {
    changes.push(pass);
  }
  let owedChecks = settled ? [] : input.owedChecks;
  if (failures.length > 0 && !state.ready) {
    // A failure seen while other checks still run, or a failed check that ran again, owes one
    // wake once every check has finished: the first failure wake came before the full result.
    const rerun = state.complete && input.failedChecks.some((name) => !failedChecks.includes(name));
    if (!quiet) {
      if (input.owedChecks.length > 0 || rerun || newlyFailed.length > 0) owedChecks = failedChecks;
    } else if (input.owedChecks.length > 0 || rerun) {
      changes.push({ kind: "checks-finished", passed: state.successful, failing: failures });
    }
  }
  return {
    changes,
    newlyFailed,
    pass,
    failedChecks,
    passed: state.ready ? true : settled || pending ? false : input.passed,
    passedChecks: state.ready ? names : settled || pending ? [] : input.passedChecks,
    owedChecks,
  };
}

export function classifyCheckObservation(
  headSha: string | null,
  checks: ReadonlyArray<PullRequestCheck>,
  observation: PullRequestCheckObservation,
) {
  const sameHead = headSha !== null && observation.headSha === headSha;
  const complete = sameHead && observation.enumerationComplete;
  const required = observation.requiredSetKnown;
  const gate = required ? observation.requiredChecks : checks.map((check) => check.name);
  const successful = checks.filter((check) => check.status === "success").length;
  return {
    sameHead,
    complete,
    required,
    gate,
    successful,
    skipped: checks.filter((check) => check.status === "skipped").length,
    neutral: checks.filter((check) => check.status === "neutral").length,
    ready:
      complete &&
      (required
        ? observation.requiredState === "success" && gate.length > 0
        : observation.workflowState === "complete" &&
          successful > 0 &&
          checks.every((check) => check.status !== "pending" && !failedCheck(check))),
  };
}
