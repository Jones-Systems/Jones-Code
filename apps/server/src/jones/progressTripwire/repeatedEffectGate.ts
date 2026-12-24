import type {
  EvaluateTripwiresInput,
  ProgressTripwire,
  TripwireEffectDecision,
  TripwireKind,
  TripwireRefusalMode,
  TripwireRepeatedEffect,
  TripwireThreadObservations,
} from "@t3tools/contracts/jones/progressTripwire";

import {
  DEFAULT_TRIPWIRE_CONFIG,
  evaluateTripwires,
  pullRequestSubjectKey,
  scopeSubjectKey,
  type TripwireConfig,
} from "./evaluateTripwires.ts";

export interface RepeatedEffectRequest {
  readonly input: EvaluateTripwiresInput;
  readonly effect: TripwireRepeatedEffect;
  readonly refusal: TripwireRefusalMode;
  /** The caller's explicit override. It is always honored, and only for this one effect. */
  readonly override: boolean;
  readonly config?: TripwireConfig;
}

const PROSPECTIVE_ID = "prospective";

const freshId = (taken: ReadonlySet<string>) => {
  let id = PROSPECTIVE_ID;
  while (taken.has(id)) id = `${id}'`;
  return id;
};

const subjectOf = (
  effect: TripwireRepeatedEffect,
): { readonly kind: TripwireKind; readonly subjectKey: string } =>
  effect.kind === "delegate_task"
    ? { kind: "redelegation", subjectKey: scopeSubjectKey(effect.scopeKey) }
    : { kind: "ci_review_streak", subjectKey: pullRequestSubjectKey(effect.pullRequestId) };

/**
 * The input as it would be once the effect happens, and whether the effect repeats one already
 * observed: the same scope delegated again, or the same head run again. Null when no observed
 * section covers the effect.
 */
const withEffect = (
  input: EvaluateTripwiresInput,
  effect: TripwireRepeatedEffect,
): { readonly input: EvaluateTripwiresInput; readonly repeat: boolean } | null => {
  const ownThreads = input.threads.filter(({ threadId }) => threadId === effect.threadId);
  if (effect.kind === "delegate_task") {
    const target = input.threads.findIndex(
      (thread) => thread.threadId === effect.threadId && thread.delegations !== undefined,
    );
    if (target < 0) return null;
    const admissions = ownThreads.flatMap((thread) => thread.delegations?.admissions ?? []);
    const taskId = freshId(new Set(admissions.map(({ taskId }) => taskId)));
    const threads = input.threads.map((thread, index): TripwireThreadObservations =>
      index === target && thread.delegations !== undefined
        ? {
            ...thread,
            delegations: {
              ...thread.delegations,
              admissions: [
                ...thread.delegations.admissions,
                { taskId, scopeKey: effect.scopeKey, admittedAt: input.now },
              ],
            },
          }
        : thread,
    );
    return {
      input: { ...input, threads },
      repeat: admissions.some(({ scopeKey }) => scopeKey === effect.scopeKey),
    };
  }
  const target = input.threads.findIndex(
    (thread) =>
      thread.threadId === effect.threadId &&
      (thread.pullRequests ?? []).some(
        ({ pullRequestId }) => pullRequestId === effect.pullRequestId,
      ),
  );
  if (target < 0) return null;
  const headRuns = ownThreads
    .flatMap((thread) => thread.pullRequests ?? [])
    .filter(({ pullRequestId }) => pullRequestId === effect.pullRequestId)
    .flatMap(({ runs }) => runs)
    .filter(({ headSha }) => headSha === effect.headSha);
  const attempt = headRuns.reduce((highest, run) => Math.max(highest, run.attempt), 0) + 1;
  let added = false;
  const threads = input.threads.map((thread, index): TripwireThreadObservations => {
    if (index !== target || thread.pullRequests === undefined) return thread;
    return {
      ...thread,
      pullRequests: thread.pullRequests.map((pullRequest) => {
        if (added || pullRequest.pullRequestId !== effect.pullRequestId) return pullRequest;
        added = true;
        return {
          ...pullRequest,
          runs: [
            ...pullRequest.runs,
            {
              headSha: effect.headSha,
              attempt,
              requiredState: "pending" as const,
              observedAt: input.now,
            },
          ],
        };
      }),
    };
  });
  return { input: { ...input, threads }, repeat: headRuns.length > 0 };
};

const find = (
  tripwires: ReadonlyArray<ProgressTripwire>,
  effect: TripwireRepeatedEffect,
): ProgressTripwire | null => {
  const { kind, subjectKey } = subjectOf(effect);
  return (
    tripwires.find(
      (tripwire) =>
        tripwire.threadId === effect.threadId &&
        tripwire.kind === kind &&
        tripwire.subjectKey === subjectKey,
    ) ?? null
  );
};

/**
 * Decides one proposed repeat. Only the exact repeated effect can be refused, only when refusal
 * is on and the effect would leave its tripwire open on an observed basis, and an explicit
 * override always admits it. Nothing is cancelled, resumed, merged or sent: the caller acts.
 */
export const decideRepeatedEffect = (request: RepeatedEffectRequest): TripwireEffectDecision => {
  const config = request.config ?? DEFAULT_TRIPWIRE_CONFIG;
  const current = find(evaluateTripwires(request.input, config), request.effect);
  // The effect cannot manufacture an observation its subject lacks.
  if (current === null || current.basis === "unknown") {
    return { outcome: "admitted", tripwire: current };
  }
  const prospective = withEffect(request.input, request.effect);
  const tripwire =
    prospective === null
      ? null
      : find(evaluateTripwires(prospective.input, config), request.effect);
  if (
    tripwire === null ||
    request.refusal === "off" ||
    prospective?.repeat !== true ||
    tripwire.level !== "open" ||
    tripwire.basis !== "observed"
  ) {
    return { outcome: "admitted", tripwire: tripwire ?? current };
  }
  return request.override
    ? { outcome: "admitted_by_override", tripwire }
    : { outcome: "refused", tripwire, overridePath: "explicit_override" };
};
