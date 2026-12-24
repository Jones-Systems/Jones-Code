import type {
  ObligationKind,
  RecoveryCode,
  WaitActionability,
  WaitPrimary,
} from "@t3tools/contracts/jones/threadWait";

/**
 * The taxonomy behind a thread's wait state. Each map is keyed by a closed contract union, so a
 * kind, code or wait added to the contract does not compile until it is described here.
 */
export type ObligationClass = "children" | "ci" | "rate_limit" | "owner_input" | "plumbing";

/** The wait each class argues for while nothing about it needs recovery. */
export const OBLIGATION_CLASS_WAITS = {
  children: "waiting_on_children",
  ci: "waiting_on_ci",
  rate_limit: "paused_rate_limit",
  owner_input: "needs_owner_input",
  plumbing: null,
} as const satisfies Record<ObligationClass, WaitPrimary | null>;

interface ObligationKindDescriptorBase {
  /** Names one obligation of this kind when its source gives no label. */
  readonly label: string;
  /** Orders kinds that argue for the same wait. Lower lists first; no two kinds share a value. */
  readonly precedence: number;
}
export type ObligationKindDescriptor =
  | (ObligationKindDescriptorBase & {
      readonly class: "owner_input";
      /** What the owner does to clear it. */
      readonly ownerAction: string;
    })
  | (ObligationKindDescriptorBase & { readonly class: Exclude<ObligationClass, "owner_input"> });

export const OBLIGATION_KIND_DESCRIPTORS: Record<ObligationKind, ObligationKindDescriptor> = {
  delegated_task: { label: "Delegated task", class: "children", precedence: 300 },
  native_subagent: { label: "Native subagent", class: "children", precedence: 310 },
  workflow_agent: { label: "Workflow agent", class: "children", precedence: 320 },
  peer_reply: { label: "Peer reply", class: "children", precedence: 330 },
  pr_checks: { label: "Pull request checks", class: "ci", precedence: 200 },
  pr_merge: { label: "Pull request merge", class: "ci", precedence: 210 },
  awaited_command: { label: "Awaited command", class: "ci", precedence: 220 },
  awaited_monitor: { label: "Awaited monitor", class: "ci", precedence: 230 },
  usage_limit_resume: { label: "Usage-limit resume", class: "rate_limit", precedence: 100 },
  owner_question: {
    label: "Owner question",
    class: "owner_input",
    precedence: 30,
    ownerAction: "Answer the question",
  },
  owner_approval: {
    label: "Owner approval",
    class: "owner_input",
    precedence: 20,
    ownerAction: "Approve or deny the request",
  },
  guard_hold: {
    label: "Guard hold",
    class: "owner_input",
    precedence: 10,
    ownerAction: "Review the held destructive action",
  },
  secret_request: {
    label: "Secret request",
    class: "owner_input",
    precedence: 40,
    ownerAction: "Provide the requested secret",
  },
  plan_review: {
    label: "Plan review",
    class: "owner_input",
    precedence: 50,
    ownerAction: "Review the proposed plan",
  },
  merge_stop: {
    label: "Merge stop",
    class: "owner_input",
    precedence: 60,
    ownerAction: "Decide whether the merge may proceed",
  },
  guest_message: {
    label: "Guest message",
    class: "owner_input",
    precedence: 70,
    ownerAction: "Review the guest message",
  },
  active_run: { label: "Active run", class: "plumbing", precedence: 400 },
  queued_run: { label: "Queued run", class: "plumbing", precedence: 410 },
  wake_delivery: { label: "Wake delivery", class: "plumbing", precedence: 420 },
  owed_result: { label: "Owed result", class: "plumbing", precedence: 430 },
  launch_intent: { label: "Launch intent", class: "plumbing", precedence: 440 },
  goal: { label: "Goal", class: "plumbing", precedence: 450 },
  handoff_offer: { label: "Handoff offer", class: "plumbing", precedence: 460 },
  terminal_process: { label: "Terminal process", class: "plumbing", precedence: 470 },
  writer_fence: { label: "Writer fence", class: "plumbing", precedence: 480 },
  scheduled_binding: { label: "Scheduled binding", class: "plumbing", precedence: 490 },
};

/** What failed: evidence of life, a delivery, a lifecycle step, or a timer that should be armed. */
export type RecoveryClass = "liveness" | "delivery" | "lifecycle" | "timer";

export interface RecoveryCodeDescriptor {
  readonly label: string;
  readonly class: RecoveryClass;
  /** Orders recovery needs. Lower leads; no two codes share a value. */
  readonly precedence: number;
  /** What whoever recovers it does. */
  readonly remedy: string;
}

// Stalls that are certain and stop the whole thread lead. A dependency that is gone follows,
// and a child that is only suspected dead trails, because it may still report.
export const RECOVERY_CODE_DESCRIPTORS: Record<RecoveryCode, RecoveryCodeDescriptor> = {
  "RC-01": {
    label: "Stale child",
    class: "liveness",
    precedence: 120,
    remedy: "Check the child for progress, then resume or cancel it",
  },
  "RC-02": {
    label: "Orphaned child",
    class: "liveness",
    precedence: 70,
    remedy: "Cancel the child or relaunch its work, because it can no longer report back",
  },
  "RC-03": {
    label: "Lost wake",
    class: "delivery",
    precedence: 60,
    remedy: "Deliver the wake again or resume the thread by hand",
  },
  "RC-04": {
    label: "Failed delivery",
    class: "delivery",
    precedence: 50,
    remedy: "Retry the delivery or hand the result over directly",
  },
  "RC-05": {
    label: "Stuck settle",
    class: "lifecycle",
    precedence: 30,
    remedy: "Clear what blocks settlement, then settle again",
  },
  "RC-06": {
    label: "Orphaned run",
    class: "liveness",
    precedence: 10,
    remedy: "Stop the recorded run so the thread can start a new one",
  },
  "RC-07": {
    label: "Unarmed rate-limit pause",
    class: "timer",
    precedence: 20,
    remedy: "Arm a resume time or resume the thread by hand",
  },
  "RC-08": {
    label: "Expired watch",
    class: "timer",
    precedence: 90,
    remedy: "Watch the pull request again or read its result directly",
  },
  "RC-09": {
    label: "Lost process",
    class: "liveness",
    precedence: 80,
    remedy: "Rerun the command or record that it will not finish",
  },
  "RC-10": {
    label: "Unreachable peer",
    class: "delivery",
    precedence: 100,
    remedy: "Restore the environment link or release the wait",
  },
  "RC-11": {
    label: "Stuck launch",
    class: "lifecycle",
    precedence: 40,
    remedy: "Retry the launch or cancel its recorded intent",
  },
  "RC-12": {
    label: "Stale fence",
    class: "lifecycle",
    precedence: 110,
    remedy: "Release the fence or binding its owner left behind",
  },
};

export interface WaitPrimaryDescriptor {
  readonly label: string;
  /** Lower wins when several waits are open at once. */
  readonly precedence: number;
  readonly actionability: WaitActionability;
}

// A wait someone can end outranks every calm one. Owner input leads recovery: an answer is the
// cheaper unblock and is often itself the recovery decision.
export const WAIT_PRIMARY_DESCRIPTORS: Record<WaitPrimary, WaitPrimaryDescriptor> = {
  needs_owner_input: { label: "Needs owner input", precedence: 10, actionability: "owner" },
  blocked_recovery_needed: { label: "Recovery needed", precedence: 20, actionability: "recovery" },
  paused_rate_limit: { label: "Paused for a usage limit", precedence: 30, actionability: "none" },
  waiting_on_ci: { label: "Waiting on CI", precedence: 40, actionability: "none" },
  waiting_on_children: { label: "Waiting on children", precedence: 50, actionability: "none" },
};
