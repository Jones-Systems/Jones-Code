import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import {
  classifyClaudeTurnAuthOutcome,
  makeClaudeAuthReadiness,
  type ClaudeAuthProbeObservation,
} from "./claudeAuthReadiness.ts";

const SIGN_IN = "Claude could not authenticate. Run `claude auth login`.";

describe("classifyClaudeTurnAuthOutcome", () => {
  const failedTurn = {
    status: "failed",
    authenticationFailureMessage: SIGN_IN,
    failureClass: "provider_error",
    apiErrorStatus: undefined,
    modelResponded: true,
  } as const;

  it("reports a turn that failed on the CLI's authentication failure", () => {
    assert.deepEqual(classifyClaudeTurnAuthOutcome(failedTurn), {
      _tag: "failed",
      message: SIGN_IN,
    });
    assert.deepEqual(classifyClaudeTurnAuthOutcome({ ...failedTurn, apiErrorStatus: 401 }), {
      _tag: "failed",
      message: SIGN_IN,
    });
    assert.deepEqual(classifyClaudeTurnAuthOutcome({ ...failedTurn, apiErrorStatus: null }), {
      _tag: "failed",
      message: SIGN_IN,
    });
  });

  it("leaves readiness alone for failures that login cannot fix", () => {
    // 403: the account lacks access, so signing in again changes nothing.
    assert.isUndefined(classifyClaudeTurnAuthOutcome({ ...failedTurn, apiErrorStatus: 403 }));
    // 429 and 529: capacity, not credentials.
    assert.isUndefined(
      classifyClaudeTurnAuthOutcome({
        ...failedTurn,
        authenticationFailureMessage: undefined,
        failureClass: "usage_limit",
        apiErrorStatus: 429,
      }),
    );
    assert.isUndefined(
      classifyClaudeTurnAuthOutcome({
        ...failedTurn,
        authenticationFailureMessage: undefined,
        apiErrorStatus: 529,
      }),
    );
    assert.isUndefined(classifyClaudeTurnAuthOutcome({ ...failedTurn, apiErrorStatus: 500 }));
    // An ordinary turn error, and a rate limit that happened beside a stale auth label.
    assert.isUndefined(
      classifyClaudeTurnAuthOutcome({ ...failedTurn, authenticationFailureMessage: undefined }),
    );
    assert.isUndefined(
      classifyClaudeTurnAuthOutcome({ ...failedTurn, failureClass: "usage_limit" }),
    );
  });

  it("does not read a stop or a cancel as a verdict on the credentials", () => {
    for (const status of ["interrupted", "cancelled"] as const) {
      assert.isUndefined(classifyClaudeTurnAuthOutcome({ ...failedTurn, status }));
    }
  });

  it("takes a completed turn with a real model answer as proof the credentials work", () => {
    const completed = {
      status: "completed",
      authenticationFailureMessage: undefined,
      failureClass: undefined,
      apiErrorStatus: undefined,
      modelResponded: true,
    } as const;
    assert.deepEqual(classifyClaudeTurnAuthOutcome(completed), { _tag: "verified" });
    // A turn no model took part in (a local command, an empty wake) proves nothing.
    assert.isUndefined(classifyClaudeTurnAuthOutcome({ ...completed, modelResponded: false }));
    // The CLI recovered from an authentication failure within the turn: not proof either way.
    assert.isUndefined(
      classifyClaudeTurnAuthOutcome({ ...completed, authenticationFailureMessage: SIGN_IN }),
    );
  });
});

describe("makeClaudeAuthReadiness", () => {
  const probe = (
    overrides: Partial<ClaudeAuthProbeObservation> = {},
  ): ClaudeAuthProbeObservation => ({
    signedOut: false,
    email: "jace@example.com",
    subscriptionType: "max",
    tokenSource: "claude.ai",
    ...overrides,
  });

  const make = Effect.gen(function* () {
    const rechecks = yield* Ref.make(0);
    const rechecked = yield* Deferred.make<void>();
    const readiness = yield* makeClaudeAuthReadiness({
      recheck: Ref.update(rechecks, (count) => count + 1).pipe(
        Effect.andThen(Deferred.succeed(rechecked, undefined)),
        Effect.asVoid,
      ),
    });
    return { readiness, rechecks, rechecked };
  });

  it.effect("holds no failure for an instance that never reported one", () =>
    Effect.gen(function* () {
      const { readiness, rechecks } = yield* make;
      assert.isUndefined(yield* readiness.activeFailure(probe()));
      // A healthy turn on a healthy instance costs no probe.
      yield* readiness.report({ _tag: "verified" });
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(rechecks), 0);
    }),
  );

  it.effect(
    "overrides the probe's ready after a failure and rechecks once, in the background",
    () =>
      Effect.gen(function* () {
        const { readiness, rechecks, rechecked } = yield* make;
        yield* readiness.report({ _tag: "failed", message: SIGN_IN });
        yield* Deferred.await(rechecked);
        assert.equal(yield* Ref.get(rechecks), 1);

        const active = yield* readiness.activeFailure(probe());
        assert.equal(active?.message, SIGN_IN);
        // Every later failed turn adds no probe, and the same account stays failed.
        yield* readiness.report({ _tag: "failed", message: SIGN_IN });
        yield* Effect.yieldNow;
        assert.equal(yield* Ref.get(rechecks), 1);
        assert.equal((yield* readiness.activeFailure(probe()))?.message, SIGN_IN);
      }),
  );

  it.effect("recovers when a later turn shows the credentials work", () =>
    Effect.gen(function* () {
      const { readiness, rechecks } = yield* make;
      yield* readiness.report({ _tag: "failed", message: SIGN_IN });
      yield* Effect.yieldNow;
      assert.isDefined(yield* readiness.activeFailure(probe()));

      yield* readiness.report({ _tag: "verified" });
      assert.isUndefined(yield* readiness.activeFailure(probe()));
      yield* Effect.yieldNow;
      // One recheck for the failure, one to publish the recovery.
      assert.equal(yield* Ref.get(rechecks), 2);
    }),
  );

  it.effect("recovers when a probe finds the account signed out or signed in as another", () =>
    Effect.gen(function* () {
      const signedOut = yield* make;
      yield* signedOut.readiness.report({ _tag: "failed", message: SIGN_IN });
      assert.isDefined(yield* signedOut.readiness.activeFailure(probe()));
      // The credentials the failure described are gone; the existing signed-out path reports it.
      assert.isUndefined(yield* signedOut.readiness.activeFailure(probe({ signedOut: true })));
      assert.isUndefined(yield* signedOut.readiness.activeFailure(probe()));

      const switched = yield* make;
      yield* switched.readiness.report({ _tag: "failed", message: SIGN_IN });
      assert.isDefined(yield* switched.readiness.activeFailure(probe()));
      assert.isUndefined(
        yield* switched.readiness.activeFailure(probe({ email: "other@example.com" })),
      );
      assert.isUndefined(yield* switched.readiness.activeFailure(probe()));
    }),
  );

  it.effect("fails again after a recovery when the credentials stop working again", () =>
    Effect.gen(function* () {
      const { readiness, rechecks } = yield* make;
      yield* readiness.report({ _tag: "failed", message: SIGN_IN });
      yield* readiness.report({ _tag: "verified" });
      yield* readiness.report({ _tag: "failed", message: SIGN_IN });
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(rechecks), 3);
      assert.equal((yield* readiness.activeFailure(probe()))?.message, SIGN_IN);
    }),
  );
});
