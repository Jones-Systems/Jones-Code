import { expect, it } from "vite-plus/test";
import { RunId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  CodexAccountVerificationError,
  CodexPreDispatchError,
} from "@t3tools/provider-core/server/jones/startRefusal";

import { classifyStartFailure, safeDriver, type StartFailureFacts } from "./classifier.ts";

const nothing: StartFailureFacts = {
  itemId: null,
  failureClass: null,
  failureCode: null,
  message: null,
  asksForVerification: false,
  preparation: null,
};

/** The facts a start leaves behind: the check that stopped it and the failure saved with it. */
const saved = (
  signal: string | null,
  failure: Parameters<typeof makeProviderFailure>[0],
): StartFailureFacts => {
  const made = makeProviderFailure(failure);
  return {
    ...nothing,
    itemId:
      signal === null
        ? "turn-item:provider:codex:native-item:terminal-failure%3Aturn"
        : IdAllocator.derive.runSignalTurnItem({ runId: RunId.make("run:thread:a b:1"), signal }),
    failureClass: made.class,
    failureCode: made.code,
    message: made.message,
  };
};
const prepared = (stage: string, causeCode: string): StartFailureFacts => ({
  ...nothing,
  failureClass: "validation_error",
  failureCode: "workspace_preparation_failed",
  preparation: { stage, causeCode },
});

it.each([
  [
    "a host hold",
    saved("start-admission-refused", { message: "Provider start admission is held." }),
  ],
  ["a control hold", saved("provider-control-held", { class: "provider_error", message: "Held." })],
  ["a stopped preparation", prepared("provision-worktree", "cancelled")],
  ["a deleted thread", prepared("release-run", "thread_deleted_or_archived")],
  ["a missing checkout the thread asks about", saved(null, { code: "checkout_recovery_needed" })],
  ["background work", saved(null, { code: "background_work_running" })],
])("treats %s as expected", (_label, facts) => {
  expect(classifyStartFailure(facts).verdict).toBe("expected");
});

it.each([
  ["a usage limit", { class: "usage_limit", message: "Limit reached." }],
  ["a limit code", { code: "usageLimitExceeded" }],
  [
    "a spent subscription",
    {
      class: "provider_error",
      cause: {
        _tag: "ClaudeAgentSdkQueryRunnerError",
        method: "verifyAutoAllowance",
        cause: "exhausted",
      },
    },
  ],
] as const)("treats %s as a limit", (_label, failure) => {
  const facts = saved("provider-session-open-failure", failure);
  expect(classifyStartFailure(facts).verdict).toBe("limit");
});

it.each([
  ["a full disk", prepared("provision-worktree", "ENOSPC"), "enospc"],
  ["a full database", prepared("fail-run", "sqlite_13"), "sqlite_13"],
  [
    "a changed account",
    saved("provider-thread-load-failure", {
      cause: new CodexAccountVerificationError({ stage: "login", reason: "mismatch" }),
    }),
    "codex_account_mismatch",
  ],
  [
    "a sign-in",
    saved("provider-session-open-failure", {
      cause: { _tag: "AcpRequestError", code: -32000 },
      class: "provider_error",
      code: null,
    }),
    "provider_sign_in_needed",
  ],
  ["a verification link", { ...nothing, asksForVerification: true }, "account_verification_needed"],
] as const)("leaves %s to a person", (_label, facts, code) => {
  expect(classifyStartFailure(facts)).toMatchObject({ verdict: "needs_owner", code });
});

it("names listed software faults by stage and code", () => {
  expect(classifyStartFailure(prepared("provision-worktree", "checkout_stale"))).toEqual({
    verdict: "fault",
    stage: "prepare_provision_worktree",
    code: "checkout_stale",
  });
  // SQLITE_BUSY_SNAPSHOT is a kind of SQLITE_BUSY.
  expect(classifyStartFailure(prepared("create-thread", "sqlite_517"))).toMatchObject({
    verdict: "fault",
    code: "sqlite_5",
  });
  expect(
    classifyStartFailure(
      saved("provider-session-open-failure", {
        cause: new CodexPreDispatchError({ stage: "outgoing queue", reason: "deadline" }),
        class: "provider_error",
      }),
    ),
  ).toEqual({
    verdict: "fault",
    stage: "provider_session_open_failure",
    code: "codex_deadline_outgoing_queue",
  });
  expect(
    classifyStartFailure(
      saved("conversation-workspace-failure", { class: "provider_error", message: "Anything." }),
    ),
  ).toMatchObject({ verdict: "fault", code: "conversation_workspace_failure" });
  expect(
    classifyStartFailure(saved(null, { code: "runtime_use_workspace_replaced" })),
  ).toMatchObject({ verdict: "fault", code: "runtime_use_workspace_replaced" });
});

it("recognises a Claude refusal from the sentence a real failure saves", () => {
  const cause = {
    _tag: "ProviderAdapterTurnStartError",
    refusedBeforePrompt: true,
    cause: { _tag: "NativeSessionIdentityRejected", reason: "output_before_init" },
  };
  expect(classifyStartFailure(saved(null, { cause, class: "provider_error" }))).toMatchObject({
    verdict: "fault",
    code: "claude_output_before_init",
  });
});

it("keeps nothing of a code, stage, signal or driver it does not list", () => {
  const secret = "acct-jane-doe";
  const results = [
    classifyStartFailure(saved(null, { code: secret, message: secret })),
    classifyStartFailure(saved(secret, { class: "provider_error", message: secret })),
    classifyStartFailure(prepared(secret, secret)),
    classifyStartFailure({ ...nothing, failureClass: secret }),
    classifyStartFailure(nothing),
  ];
  for (const result of results) expect(result.verdict).toBe("unknown");
  expect(JSON.stringify(results)).not.toContain("jane");
  expect(results.map((result) => result.code)).toEqual([
    "unlisted_code",
    "unlisted_provider_error",
    "unlisted",
    "unlisted",
    "unlisted",
  ]);
  expect(safeDriver(secret)).toBe("other");
  expect(safeDriver("codex")).toBe("codex");
});
