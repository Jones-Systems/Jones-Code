import { assert, describe, it } from "@effect/vitest";
import { CommandId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";

import {
  disarmDeclinedLimitResume,
  limitRecoveryRefused,
  limitResumeStartedWork,
  type DeclinedLimitResumeFacts,
} from "./LimitResumeOutcome.ts";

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
