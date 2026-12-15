import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ForwardCompatibleOptional } from "../baseSchemas.ts";
import {
  Obligation,
  ObligationId,
  ObligationKind,
  RecoveryCode,
  THREAD_WAIT_CAPABILITY,
  THREAD_WAIT_LABEL_MAX_LENGTH,
  THREAD_WAIT_MAX_OBLIGATIONS,
  THREAD_WAIT_SUMMARY_MAX_LENGTH,
  ThreadWaitCapability,
  ThreadWaitCounts,
  ThreadWaitCoverage,
  ThreadWaitState,
  WaitAction,
  WaitActionability,
  WaitPrimary,
  obligationKey,
} from "./threadWait.ts";

const decodeCapability = Schema.decodeUnknownSync(ThreadWaitCapability);
const decodeState = Schema.decodeUnknownSync(ThreadWaitState);
const encodeState = Schema.encodeSync(ThreadWaitState);
const decodeObligation = Schema.decodeUnknownSync(Obligation);
const decodeAction = Schema.decodeUnknownSync(WaitAction);
const decodeId = Schema.decodeUnknownSync(ObligationId);
const decodeCounts = Schema.decodeUnknownSync(ThreadWaitCounts);
const decodeCoverage = Schema.decodeUnknownSync(ThreadWaitCoverage);
const decodeEmbedded = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, wait: ForwardCompatibleOptional(ThreadWaitState) }),
);

const child = {
  id: "task-1",
  kind: "delegated_task",
  label: "Review the parser",
  since: "2026-12-11T10:00:00.000Z",
  wakeAt: null,
  threadId: "thread-child",
  environmentId: "environment-a",
  actionability: "none",
  wait: "waiting_on_children",
  recoveryCode: null,
};
const question = {
  id: "request-1",
  kind: "owner_question",
  label: "Which base branch?",
  since: "2026-12-11T11:00:00.000Z",
  wakeAt: null,
  actionability: "owner",
  wait: "needs_owner_input",
  recoveryCode: null,
};
const pause = {
  id: "limit-1",
  kind: "usage_limit_resume",
  label: "Usage-limit resume",
  since: null,
  wakeAt: null,
  actionability: "recovery",
  wait: "blocked_recovery_needed",
  recoveryCode: "RC-07",
};
const ownerAction = {
  obligationId: question.id,
  obligationKind: question.kind,
  label: "Answer the question",
  actionability: "owner",
};
const recoveryAction = {
  obligationId: pause.id,
  obligationKind: pause.kind,
  label: "Arm a resume time or resume the thread by hand",
  actionability: "recovery",
  recoveryCode: "RC-07",
};

const noCounts = {
  total: 0,
  needsOwnerInput: 0,
  blockedRecoveryNeeded: 0,
  pausedRateLimit: 0,
  waitingOnCi: 0,
  waitingOnChildren: 0,
  plumbing: 0,
};
const idle = {
  schemaVersion: "t3.thread-wait/v1",
  primary: null,
  actionability: "none",
  since: null,
  summary: "Not waiting",
  counts: noCounts,
  obligations: [],
  truncated: false,
  nextWake: null,
  action: null,
  coverage: { complete: true, unobservedKinds: [] },
};
const waitingOnChildren = {
  ...idle,
  primary: "waiting_on_children",
  since: child.since,
  summary: "Waiting on children: Review the parser",
  counts: { ...noCounts, total: 1, waitingOnChildren: 1 },
  obligations: [child],
};
const needsOwner = {
  ...idle,
  primary: "needs_owner_input",
  actionability: "owner",
  since: question.since,
  summary: "Needs owner input: Which base branch?",
  counts: { ...noCounts, total: 2, needsOwnerInput: 1, waitingOnChildren: 1 },
  obligations: [question, child],
  action: ownerAction,
};
const needsRecovery = {
  ...idle,
  primary: "blocked_recovery_needed",
  actionability: "recovery",
  summary: "Recovery needed (RC-07): Unarmed rate-limit pause",
  counts: { ...noCounts, total: 1, blockedRecoveryNeeded: 1 },
  obligations: [pause],
  action: recoveryAction,
};
const paused = {
  ...idle,
  primary: "paused_rate_limit",
  since: "2026-12-11T12:00:00.000Z",
  summary: "Paused for a usage limit until 2026-12-11T17:00:00.000Z",
  counts: { ...noCounts, total: 1, pausedRateLimit: 1 },
  obligations: [
    {
      ...pause,
      since: "2026-12-11T12:00:00.000Z",
      wakeAt: "2026-12-11T17:00:00.000Z",
      actionability: "none",
      wait: "paused_rate_limit",
      recoveryCode: null,
    },
  ],
  nextWake: {
    at: "2026-12-11T17:00:00.000Z",
    obligationId: pause.id,
    obligationKind: pause.kind,
  },
  coverage: { complete: false, unobservedKinds: ["pr_checks", "terminal_process"] },
};
const fullList = Array.from({ length: THREAD_WAIT_MAX_OBLIGATIONS }, (_, index) => ({
  ...child,
  id: `task-${index}`,
}));
const truncated = {
  ...waitingOnChildren,
  counts: { ...noCounts, total: 25, waitingOnChildren: 25 },
  obligations: fullList,
  truncated: true,
};

describe("thread wait wire contract", () => {
  it("names one capability revision over closed unions", () => {
    expect(THREAD_WAIT_CAPABILITY).toEqual({ schemaVersion: "t3.thread-wait/v1" });
    expect(decodeCapability(THREAD_WAIT_CAPABILITY)).toEqual(THREAD_WAIT_CAPABILITY);
    expect(() => decodeCapability({ schemaVersion: "t3.thread-wait/v2" })).toThrow();
    expect(WaitPrimary.literals).toEqual([
      "waiting_on_children",
      "waiting_on_ci",
      "paused_rate_limit",
      "needs_owner_input",
      "blocked_recovery_needed",
    ]);
    expect(WaitActionability.literals).toEqual(["none", "owner", "recovery"]);
    expect(ObligationKind.literals).toEqual([
      "delegated_task",
      "native_subagent",
      "workflow_agent",
      "peer_reply",
      "pr_checks",
      "pr_merge",
      "awaited_command",
      "awaited_monitor",
      "usage_limit_resume",
      "owner_question",
      "owner_approval",
      "guard_hold",
      "secret_request",
      "plan_review",
      "merge_stop",
      "guest_message",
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
    expect(RecoveryCode.literals).toEqual([
      "RC-01",
      "RC-02",
      "RC-03",
      "RC-04",
      "RC-05",
      "RC-06",
      "RC-07",
      "RC-08",
      "RC-09",
      "RC-10",
      "RC-11",
      "RC-12",
    ]);
  });

  it.each([
    ["an idle thread", idle],
    ["a calm wait", waitingOnChildren],
    ["a wait on the owner", needsOwner],
    ["a wait on recovery", needsRecovery],
    ["an armed pause with partial coverage", paused],
    ["a truncated list", truncated],
  ])("round-trips %s", (_name, state) => {
    const decoded = decodeState(state);
    expect(decoded).toEqual(state);
    expect(encodeState(decoded)).toEqual(state);
    expect(decodeState(JSON.parse(JSON.stringify(encodeState(decoded))))).toEqual(decoded);
  });

  it("lets a tolerant embedding drop a state from a later revision", () => {
    expect(decodeEmbedded({ id: "thread-1", wait: needsOwner })).toEqual({
      id: "thread-1",
      wait: needsOwner,
    });
    expect(decodeEmbedded({ id: "thread-1" })).toEqual({ id: "thread-1" });
    expect(
      decodeEmbedded({ id: "thread-1", wait: { ...idle, schemaVersion: "t3.thread-wait/v2" } }),
    ).toEqual({ id: "thread-1" });
    expect(
      decodeEmbedded({
        id: "thread-1",
        wait: { ...waitingOnChildren, obligations: [{ ...child, kind: "later_kind" }] },
      }),
    ).toEqual({ id: "thread-1" });
  });

  it("rejects another revision and values outside the closed unions", () => {
    expect(() => decodeState({ ...idle, schemaVersion: "t3.thread-wait/v2" })).toThrow();
    expect(() => decodeState({ ...idle, primary: "waiting_on_owner" })).toThrow();
    expect(() => decodeState({ ...idle, actionability: "agent" })).toThrow();
    expect(() => decodeObligation({ ...child, kind: "later_kind" })).toThrow();
    expect(() => decodeObligation({ ...pause, recoveryCode: "RC-13" })).toThrow();
    const { coverage: _coverage, ...withoutCoverage } = idle;
    expect(() => decodeState(withoutCoverage)).toThrow();
  });

  it("carries a recovery code exactly when recovery is needed", () => {
    expect(decodeObligation(child)).toEqual(child);
    expect(decodeObligation(question)).toEqual(question);
    expect(decodeObligation(pause)).toEqual(pause);
    expect(decodeObligation({ ...child, wait: null })).toEqual({ ...child, wait: null });
    expect(() => decodeObligation({ ...child, recoveryCode: "RC-01" })).toThrow();
    expect(() => decodeObligation({ ...question, recoveryCode: "RC-01" })).toThrow();
    expect(() => decodeObligation({ ...pause, recoveryCode: null })).toThrow();
    expect(() => decodeObligation({ ...child, wait: "needs_owner_input" })).toThrow();
    expect(() => decodeObligation({ ...question, wait: "waiting_on_children" })).toThrow();
    expect(() => decodeObligation({ ...pause, wait: "paused_rate_limit" })).toThrow();
    expect(decodeAction(ownerAction)).toEqual(ownerAction);
    expect(decodeAction(recoveryAction)).toEqual(recoveryAction);
    const { recoveryCode: _recoveryCode, ...withoutCode } = recoveryAction;
    expect(() => decodeAction(withoutCode)).toThrow();
    expect(() => decodeAction({ ...ownerAction, actionability: "none" })).toThrow();
  });

  it("bounds ids, labels, the summary and the list", () => {
    expect(decodeId("a".repeat(256))).toBe("a".repeat(256));
    expect(() => decodeId("a".repeat(257))).toThrow();
    expect(() => decodeId(" ")).toThrow();
    const label = "l".repeat(THREAD_WAIT_LABEL_MAX_LENGTH);
    expect(decodeObligation({ ...child, label }).label).toBe(label);
    expect(() => decodeObligation({ ...child, label: `${label}l` })).toThrow();
    expect(() => decodeAction({ ...ownerAction, label: `${label}l` })).toThrow();
    const summary = "s".repeat(THREAD_WAIT_SUMMARY_MAX_LENGTH);
    expect(decodeState({ ...idle, summary }).summary).toBe(summary);
    expect(() => decodeState({ ...idle, summary: `${summary}s` })).toThrow();
    expect(() =>
      decodeState({
        ...truncated,
        obligations: [...fullList, { ...child, id: "task-20" }],
      }),
    ).toThrow();
  });

  it("requires counts that add up", () => {
    const counts = { ...noCounts, total: 3, needsOwnerInput: 1, waitingOnCi: 1, plumbing: 1 };
    expect(decodeCounts(counts)).toEqual(counts);
    expect(() => decodeCounts({ ...counts, total: 4 })).toThrow(
      "The total must be the sum of the per-wait counts.",
    );
    expect(() => decodeCounts({ ...counts, plumbing: -1, total: 1 })).toThrow();
    expect(() => decodeCounts({ ...counts, plumbing: 1.5, total: 3.5 })).toThrow();
    const { plumbing: _plumbing, ...withoutPlumbing } = counts;
    expect(() => decodeCounts(withoutPlumbing)).toThrow();
  });

  it("reports complete coverage exactly when no kind is unobserved", () => {
    expect(decodeCoverage({ complete: true, unobservedKinds: [] }).complete).toBe(true);
    expect(decodeCoverage({ complete: false, unobservedKinds: ["goal"] }).complete).toBe(false);
    expect(() => decodeCoverage({ complete: true, unobservedKinds: ["goal"] })).toThrow(
      "Coverage is complete exactly when no kind is unobserved.",
    );
    expect(() => decodeCoverage({ complete: false, unobservedKinds: [] })).toThrow(
      "Coverage is complete exactly when no kind is unobserved.",
    );
    expect(() => decodeCoverage({ complete: false, unobservedKinds: ["later_kind"] })).toThrow();
  });

  it.each([
    [
      "an actionability its primary wait does not imply",
      { ...waitingOnChildren, actionability: "owner" },
      "Actionability must follow from the primary wait.",
    ],
    [
      "a calm idle thread that claims an owner",
      { ...idle, actionability: "owner" },
      "Actionability must follow from the primary wait.",
    ],
    [
      "an owner wait without an action",
      { ...needsOwner, action: null },
      "An action is present exactly when someone can act, and for that same party.",
    ],
    [
      "a calm wait with an action",
      { ...waitingOnChildren, action: ownerAction },
      "An action is present exactly when someone can act, and for that same party.",
    ],
    [
      "an owner wait with a recovery action",
      { ...needsOwner, action: recoveryAction },
      "An action is present exactly when someone can act, and for that same party.",
    ],
    [
      "a wait start without a wait",
      { ...idle, since: child.since },
      "A thread with no primary wait has no wait start.",
    ],
    [
      "a list shorter than the open obligations it could hold",
      { ...waitingOnChildren, obligations: [] },
      "The list holds every open obligation up to the cap.",
    ],
    [
      "a list longer than the counted obligations",
      { ...idle, obligations: [{ ...child, wait: null }] },
      "The list holds every open obligation up to the cap.",
    ],
    [
      "a first obligation that argues for another wait",
      { ...needsOwner, obligations: [child, question] },
      "The first listed obligation must argue for the primary wait.",
    ],
    [
      "an action for an obligation that is not listed first",
      { ...needsOwner, action: { ...ownerAction, obligationId: "request-2" } },
      "An action must name the first listed obligation.",
    ],
    [
      "an action for another kind",
      { ...needsOwner, action: { ...ownerAction, obligationKind: "owner_approval" } },
      "An action must name the first listed obligation.",
    ],
    [
      "an action with another recovery code",
      { ...needsRecovery, action: { ...recoveryAction, recoveryCode: "RC-03" } },
      "An action must name the first listed obligation.",
    ],
    [
      "truncation without unlisted obligations",
      { ...waitingOnChildren, truncated: true },
      "Truncation must match the open obligations beyond the list.",
    ],
    [
      "unlisted obligations without truncation",
      { ...truncated, truncated: false },
      "Truncation must match the open obligations beyond the list.",
    ],
  ])("rejects %s", (_name, state, message) => {
    expect(() => decodeState(state)).toThrow(message);
  });

  it("keys an obligation by kind and id", () => {
    expect(obligationKey({ kind: "pr_checks", id: "42" })).toBe(
      obligationKey({ kind: "pr_checks", id: "42" }),
    );
    expect(obligationKey({ kind: "pr_checks", id: "42" })).not.toBe(
      obligationKey({ kind: "pr_merge", id: "42" }),
    );
    expect(obligationKey({ kind: "goal", id: "a" })).not.toBe(
      obligationKey({ kind: "goal", id: "b" }),
    );
  });
});
