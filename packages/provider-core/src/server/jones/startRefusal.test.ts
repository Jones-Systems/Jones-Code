import { assert, describe, it } from "@effect/vitest";
import { ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";

import { makeProviderFailure } from "../failure.ts";
import * as ProviderAdapter from "../ProviderAdapter.ts";
import { ProviderControlOutcomeUnknown } from "./providerControlOutcome.ts";
import {
  CLAUDE_QUERY_BINDING_UNCONFIRMED_DETAIL,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
  classifyStartRefusal,
  CodexPreDispatchError,
  CodexAccountVerificationError,
  isTransientPrePromptStartRefusal,
} from "./startRefusal.ts";

const claude = ProviderDriverKind.make("claudeAgent");

const startError = (cause: unknown, refusedBeforePrompt?: boolean) =>
  new ProviderAdapter.ProviderAdapterTurnStartError({
    driver: claude,
    threadId: ThreadId.make("thread:start-refusal"),
    providerThreadId: ProviderThreadId.make("provider-thread:start-refusal"),
    runId: RunId.make("run:start-refusal"),
    cause,
    ...(refusedBeforePrompt === undefined ? {} : { refusedBeforePrompt }),
  });

// Stand-ins for apps/server errors; classification reads only their tag and fields.
const busySession = { _tag: "NativeSessionIdentityRejected", reason: "unobserved_live_query" };
const sessionMismatch = { _tag: "NativeSessionIdentityRejected", reason: "init_mismatch" };

const outcomeUnknown = new ProviderControlOutcomeUnknown({
  driver: "claudeAgent",
  providerSessionId: "provider-session:start-refusal",
  nativeThreadId: "native",
  operation: "retire",
});

it("formats only closed Codex pre-dispatch fields and ignores raw private diagnostics", () => {
  const driver = ProviderDriverKind.make("codex");
  const failure = (cause: unknown) =>
    makeProviderFailure({
      cause: new ProviderAdapter.ProviderAdapterTurnStartError({
        driver,
        threadId: ThreadId.make("t"),
        providerThreadId: ProviderThreadId.make("p"),
        runId: RunId.make("r"),
        refusedBeforePrompt: true,
        cause: {
          _tag: "PromptNotApplied",
          cause: new ProviderAdapter.ProviderAdapterProtocolError({
            driver,
            detail: "private-config",
            payload: { email: "secret@example.invalid" },
            cause,
          }),
        },
      }),
      class: "provider_error",
    });
  for (const error of [
    new CodexPreDispatchError({ stage: "prior turn completion", reason: "deadline" }),
    new CodexAccountVerificationError({ stage: "usage", reason: "timeout" }),
  ]) {
    const value = failure(error);
    assert.include(value.message, error.stage);
    assert.include(value.message, "prompt was not sent");
    assert.notInclude(JSON.stringify(value), "private-config");
    assert.notInclude(JSON.stringify(value), "secret@example.invalid");
  }
  const forged = failure({
    _tag: "CodexPreDispatchError",
    stage: "secret-path",
    reason: "deadline",
    message: "secret-email",
  });
  assert.notInclude(JSON.stringify(forged), "secret");
});

describe("classifyStartRefusal", () => {
  it("proves a busy continued session refused before the prompt only with the adapter mark", () => {
    const marked = classifyStartRefusal(startError(startError(busySession, true)));
    assert.equal(marked?.kind, "busy_session");
    assert.isTrue(marked?.prePrompt);
    assert.isTrue(isTransientPrePromptStartRefusal(startError(startError(busySession, true))));
    assert.include(marked?.message ?? "", "background task");
    assert.include(marked?.message ?? "", "Nothing was sent to Claude.");

    const unmarked = classifyStartRefusal(startError(busySession));
    assert.equal(unmarked?.kind, "busy_session");
    assert.isFalse(unmarked?.prePrompt);
    assert.notInclude(unmarked?.message ?? "", "Nothing was sent");
    assert.isFalse(isTransientPrePromptStartRefusal(startError(busySession)));
  });

  it("does not retry a session identity mismatch", () => {
    const refusal = classifyStartRefusal(startError(sessionMismatch, true));
    assert.equal(refusal?.kind, "session_mismatch");
    assert.isFalse(refusal?.transient);
    assert.isFalse(refusal?.retryable);
  });

  it("names a query that ended before the turn and a rejected live setting", () => {
    const ended = classifyStartRefusal(
      startError(
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: claude,
          detail: CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
        }),
        true,
      ),
    );
    assert.equal(ended?.kind, "query_ended");
    assert.isTrue(ended?.transient);
    assert.isTrue(ended?.needsNewProcess);

    const setting = classifyStartRefusal(
      startError({ _tag: "ClaudeAgentSdkQueryRunnerError", method: "setPermissionMode" }, true),
    );
    assert.equal(setting?.kind, "live_setting_rejected");
    assert.include(setting?.message ?? "", "permission mode");
    assert.isUndefined(
      classifyStartRefusal(
        startError({ _tag: "ClaudeAgentSdkQueryRunnerError", method: "offer" }, true),
      ),
    );
  });

  it("reads causes nested in an Effect cause", () => {
    assert.equal(
      classifyStartRefusal(
        startError(Cause.fail({ _tag: "TaskContinuationError", reason: "witness_conflict" }), true),
      )?.kind,
      "continuation_unconfirmed",
    );
  });
});

describe("makeProviderFailure start refusals", () => {
  it("tells the truth when no new Claude process can start", () => {
    for (const cause of [
      startError(
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: claude,
          detail: CLAUDE_QUERY_BINDING_UNCONFIRMED_DETAIL,
        }),
        true,
      ),
      startError(
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: claude,
          detail: CLAUDE_QUERY_BINDING_UNCONFIRMED_DETAIL,
          cause: outcomeUnknown,
        }),
        true,
      ),
      Cause.die(outcomeUnknown),
    ]) {
      const failure = makeProviderFailure({ cause, class: "provider_error" });
      assert.equal(
        failure.message,
        "Claude could not confirm that its previous process stopped, so this provider session starts no new process until it does. Retrying fails the same way; restart the provider session.",
      );
      assert.notInclude(failure.message, "Retry the turn");
      assert.isFalse(failure.retryable);
      assert.isFalse(isTransientPrePromptStartRefusal(cause));
    }
  });

  it("sends an Auto thread to its login only when the account itself was refused", () => {
    const refusal = (reason: string, nativeOutcome = "retired") => {
      const cause = startError(
        {
          _tag: "ClaudeAgentSdkQueryRunnerError",
          method: "verifyAutoAccount",
          cause: reason,
          nativeOutcome,
        },
        true,
      );
      const { message, retryable } = makeProviderFailure({ cause, class: "provider_error" });
      return { message, retryable, transient: isTransientPrePromptStartRefusal(cause) };
    };
    for (const [reason, says] of [
      ["timeout", /too busy to confirm .* nobody needs to sign in\./],
      ["busy", /still finishing earlier work .* nobody needs to sign in\./],
      ["unanswered", /did not say which subscription .* if it keeps failing/],
      ["record_unreadable", /account could not be read\. .* start a new thread on a specific/],
      [CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL, /process ended .* nobody needs to sign in\./],
    ] as const) {
      const { message, retryable, transient } = refusal(reason);
      assert.match(message, says);
      assert.include(message, "The prompt was not sent.");
      assert.isTrue(retryable);
      // Only the short receiver check is worth a second start without asking.
      assert.equal(transient, reason === "timeout");
    }
    assert.match(refusal("usage_access").message, /needs Usage access/);
    // A new thread takes the account under the key it can prove now.
    const lost = refusal("record_changed");
    assert.match(lost.message, /not sent\. Start a new thread; nobody needs to sign in\.$/);
    assert.isFalse(lost.retryable);
    const refused = refusal("private-account@example.invalid");
    assert.match(refused.message, /Check the selected login and try again\.$/);
    assert.isNull(refused.retryable);
    assert.isFalse(refusal("timeout", "unknown").transient);
  });

  it("replaces the generic start text with the refusal cause", () => {
    const failure = makeProviderFailure({
      cause: startError(startError(busySession, true)),
      class: "provider_error",
    });
    assert.notInclude(failure.message, "The provider could not start this turn");
    assert.include(failure.message, "still busy");
    assert.isTrue(failure.retryable);
  });

  it("keeps an allow-listed message and an unrecognised cause unchanged", () => {
    assert.equal(
      makeProviderFailure({ cause: startError(new Error("opaque"), true) }).message,
      "The provider could not start this turn. Retry the turn; if it keeps failing, check the provider setup and server logs.",
    );
    assert.equal(
      makeProviderFailure({
        cause: startError(busySession, true),
        message: "Caller message.",
      }).message,
      "Caller message.",
    );
  });
});
