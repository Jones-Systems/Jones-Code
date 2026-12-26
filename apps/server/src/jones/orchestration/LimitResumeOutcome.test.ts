import { assert, describe, it } from "@effect/vitest";
import { CommandId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import {
  disarmDeclinedLimitResume,
  limitRecoveryRefused,
  limitResumeStartedWork,
  type DeclinedLimitResumeFacts,
} from "./LimitResumeOutcome.ts";
import { limitedChildResultText, type LimitedChildResultFacts } from "./LimitedChildResult.ts";

const runId = RunId.make("run:limited");
const requestId = CommandId.make("limit-arm:thread:run:1");
const resetAt = "2026-12-01T12:00:00.000Z";

const facts = (overrides: Partial<DeclinedLimitResumeFacts> = {}): DeclinedLimitResumeFacts => ({
  recovery: { runId, resetAt, autoResume: true, snooze: false, requestId },
  declinedCommandId: CommandId.make("limit-resume:thread:run:1"),
  sourceRunId: runId,
  sourceRequestId: requestId,
  blockedRunId: runId,
  blockedRunProviderInstanceId: "claudeAgent",
  failureClass: "usage_limit",
  failureResetAt: resetAt,
  threadErrorClass: "usage_limit",
  threadProviderInstanceId: "claudeAgent",
  ...overrides,
});

const permanentChanges: ReadonlyArray<{
  readonly name: string;
  readonly overrides: Partial<DeclinedLimitResumeFacts>;
}> = [
  {
    name: "the saved provider instance changed",
    overrides: { threadProviderInstanceId: "claudeAgent_jace" },
  },
  { name: "the limited run was superseded", overrides: { blockedRunId: undefined } },
  {
    name: "another run is now the limited one",
    overrides: { blockedRunId: RunId.make("run:newer") },
  },
  { name: "the failure is no longer a usage limit", overrides: { failureClass: "provider_error" } },
  {
    name: "the thread no longer reports a usage limit",
    overrides: { threadErrorClass: "provider_error" },
  },
  { name: "the reset time moved", overrides: { failureResetAt: "2026-12-01T18:00:00.000Z" } },
];

describe("disarmDeclinedLimitResume", () => {
  it("keeps the arming while the declined resume could still qualify", () => {
    assert.isUndefined(disarmDeclinedLimitResume(facts()));
  });

  it.each(permanentChanges)("disarms when $name", ({ overrides }) => {
    assert.deepEqual(disarmDeclinedLimitResume(facts(overrides)), {
      runId,
      resetAt,
      autoResume: false,
      snooze: false,
      requestId: CommandId.make("limit-resume:thread:run:1"),
    });
  });

  it("leaves a newer arming, a cancelled arming and an unarmed thread alone", () => {
    const permanent = { threadProviderInstanceId: "claudeAgent_jace" };
    assert.isUndefined(
      disarmDeclinedLimitResume(
        facts({
          ...permanent,
          recovery: { runId, resetAt, autoResume: true, requestId: CommandId.make("limit-arm:b") },
        }),
      ),
    );
    assert.isUndefined(
      disarmDeclinedLimitResume(
        facts({ ...permanent, recovery: { runId, resetAt, autoResume: false, requestId } }),
      ),
    );
    assert.isUndefined(disarmDeclinedLimitResume(facts({ ...permanent, recovery: null })));
  });

  it("does not disarm for the arming of a different run", () => {
    assert.isUndefined(
      disarmDeclinedLimitResume(
        facts({
          threadProviderInstanceId: "claudeAgent_jace",
          recovery: { runId: RunId.make("run:older"), resetAt, autoResume: true, requestId },
        }),
      ),
    );
  });
});

describe("limitResumeStartedWork", () => {
  it("counts only a dispatch that created a run", () => {
    assert.isTrue(limitResumeStartedWork({ storedEvents: [{ event: { type: "run.created" } }] }));
    assert.isFalse(
      limitResumeStartedWork({ storedEvents: [{ event: { type: "thread.metadata-updated" } }] }),
    );
    assert.isFalse(limitResumeStartedWork({ storedEvents: [] }));
  });

  it("treats a replayed command as declined", () => {
    assert.isFalse(
      limitResumeStartedWork({
        replayed: true,
        storedEvents: [{ event: { type: "run.created" } }],
      }),
    );
  });
});

describe("limitRecoveryRefused", () => {
  const dispatchError = (cause: unknown) =>
    Cause.fail({ _tag: "OrchestratorDispatchError", cause });

  it("recognizes a decider refusal, which carries a string cause", () => {
    assert.isTrue(limitRecoveryRefused(dispatchError("This thread can no longer be resumed.")));
  });

  it("does not treat a wrapped transient failure as a refusal", () => {
    assert.isFalse(limitRecoveryRefused(dispatchError({ _tag: "SqlError", message: "busy" })));
    assert.isFalse(limitRecoveryRefused(dispatchError(undefined)));
    assert.isFalse(limitRecoveryRefused(Cause.fail({ _tag: "OrchestratorProjectionError" })));
    assert.isFalse(limitRecoveryRefused(Cause.die(new Error("storage"))));
  });
});

describe("limited child result text", () => {
  const runId = RunId.make("run:child");
  const endedAtMs = Date.parse("2026-12-01T10:00:00.000Z");
  const resetAt = "2026-12-01T12:00:00.000Z";
  const claudeMessage = "Claude usage limit reached. Send the message again once the limit resets.";
  const note = `This task resumes automatically after ${resetAt} and will report again; do not re-send or re-delegate.`;
  const waitingNote = `This task does not resume by itself yet: a request in its thread is still waiting for an answer. Once that is answered, it can continue after ${resetAt}. Get the request answered; do not re-send or re-delegate.`;

  const facts = (overrides: Partial<LimitedChildResultFacts> = {}): LimitedChildResultFacts => ({
    text: claudeMessage,
    failure: { class: "usage_limit", message: claudeMessage, resetAt },
    runId,
    runEndedAtMs: endedAtMs,
    autoResumeEnabled: true,
    childArchived: false,
    childSettled: false,
    childProviderInstanceId: "claudeAgent",
    runProviderInstanceId: "claudeAgent",
    parentAbandoned: false,
    hasPendingRequest: false,
    recovery: null,
    ...overrides,
  });

  const withMessage = (message: string) =>
    facts({ text: message, failure: { class: "usage_limit", message, resetAt } });

  const unchanged: ReadonlyArray<{
    readonly name: string;
    readonly overrides: Partial<LimitedChildResultFacts>;
  }> = [
    { name: "auto-resume is off", overrides: { autoResumeEnabled: false } },
    { name: "the child is archived", overrides: { childArchived: true } },
    { name: "the child is settled", overrides: { childSettled: true } },
    {
      name: "the child moved to another provider instance",
      overrides: { childProviderInstanceId: "claudeAgent_jace" },
    },
    { name: "the parent is settled, archived or deleted", overrides: { parentAbandoned: true } },
    {
      name: "the reset is not after the run ended",
      overrides: { runEndedAtMs: Date.parse(resetAt) },
    },
    {
      name: "the owner cancelled auto-resume for this limit",
      overrides: { recovery: { runId, resetAt, autoResume: false } },
    },
    {
      name: "the failure is not a usage limit",
      overrides: { failure: { class: "provider_error", message: claudeMessage } },
    },
    {
      name: "the failure has no reset time",
      overrides: { failure: { class: "usage_limit", message: claudeMessage } },
    },
    { name: "the failure text is not in the result", overrides: { text: "Something else." } },
  ];

  describe("limitedChildResultText", () => {
    it("replaces the resend instruction with the scheduled resume and keeps the failure fact", () => {
      assert.equal(limitedChildResultText(facts()), `Claude usage limit reached.\n\n${note}`);
    });

    it("rewrites only the failure inside a result that also carries the child's last report", () => {
      const report = "Try again later is what I wrote.";
      const text = `${claudeMessage}\n\nLast assistant message before the run failed:\n\n${report}`;
      assert.equal(
        limitedChildResultText(facts({ text })),
        `Claude usage limit reached.\n\n${note}\n\nLast assistant message before the run failed:\n\n${report}`,
      );
    });

    it("strips a sentence that starts with another provider's retry instruction", () => {
      assert.equal(
        limitedChildResultText(withMessage("Grok usage limit reached. Try again later.")),
        `Grok usage limit reached.\n\n${note}`,
      );
    });

    it("keeps a failure that has no resend instruction and only adds the note", () => {
      const message =
        "Claude usage limit reached. This turn is paused until the limit resets in 2h.";
      assert.equal(limitedChildResultText(withMessage(message)), `${message}\n\n${note}`);
    });

    it("names the pending request instead of promising a resume that waits for it", () => {
      assert.equal(
        limitedChildResultText(facts({ hasPendingRequest: true })),
        `Claude usage limit reached.\n\n${waitingNote}`,
      );
    });

    it.each(unchanged)("says nothing about a pending request when $name", ({ overrides }) => {
      const input = facts({ ...overrides, hasPendingRequest: true });
      assert.equal(limitedChildResultText(input), input.text);
    });

    it.each(unchanged)("leaves the result alone when $name", ({ overrides }) => {
      const input = facts(overrides);
      assert.equal(limitedChildResultText(input), input.text);
    });

    it("still promises the resume when a different limit was recorded earlier", () => {
      const result = limitedChildResultText(
        facts({ recovery: { runId: RunId.make("run:older"), resetAt, autoResume: false } }),
      );
      assert.equal(result, `Claude usage limit reached.\n\n${note}`);
    });
  });
});
