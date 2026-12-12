import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";

/**
 * Why a thread is not advancing by itself, as its own server sees it: one primary wait derived
 * from every open obligation. Embed the state with `ForwardCompatibleOptional`, so a client that
 * cannot read a later revision drops the key instead of failing the payload.
 */
export const THREAD_WAIT_CAPABILITY = { schemaVersion: "t3.thread-wait/v1" } as const;
export const ThreadWaitCapability = Schema.Struct({
  schemaVersion: Schema.Literal(THREAD_WAIT_CAPABILITY.schemaVersion),
});

export const THREAD_WAIT_MAX_OBLIGATIONS = 20;
export const THREAD_WAIT_SUMMARY_MAX_LENGTH = 120;
export const THREAD_WAIT_LABEL_MAX_LENGTH = 120;

export const WaitPrimary = Schema.Literals([
  "waiting_on_children",
  "waiting_on_ci",
  "paused_rate_limit",
  "needs_owner_input",
  "blocked_recovery_needed",
]);
export type WaitPrimary = typeof WaitPrimary.Type;

/** Who can end the wait: nobody has to act, the owner, or whoever runs the named recovery. */
export const WaitActionability = Schema.Literals(["none", "owner", "recovery"]);
export type WaitActionability = typeof WaitActionability.Type;

/** Closed for this revision: a new kind needs a new schema version or a tolerant embedding. */
export const ObligationKind = Schema.Literals([
  // Work this thread started and now waits on.
  "delegated_task",
  "native_subagent",
  "workflow_agent",
  "peer_reply",
  // Outcomes that arrive without anyone answering.
  "pr_checks",
  "pr_merge",
  "awaited_command",
  "awaited_monitor",
  // A usage-limit pause. Calm only while a resume time is armed.
  "usage_limit_resume",
  // Things only the owner can clear.
  "owner_question",
  "owner_approval",
  "guard_hold",
  "secret_request",
  "plan_review",
  "merge_stop",
  "guest_message",
  // Plumbing that keeps a thread busy or bound without being a wait by itself.
  "active_run",
  "queued_run",
  "wake_delivery",
  "owed_result",
  "launch_intent",
  "goal",
  "handoff_offer",
  "terminal_process",
  "writer_fence",
  "scheduled_binding",
]);
export type ObligationKind = typeof ObligationKind.Type;

/** Why an obligation cannot clear by itself. A retired code is never reused for another cause. */
export const RecoveryCode = Schema.Literals([
  // Stale child: no sign of life within its liveness window.
  "RC-01",
  // Orphaned child: its run or its link to this thread is gone.
  "RC-02",
  // Lost wake: the awaited event happened and no wake reached this thread.
  "RC-03",
  // Failed delivery: a wake, result or message could not be delivered.
  "RC-04",
  // Stuck settle: settlement was requested and cannot finish.
  "RC-05",
  // Orphaned run: a run is recorded as live with nothing behind it.
  "RC-06",
  // Unarmed rate-limit pause: paused for a usage limit with no resume time armed.
  "RC-07",
  // Expired watch: a check or merge watch ended before a terminal result.
  "RC-08",
  // Lost process: an awaited command or monitor is gone without a result.
  "RC-09",
  // Unreachable peer: the environment link the wait depends on is down or removed.
  "RC-10",
  // Stuck launch: a recorded launch never produced its thread or run.
  "RC-11",
  // Stale fence: a fence or binding is held by an owner that no longer exists.
  "RC-12",
]);
export type RecoveryCode = typeof RecoveryCode.Type;

/** Unique within one thread and kind. Sources name their own obligations. */
export const ObligationId = TrimmedNonEmptyString.check(Schema.isMaxLength(256)).pipe(
  Schema.brand("ObligationId"),
);
export type ObligationId = typeof ObligationId.Type;

export const obligationKey = (obligation: {
  readonly kind: ObligationKind;
  readonly id: string;
}): string => `${obligation.kind}\u0000${obligation.id}`;

const waitLabel = Schema.String.check(Schema.isMaxLength(THREAD_WAIT_LABEL_MAX_LENGTH));

const obligationFields = {
  id: ObligationId,
  kind: ObligationKind,
  label: waitLabel,
  /** When it opened. Null when its source could not say. */
  since: Schema.NullOr(IsoDateTime),
  /** When this server next acts on it unprompted. Null when nothing is armed. */
  wakeAt: Schema.NullOr(IsoDateTime),
  /** The child, peer or handoff target it points at. */
  threadId: Schema.optionalKey(ThreadId),
  /** The environment that owns that thread or the awaited work. */
  environmentId: Schema.optionalKey(EnvironmentId),
} as const;

/**
 * One open thing a thread is bound to. `wait` is the wait it argues for by itself; plumbing that
 * needs no recovery argues for none. A recovery code is present exactly when recovery is needed.
 */
export const Obligation = Schema.Union([
  Schema.Struct({
    ...obligationFields,
    actionability: Schema.Literal("none"),
    wait: Schema.NullOr(
      WaitPrimary.pick(["waiting_on_children", "waiting_on_ci", "paused_rate_limit"]),
    ),
    recoveryCode: Schema.Null,
  }),
  Schema.Struct({
    ...obligationFields,
    actionability: Schema.Literal("owner"),
    wait: Schema.Literal("needs_owner_input"),
    recoveryCode: Schema.Null,
  }),
  Schema.Struct({
    ...obligationFields,
    actionability: Schema.Literal("recovery"),
    wait: Schema.Literal("blocked_recovery_needed"),
    recoveryCode: RecoveryCode,
  }),
]);
export type Obligation = typeof Obligation.Type;

const actionFields = {
  obligationId: ObligationId,
  obligationKind: ObligationKind,
  label: waitLabel,
} as const;

/** The one step that ends the primary wait. It always names the first listed obligation. */
export const WaitAction = Schema.Union([
  Schema.Struct({ ...actionFields, actionability: Schema.Literal("owner") }),
  Schema.Struct({
    ...actionFields,
    actionability: Schema.Literal("recovery"),
    recoveryCode: RecoveryCode,
  }),
]);
export type WaitAction = typeof WaitAction.Type;

/** Every open obligation, by the wait it argues for. Unlike the list, counts are never capped. */
export const ThreadWaitCounts = Schema.Struct({
  total: NonNegativeInt,
  needsOwnerInput: NonNegativeInt,
  blockedRecoveryNeeded: NonNegativeInt,
  pausedRateLimit: NonNegativeInt,
  waitingOnCi: NonNegativeInt,
  waitingOnChildren: NonNegativeInt,
  /** Obligations that argue for no wait, such as an active run or a held fence. */
  plumbing: NonNegativeInt,
}).check(
  Schema.makeFilter((counts) =>
    counts.total ===
    counts.needsOwnerInput +
      counts.blockedRecoveryNeeded +
      counts.pausedRateLimit +
      counts.waitingOnCi +
      counts.waitingOnChildren +
      counts.plumbing
      ? true
      : "The total must be the sum of the per-wait counts.",
  ),
);
export type ThreadWaitCounts = typeof ThreadWaitCounts.Type;

/**
 * Which kinds this projection could see. An unobserved kind may have open obligations that are
 * missing here, so a null `primary` with incomplete coverage means unknown, not idle.
 */
export const ThreadWaitCoverage = Schema.Struct({
  complete: Schema.Boolean,
  unobservedKinds: Schema.Array(ObligationKind).check(
    Schema.isMaxLength(ObligationKind.literals.length),
  ),
}).check(
  Schema.makeFilter((coverage) =>
    coverage.complete === (coverage.unobservedKinds.length === 0)
      ? true
      : "Coverage is complete exactly when no kind is unobserved.",
  ),
);
export type ThreadWaitCoverage = typeof ThreadWaitCoverage.Type;

const actionabilityByPrimary = {
  waiting_on_children: "none",
  waiting_on_ci: "none",
  paused_rate_limit: "none",
  needs_owner_input: "owner",
  blocked_recovery_needed: "recovery",
} as const satisfies Record<WaitPrimary, WaitActionability>;

export const ThreadWaitState = Schema.Struct({
  schemaVersion: ThreadWaitCapability.fields.schemaVersion,
  /** Null when nothing observed holds the thread, or it is running with no actionable hold. */
  primary: Schema.NullOr(WaitPrimary),
  actionability: WaitActionability,
  /** When the oldest obligation behind `primary` opened. */
  since: Schema.NullOr(IsoDateTime),
  summary: Schema.String.check(Schema.isMaxLength(THREAD_WAIT_SUMMARY_MAX_LENGTH)),
  counts: ThreadWaitCounts,
  /** Most actionable first, capped at `THREAD_WAIT_MAX_OBLIGATIONS`. */
  obligations: Schema.Array(Obligation).check(Schema.isMaxLength(THREAD_WAIT_MAX_OBLIGATIONS)),
  /** True exactly when open obligations exist beyond the listed ones. */
  truncated: Schema.Boolean,
  /** The earliest armed wake across every open obligation, listed or not. */
  nextWake: Schema.NullOr(
    Schema.Struct({
      at: IsoDateTime,
      obligationId: ObligationId,
      obligationKind: ObligationKind,
    }),
  ),
  action: Schema.NullOr(WaitAction),
  coverage: ThreadWaitCoverage,
}).check(
  Schema.makeFilter((state) => {
    const actionability = state.primary === null ? "none" : actionabilityByPrimary[state.primary];
    if (state.actionability !== actionability) {
      return "Actionability must follow from the primary wait.";
    }
    if ((state.action?.actionability ?? "none") !== actionability) {
      return "An action is present exactly when someone can act, and for that same party.";
    }
    if (state.primary === null && state.since !== null) {
      return "A thread with no primary wait has no wait start.";
    }
    if (state.obligations.length !== Math.min(state.counts.total, THREAD_WAIT_MAX_OBLIGATIONS)) {
      return "The list holds every open obligation up to the cap.";
    }
    const first = state.obligations[0];
    if (state.primary !== null && first?.wait !== state.primary) {
      return "The first listed obligation must argue for the primary wait.";
    }
    if (
      state.action !== null &&
      (first === undefined ||
        first.id !== state.action.obligationId ||
        first.kind !== state.action.obligationKind ||
        first.recoveryCode !==
          (state.action.actionability === "recovery" ? state.action.recoveryCode : null))
    ) {
      return "An action must name the first listed obligation.";
    }
    return state.truncated === state.counts.total > state.obligations.length
      ? true
      : "Truncation must match the open obligations beyond the list.";
  }),
);
export type ThreadWaitState = typeof ThreadWaitState.Type;
