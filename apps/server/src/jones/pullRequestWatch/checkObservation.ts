import type { PullRequestCheckObservation } from "@t3tools/contracts/jones/pullRequestCheckObservation";
import type { PullRequestCheck, PullRequestChecksState } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestWatch } from "@t3tools/contracts/threadPullRequest";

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

/**
 * Whether a new watch starts out waiting for checks, so its first read reports what it finds. A
 * null summary means the host has no rollup for the head, not that nothing ran or failed: the
 * caller was told nothing, so the first failure is news. A watch resumed after its own baseline
 * already knows what it told.
 */
export function startsAwaitingChecks(
  summary: PullRequestChecksState | null | undefined,
  endedWatch: Pick<ThreadPullRequestWatch, "awaitingBaseline"> | undefined,
): boolean {
  return (
    summary === "pending" ||
    (summary === null && (endedWatch === undefined || endedWatch.awaitingBaseline !== undefined))
  );
}

const failedCheck = (check: PullRequestCheck) =>
  check.status === "failure" || check.status === "cancelled";
// A held check waits for a maintainer: it has no result yet, but nothing of it is running either.
const heldCheck = (check: PullRequestCheck) => check.status === "action-required";
const unresolvedCheck = (check: PullRequestCheck) => check.status === "pending" || heldCheck(check);

const nameInKey = (key: string) => /^(?:check:\d+:\d+|status):(.+)$/s.exec(key)?.[1];
/** The name the host gave a check, before a namesake made the reader add its workflow. */
export const reportedName = (check: PullRequestCheck) =>
  (check.jonesWatchKey === undefined ? undefined : nameInKey(check.jonesWatchKey)) ?? check.name;

// Old watches and GraphQL fallbacks have names only. Resolve a name in either direction only
// when it points to a single key. A partial read cannot choose between same-named suites.
function watchIdentities(checks: ReadonlyArray<PullRequestCheck>, history: ReadonlyArray<string>) {
  const aliases = new Map<string, string | null>();
  const remember = (name: string, key: string) => {
    const previous = aliases.get(name);
    aliases.set(name, previous === undefined || previous === key ? key : null);
  };
  for (const check of checks) {
    if (check.jonesWatchKey !== undefined) remember(check.name, check.jonesWatchKey);
  }
  for (const key of history) {
    const name = nameInKey(key);
    if (name !== undefined) remember(name, key);
  }
  const previousKey = (name: string) => aliases.get(name) ?? name;
  return {
    previousKey,
    watchKey: (check: PullRequestCheck) => check.jonesWatchKey ?? previousKey(check.name),
  };
}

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
      /** Required checks with no result yet, so CI as a whole is not known to be finished. */
      readonly awaiting?: ReadonlyArray<string>;
    };

export function evaluateObservedChecks(input: {
  readonly headSha: string | null;
  readonly checks: ReadonlyArray<PullRequestCheck>;
  readonly observation: PullRequestCheckObservation;
  readonly failedChecks: ReadonlyArray<string>;
  readonly failedAttemptIds?: ReadonlyArray<string | null> | undefined;
  readonly passed: boolean;
  readonly passedChecks: ReadonlyArray<string>;
  readonly owedChecks: ReadonlyArray<string>;
  /** Whether an approval is still awaited, including one this read left out. */
  readonly awaitingApproval?: boolean;
  /** The watch's first read of the head it started on. */
  readonly baseline?: boolean;
  /** See `baselineIsNews`; read only for a baseline. */
  readonly baselineIsNews?: boolean;
}) {
  const state = classifyCheckObservation(input.headSha, input.checks, input.observation);
  const checks = state.sameHead ? input.checks : [];
  const awaitingApproval = input.awaitingApproval === true || checks.some(heldCheck);
  // A bound required gate can pass while an approval is awaited. Without one, every check counts.
  const ready = state.ready && (state.required || !awaitingApproval);
  const { previousKey, watchKey } = watchIdentities(
    checks,
    state.complete ? [] : [...input.failedChecks, ...input.passedChecks],
  );
  const previousFailures = new Map(
    input.failedChecks.map((key, index) => [
      previousKey(key),
      input.failedAttemptIds?.[index] ?? null,
    ]),
  );
  const previousPasses = new Set(input.passedChecks.map(previousKey));
  const failures = checks.filter(failedCheck);
  const newlyFailed = failures.filter((check) => {
    const previous = previousFailures.get(watchKey(check));
    return (
      previous === undefined ||
      (previous !== null && check.attemptId !== undefined && check.attemptId !== previous)
    );
  });
  // Only an observed result can contradict a prior one during a partial read.
  const visible = new Set(checks.map(watchKey));
  const unfinished = new Set(
    checks.filter((check) => unresolvedCheck(check) || failedCheck(check)).map(watchKey),
  );
  // Partial reads retain both the identity and attempt of every absent failure.
  const retained = state.complete
    ? []
    : [...previousFailures.keys()].filter((key) => !visible.has(key));
  const failedChecks = [...retained, ...failures.map(watchKey)];
  const attempts = [
    ...retained.map((key) => previousFailures.get(key) ?? null),
    ...failures.map((check) => check.attemptId ?? previousFailures.get(watchKey(check)) ?? null),
  ];
  const failedAttemptIds = attempts.some((id) => id !== null) ? attempts : undefined;
  // A failed advisory cannot consume the completion wake owed when it recovers.
  const passedChecks = [...visible].filter((key) => !unfinished.has(key));
  const grew = passedChecks.some((key) => !previousPasses.has(key));
  const pass: ObservedPass | undefined =
    ready && (!input.passed || grew)
      ? {
          kind: "checks-passed",
          count: state.required ? state.gate.length : passedChecks.length,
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
  const idle = settled && !input.checks.some((check) => check.status === "pending");
  // Nothing left to run or approve: only then can a failed gate be called finished.
  const quiet = idle && !awaitingApproval;
  const heldApart = idle && !state.required && awaitingApproval && failures.length === 0;
  const baseline = input.baseline === true;
  const changes: Array<ObservedChange> = [];
  if (newlyFailed.length > 0 && (!baseline || input.baselineIsNews === true)) {
    changes.push({ kind: "checks-failed", failed: newlyFailed });
  }
  // A gate that had already passed while optional checks still ran is not news at the start.
  if (pass !== undefined && (!baseline || (input.baselineIsNews === true && idle))) {
    changes.push(pass);
  }
  let owedChecks = settled ? [] : input.owedChecks;
  // A partial read can omit a failure that still stands, so the kept keys decide, not the rows.
  if (failedChecks.length > 0 && !ready) {
    // A failure seen while other checks still run, or a failed check that ran again, owes one
    // wake once every check has finished: the first failure wake came before the full result.
    // A partial read drops only the failures it saw change, and no later read shows that again.
    const rerun = [...previousFailures.keys()].some((key) => !failedChecks.includes(key));
    if (!quiet) {
      if (input.owedChecks.length > 0 || rerun || newlyFailed.length > 0) owedChecks = failedChecks;
    } else if (input.owedChecks.length > 0 || rerun) {
      const { requiredState, requiredChecks } = input.observation;
      const gateReported =
        !state.required || requiredState === "success" || requiredState === "failure";
      changes.push({
        kind: "checks-finished",
        passed: state.successful,
        failing: failures,
        ...(gateReported ? {} : { awaiting: requiredChecks }),
      });
    }
  }
  return {
    changes,
    newlyFailed,
    pass,
    failedChecks,
    failedAttemptIds,
    passed: ready ? true : settled || pending ? false : input.passed,
    // What passed beside a hold stays known, so a fallback read does not announce it as new.
    passedChecks:
      ready || heldApart
        ? passedChecks
        : settled || pending
          ? []
          : [...previousPasses].filter((key) => !unfinished.has(key)),
    owedChecks,
    // Jobs appear as they become ready, so a running workflow can briefly show none pending.
    running: state.complete && input.observation.workflowState === "pending",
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
          checks.every((check) => !unresolvedCheck(check) && !failedCheck(check))),
  };
}
