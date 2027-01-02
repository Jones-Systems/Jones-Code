import type { ErrorDeskVerdict } from "@t3tools/contracts/jones/errorDesk";
import {
  ContextHandoffBudgetError,
  makeProviderFailure,
} from "@t3tools/provider-core/server/failure";
import {
  CLAUDE_QUERY_BINDING_UNCONFIRMED_DETAIL,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
  CodexAccountVerificationError,
  CodexPreDispatchError,
} from "@t3tools/provider-core/server/jones/startRefusal";

import { runtimeUseReasons } from "../provider/startFailureDiagnostics.ts";

/** `expected` and `limit` are ordinary outcomes and never become incidents. */
type Verdict = ErrorDeskVerdict | "expected" | "limit";

export interface StartFailureFacts {
  /** The turn item ID of the failure, which names the check that stopped the start. */
  readonly itemId: string | null;
  readonly failureClass: string | null;
  readonly failureCode: string | null;
  /** Compared with the app's own fixed sentences and never stored. */
  readonly message: string | null;
  readonly asksForVerification: boolean;
  /** Present when the run's workspace could not be prepared. */
  readonly preparation: { readonly stage: string; readonly causeCode: string } | null;
}

export interface Classification {
  readonly verdict: Verdict;
  readonly stage: string;
  readonly code: string;
  /** An unknown that counts as a fault once this many separate runs hit it within a day. */
  readonly faultAfterRuns?: number;
}

type Known = Omit<Classification, "stage">;

/** Every code and check the desk recognises. Anything else is `unknown` under a fixed code. */
const verdicts = <Name extends string>(verdict: Verdict, names: ReadonlyArray<Name>) =>
  names.map((name): readonly [string, Verdict] => [name, verdict]);

const PREPARATION_CAUSES: ReadonlyMap<string, Verdict> = new Map([
  ...verdicts("expected", ["cancelled", "run_not_preparing", "thread_deleted_or_archived"]),
  ...verdicts("needs_owner", [
    "EACCES",
    "EDQUOT",
    "ENOSPC",
    "EPERM",
    "EROFS",
    // SQLite: no permission, read-only, disk full, cannot open.
    "sqlite_3",
    "sqlite_8",
    "sqlite_13",
    "sqlite_14",
  ]),
  ...verdicts("fault", [
    "checkout_conflict",
    "checkout_identity",
    "checkout_replay",
    "checkout_stale",
    "checkout_storage",
    "checkout_unavailable",
    "checkout_unknown",
    "prepared_checkout_changed",
    "saved_launch_mismatch",
    "EBUSY",
    "EEXIST",
    "EINVAL",
    "EIO",
    "EISDIR",
    "ELOOP",
    "EMFILE",
    "ENAMETOOLONG",
    "ENFILE",
    "ENOENT",
    "ENOTDIR",
    "ENOTEMPTY",
    "EPIPE",
    "EXDEV",
    // SQLite: error, busy, locked, I/O, corrupt, constraint, misuse.
    "sqlite_1",
    "sqlite_5",
    "sqlite_6",
    "sqlite_10",
    "sqlite_11",
    "sqlite_19",
    "sqlite_21",
  ]),
  ...verdicts("unknown", ["unclassified", "unrecognized_text"]),
]);

const PREPARATION_STAGES: ReadonlySet<string> = new Set([
  "resolve-project",
  "read-receipt",
  "generate-metadata",
  "provision-worktree",
  "run-setup-script",
  "create-thread",
  "update-thread",
  "verify-thread",
  "dispatch-message",
  "release-run",
  "fail-run",
]);

/** SQLite's extended codes keep the primary code in the low byte. */
const primarySqliteCode = (code: string) =>
  code.replace(/^sqlite_(\d{1,9})$/u, (_match, value: string) => `sqlite_${Number(value) & 0xff}`);

/** Keeps only a listed stage and cause, so nothing else can reach the database. */
export const safePreparation = (input: { readonly stage: string; readonly causeCode: string }) => {
  const causeCode = primarySqliteCode(input.causeCode);
  return {
    stage: PREPARATION_STAGES.has(input.stage) ? input.stage : "unknown",
    causeCode: PREPARATION_CAUSES.has(causeCode) ? causeCode : "unlisted",
  };
};

const FAILURE_CODES: ReadonlyMap<string, Verdict> = new Map([
  ...verdicts("expected", [
    "background_work_running",
    "checkout_recovery_needed",
    "context_handoff_unsupported",
  ]),
  ...verdicts("limit", ["usageLimitExceeded"]),
  ...verdicts("fault", [
    ...runtimeUseReasons,
    "runtime_use_unclassified",
    "provider_runtime_binding_binding_establishment_failed",
    "provider_runtime_binding_boundary_commit_empty",
    "provider_runtime_binding_earlier_native_start_unconfirmed",
    "provider_runtime_binding_native_effect_unconfirmed_new_thread",
    "provider_runtime_binding_native_effect_unconfirmed_resume",
    "provider_runtime_binding_native_load_publication_pending",
    "provider_runtime_binding_native_open_binding_unconfirmed",
    "provider_runtime_binding_native_start_unconfirmed",
    "provider_runtime_binding_observation_commit_empty",
    "provider_runtime_binding_physical_binding_absent",
    "provider_runtime_binding_previous_generation_mismatch",
    "provider_runtime_binding_producer_origin_stale",
    "provider_runtime_binding_publication_authority_lost",
    "provider_runtime_binding_publication_runtime_attachment_changed",
    "provider_runtime_binding_reservation_lost",
    "provider_runtime_binding_reservation_or_ownership_lost",
    "provider_runtime_binding_resume_native_thread_mismatch",
    "provider_runtime_binding_rollback_native_thread_mismatch",
    "provider_runtime_binding_runtime_producer_not_current",
    "provider_runtime_binding_runtime_unconfirmed_or_replaced",
    "provider_runtime_binding_unclassified",
    "reader_admission_checkpoint-held",
    "reader_admission_generation-retired",
    "reader_admission_queue-full",
    "reader_admission_queue-timeout",
    "reader_admission_reader-unavailable",
    "terminal_finalization_failed",
  ]),
  ...verdicts("unknown", [
    "checkout_recovery_failed",
    "process_exited",
    "process_exited_nonzero",
    "process_killed_by_signal",
    "queued_start_failed",
    "t3_workspace_missing",
  ]),
]);

/** Checks that stop a start on purpose, or that answer a message the thread could not run. */
const EXPECTED_SIGNALS: ReadonlySet<string> = new Set([
  "checkout-recovery-needed",
  "empty-compaction",
  "expanded-input-too-long",
  "goal-continuity-held",
  "provider-control-held",
  "provider-restart-detach-held",
  "provider-restart-interrupt-held",
  "provider-selection-changed-before-open",
  "provider-sign-out",
  "removed-worktree-compaction",
  "runtime-mode-above-ceiling",
  "start-admission-refused",
]);

const FAILURE_SIGNALS: ReadonlyMap<string, Verdict> = new Map([
  ...verdicts("fault", [
    "codex-auto-replacement-unavailable",
    "conversation-workspace-failure",
    "provider-restart-admission-failure",
    "provider-start-execution-failure",
    "provider-turn-recovery-failure",
    "provider-turn-start-failure",
    "provider-writer-retirement-failure",
    "recovery-start-failed",
    "worktree-recreate-failure",
  ]),
  ...verdicts("unknown", [
    "goal-continuity-unavailable",
    "provider-run-state-unavailable",
    "provider-session-open-failure",
    "provider-thread-load-failure",
    "recovery-start-denied",
    "resume-unsupported",
    "task-continuation-native-identity",
    "worktree-setup-failure",
  ]),
]);

/**
 * Some refusals are saved with a fixed sentence and no code. Building each sentence from its own
 * error keeps this table in step with the wording, and a sentence that is not here is unknown.
 */
const SENTENCES: ReadonlyMap<string, Known> = (() => {
  const known = new Map<string, Known>();
  const add = (cause: unknown, verdict: Verdict, code: string) => {
    known.set(makeProviderFailure({ cause }).message, { verdict, code });
  };
  for (const stage of CodexPreDispatchError.fields.stage.literals)
    for (const reason of CodexPreDispatchError.fields.reason.literals)
      add(
        new CodexPreDispatchError({ stage, reason }),
        "fault",
        `codex_${reason}_${stage.replaceAll(" ", "_")}`,
      );
  for (const stage of CodexAccountVerificationError.fields.stage.literals)
    for (const reason of CodexAccountVerificationError.fields.reason.literals) {
      const cause = new CodexAccountVerificationError({ stage, reason });
      const verdict = reason === "mismatch" ? "needs_owner" : "unknown";
      add(cause, verdict, `codex_account_${reason}`);
      add({ _tag: "ProviderAdapterEnsureThreadError", cause }, verdict, `codex_account_${reason}`);
    }
  const claudeQuery = (method: string, cause?: unknown) => ({
    _tag: "ClaudeAgentSdkQueryRunnerError",
    method,
    cause,
  });
  add(claudeQuery("verifyAutoAllowance"), "unknown", "claude_allowance_unreadable");
  for (const reason of ["usage_access", "exhausted", "limits_unavailable", "paid_on"])
    add(claudeQuery("verifyAutoAllowance", reason), "limit", `claude_allowance_${reason}`);
  add(claudeQuery("verifyAutoAccount"), "unknown", "claude_account_unverified");
  for (const reason of ["timeout", "unanswered", "busy", "record_unreadable"])
    add(claudeQuery("verifyAutoAccount", reason), "unknown", `claude_account_${reason}`);
  add(claudeQuery("verifyAutoAccount", "record_changed"), "needs_owner", "claude_account_changed");

  const claudeProtocol = (detail: string) => ({
    _tag: "ProviderAdapterProtocolError",
    driver: "claudeAgent",
    detail,
  });
  const nativeSession = (reason: string) => ({ _tag: "NativeSessionIdentityRejected", reason });
  const refusals: ReadonlyArray<readonly [unknown, Verdict, string]> = [
    [nativeSession("unobserved_live_query"), "expected", "claude_session_busy"],
    [nativeSession("output_before_init"), "fault", "claude_output_before_init"],
    [nativeSession("mismatch"), "fault", "claude_session_mismatch"],
    [claudeProtocol(CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL), "fault", "claude_query_ended"],
    [claudeProtocol(CLAUDE_QUERY_BINDING_UNCONFIRMED_DETAIL), "fault", "claude_stop_unconfirmed"],
    [claudeQuery("setModel"), "unknown", "claude_model_change_refused"],
    [claudeQuery("applyFlagSettings"), "unknown", "claude_settings_change_refused"],
    [claudeQuery("setPermissionMode"), "unknown", "claude_permission_change_refused"],
  ];
  for (const [cause, verdict, code] of refusals) {
    add(cause, verdict, code);
    add({ _tag: "ProviderAdapterTurnStartError", refusedBeforePrompt: true, cause }, verdict, code);
  }

  add(new ContextHandoffBudgetError(), "expected", "handoff_too_large");
  add({ _tag: "ContextHandoffDeliveryUncertainError" }, "fault", "handoff_delivery_uncertain");
  add({ _tag: "AcpRequestError", code: -32000 }, "needs_owner", "provider_sign_in_needed");
  known.set(makeProviderFailure({ message: "413 Request Entity Too Large" }).message, {
    verdict: "needs_owner",
    code: "request_too_large",
  });
  // The plain fallback says nothing about the cause.
  known.delete(makeProviderFailure({}).message);
  return known;
})();

const CODEX_POLICY_REFUSAL = "Codex's managed requirements do not allow ";
const PROVIDER_FILE_ACCESS_DENIED = "It was denied access to a file or folder (EPERM).";

function sentence(message: string): Known | undefined {
  if (message.startsWith(CODEX_POLICY_REFUSAL))
    return { verdict: "needs_owner", code: "codex_policy_refusal" };
  if (message.includes(PROVIDER_FILE_ACCESS_DENIED))
    return { verdict: "needs_owner", code: "provider_file_access_denied" };
  return SENTENCES.get(message);
}

const SIGNAL_ITEM = /^turn-item:run:[^:]+:signal:([a-z-]{1,64})$/u;

const UNLISTED_CLASSES: ReadonlySet<string> = new Set(["provider_error", "validation_error"]);

/** A single dropped connection is ordinary; the same start failing for three runs is not. */
const TRANSPORT_FAULT_RUNS = 3;

const slug = (value: string) => value.toLowerCase().replaceAll("-", "_");

/** Names why a start failed from closed values only. Nothing listed means `unknown`. */
export function classifyStartFailure(facts: StartFailureFacts): Classification {
  if (facts.preparation !== null) {
    const { stage, causeCode } = safePreparation(facts.preparation);
    return {
      verdict: PREPARATION_CAUSES.get(causeCode) ?? "unknown",
      stage: `prepare_${slug(stage)}`,
      code: slug(causeCode),
    };
  }
  const signal = SIGNAL_ITEM.exec(facts.itemId ?? "")?.[1] ?? "";
  const expected = EXPECTED_SIGNALS.has(signal);
  const stage = expected || FAILURE_SIGNALS.has(signal) ? slug(signal) : "turn_start";
  if (expected) return { verdict: "expected", stage, code: slug(signal) };
  if (facts.failureClass === "usage_limit") return { verdict: "limit", stage, code: "usage_limit" };
  if (facts.asksForVerification)
    return { verdict: "needs_owner", stage, code: "account_verification_needed" };

  const code = facts.failureCode ?? "";
  const coded = FAILURE_CODES.get(code);
  if (coded !== undefined && coded !== "unknown")
    return { verdict: coded, stage, code: slug(code) };
  const named = sentence(facts.message ?? "");
  if (named !== undefined) return { ...named, stage };
  if (coded !== undefined) return { verdict: coded, stage, code: slug(code) };
  if (facts.failureClass === "permission_error")
    return { verdict: "needs_owner", stage, code: "permission_error" };
  if (facts.failureClass === "transport_error")
    return {
      verdict: "unknown",
      stage,
      code: "transport_error",
      faultAfterRuns: TRANSPORT_FAULT_RUNS,
    };
  // A provider's own code is not listed, so only the fact that it had one is kept.
  if (code !== "") return { verdict: "unknown", stage, code: "unlisted_code" };
  const checked = FAILURE_SIGNALS.get(signal);
  return {
    verdict: checked ?? "unknown",
    stage,
    code:
      checked !== undefined
        ? slug(signal)
        : UNLISTED_CLASSES.has(facts.failureClass ?? "")
          ? `unlisted_${facts.failureClass}`
          : "unlisted",
  };
}

const DRIVERS: ReadonlySet<string> = new Set([
  "acpRegistry",
  "antigravity",
  "claudeAgent",
  "codex",
  "cursor",
  "fx",
  "githubCopilot",
  "grok",
  "kiro",
  "muse",
  "opencode",
  "pi",
]);

export const safeDriver = (driver: string | null): string =>
  driver !== null && DRIVERS.has(driver) ? driver : "other";
