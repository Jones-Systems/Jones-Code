import { assert, describe, it } from "@effect/vitest";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ControlAdmission from "./ControlAdmission.ts";
import {
  boundedSteer,
  CODEX_STEER_TIMEOUT_MS,
  findSteerFailure,
  SteerOutcomeUnknown,
  verifyCodexProcessExit,
} from "./LateSteer.ts";
import { decideSteerDelivery, leavesReadUnknown } from "./SteerRecovery.ts";

const binding: ControlAdmission.ControlDispatchBinding = {
  instanceId: "codex-a",
  threadId: "app-thread-a",
  providerSessionId: "session-a",
  providerThreadId: "provider-thread-a",
  providerTurnId: "provider-turn-a",
  runtimeGeneration: "generation-a",
  nativeThreadId: "thread-a",
  nativeTurnId: "turn-a",
};

describe("bounded native steering", () => {
  it.effect("shares one budget across goal transition and original acknowledgement", () =>
    Effect.gen(function* () {
      const admission = yield* ControlAdmission.ControlAdmission;
      const producerScope = yield* Scope.Scope;
      const goal = yield* Deferred.make<void>();
      const response = yield* Deferred.make<{ turnId: string }>();
      const sent = yield* Deferred.make<void>();
      const caller = yield* boundedSteer({
        instanceId: binding.instanceId,
        target: ControlAdmission.targetFromDispatch(binding),
        prepare: Deferred.await(goal).pipe(
          Effect.as({
            binding: { ...binding, nativeTurnId: "goal-successor" },
            producerScope,
            send: Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(response))),
          }),
        ),
      }).pipe(Effect.exit, Effect.forkScoped);
      yield* TestClock.adjust("20 seconds");
      yield* Deferred.succeed(goal, undefined);
      yield* Deferred.await(sent);
      yield* TestClock.adjust("10 seconds");
      assert.isDefined(caller.pollUnsafe());
      const exit = yield* Fiber.join(caller);
      assert.equal(exit._tag, "Failure");
      if (exit._tag === "Failure")
        assert.equal(findSteerFailure(exit.cause)?._tag, "SteerOutcomeUnknown");
      yield* admission.assertOpen(ControlAdmission.targetFromDispatch(binding)).pipe(Effect.flip);
      yield* Deferred.succeed(response, { turnId: "goal-successor" });
      yield* TestClock.adjust(0);
      yield* admission.assertOpen(ControlAdmission.targetFromDispatch(binding));
    }).pipe(Effect.scoped, Effect.provide(ControlAdmission.layer)),
  );

  it.effect("expires before goal handoff without sending or holding admission", () =>
    Effect.gen(function* () {
      const admission = yield* ControlAdmission.ControlAdmission;
      const caller = yield* boundedSteer({
        instanceId: binding.instanceId,
        target: ControlAdmission.targetFromDispatch(binding),
        prepare: Effect.never,
      }).pipe(Effect.flip, Effect.forkScoped);
      yield* TestClock.adjust(CODEX_STEER_TIMEOUT_MS);
      assert.equal((yield* Fiber.join(caller))._tag, "SteerNotDispatched");
      yield* admission.assertOpen(ControlAdmission.targetFromDispatch(binding));
      assert.deepEqual(yield* admission.snapshot(binding.instanceId), []);
    }).pipe(Effect.scoped, Effect.provide(ControlAdmission.layer)),
  );

  it.effect.each(["deadline", "caller-cancel"] as const)(
    "preserves the original waiter after %s and resolves only its exact acknowledgement",
    (ending) =>
      Effect.gen(function* () {
        const admission = yield* ControlAdmission.ControlAdmission;
        const producerScope = yield* Scope.Scope;
        const response = yield* Deferred.make<{ turnId: string }>();
        const sent = yield* Deferred.make<void>();
        const observed = yield* Deferred.make<void>();
        let sends = 0;
        const caller = yield* boundedSteer({
          instanceId: binding.instanceId,
          target: ControlAdmission.targetFromDispatch(binding),
          prepare: Effect.succeed({
            binding,
            producerScope,
            send: Effect.sync(() => {
              sends++;
            }).pipe(
              Effect.andThen(Deferred.succeed(sent, undefined)),
              Effect.andThen(Deferred.await(response)),
              Effect.tap(() => Deferred.succeed(observed, undefined)),
            ),
          }),
        }).pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(sent);
        if (ending === "deadline") yield* TestClock.adjust(CODEX_STEER_TIMEOUT_MS);
        else yield* Fiber.interrupt(caller);
        yield* admission.assertOpen(ControlAdmission.targetFromDispatch(binding)).pipe(Effect.flip);
        assert.equal(sends, 1);
        yield* Deferred.succeed(response, { turnId: binding.nativeTurnId });
        yield* Deferred.await(observed);
        yield* TestClock.adjust(0);
        yield* admission.assertOpen(ControlAdmission.targetFromDispatch(binding));
        assert.equal(sends, 1);
      }).pipe(Effect.scoped, Effect.provide(ControlAdmission.layer)),
  );

  it.effect("rejects wrong-turn acknowledgements without releasing the hold", () =>
    Effect.gen(function* () {
      const admission = yield* ControlAdmission.ControlAdmission;
      const producerScope = yield* Scope.Scope;
      const error = yield* boundedSteer({
        instanceId: binding.instanceId,
        target: ControlAdmission.targetFromDispatch(binding),
        prepare: Effect.succeed({
          binding,
          producerScope,
          send: Effect.succeed({ turnId: "other-turn" }),
        }),
      }).pipe(Effect.flip);
      assert.equal(error._tag, "SteerOutcomeUnknown");
      yield* admission.assertOpen(ControlAdmission.targetFromDispatch(binding)).pipe(Effect.flip);
    }).pipe(Effect.scoped, Effect.provide(ControlAdmission.layer)),
  );

  it.effect.each(["validation", "decode", "server"] as const)(
    "only a received nonapplying validation rejection releases admission (%s)",
    (kind) =>
      Effect.gen(function* () {
        const admission = yield* ControlAdmission.ControlAdmission;
        const producerScope = yield* Scope.Scope;
        const error = new CodexErrors.CodexAppServerRequestError({
          code: kind === "server" ? -32603 : -32602,
          errorMessage: "synthetic",
          method: "turn/steer",
          operation: kind === "decode" ? "decode-payload" : "receive-response",
        });
        yield* boundedSteer({
          instanceId: binding.instanceId,
          target: ControlAdmission.targetFromDispatch(binding),
          prepare: Effect.succeed({ binding, producerScope, send: Effect.fail(error) }),
        }).pipe(Effect.flip);
        if (kind === "validation")
          yield* admission.assertOpen(ControlAdmission.targetFromDispatch(binding));
        else
          yield* admission
            .assertOpen(ControlAdmission.targetFromDispatch(binding))
            .pipe(Effect.flip);
      }).pipe(Effect.scoped, Effect.provide(ControlAdmission.layer)),
  );

  it.effect("checks admission before goal waiting and again immediately before sending", () =>
    Effect.gen(function* () {
      const admission = yield* ControlAdmission.ControlAdmission;
      const producerScope = yield* Scope.Scope;
      let sends = 0;
      const other = yield* admission.begin({ ...binding, nativeTurnId: "other" });
      const error = yield* boundedSteer({
        instanceId: binding.instanceId,
        target: ControlAdmission.targetFromDispatch(binding),
        prepare: admission.markUnknown(other).pipe(
          Effect.as({
            binding,
            producerScope,
            send: Effect.sync(() => {
              sends++;
              return { turnId: binding.nativeTurnId };
            }),
          }),
        ),
      }).pipe(Effect.flip);
      assert.equal(error._tag, "ControlAdmissionHeld");
      const second = yield* boundedSteer({
        instanceId: binding.instanceId,
        target: ControlAdmission.targetFromDispatch(binding),
        prepare: Effect.never,
      }).pipe(Effect.flip);
      assert.equal(second._tag, "ControlAdmissionHeld");
      assert.equal(sends, 0);
    }).pipe(Effect.scoped, Effect.provide(ControlAdmission.layer)),
  );

  it("preserves typed classification through adapter, executor and Effect cause wrappers", () => {
    const failure = new SteerOutcomeUnknown(binding);
    assert.equal(findSteerFailure(Cause.fail({ cause: { cause: failure } })), failure);
    assert.isUndefined(findSteerFailure(new Error("SteerOutcomeUnknown")));
    const cycle: { cause?: unknown } = {};
    cycle.cause = cycle;
    assert.isUndefined(findSteerFailure(cycle));
  });
});

describe("captured child exit proof", () => {
  const signalExit = PlatformError.systemError({
    _tag: "Unknown",
    module: "ChildProcess",
    method: "exitCode",
  });

  it.effect.each(["normal", "signal"] as const)("accepts an observed %s exit", (kind) =>
    verifyCodexProcessExit({
      exitCode:
        kind === "normal"
          ? Effect.succeed(ChildProcessSpawner.ExitCode(0))
          : Effect.fail(signalExit),
      isRunning: Effect.succeed(false),
    }),
  );

  it.effect.each(["still-running", "probe-failed"] as const)(
    "rejects %s instead of treating an exitCode error as teardown",
    (kind) =>
      Effect.gen(function* () {
        const error = yield* verifyCodexProcessExit({
          exitCode: Effect.fail(signalExit),
          isRunning: kind === "still-running" ? Effect.succeed(true) : Effect.fail(signalExit),
        }).pipe(Effect.flip);
        assert.equal(error._tag, "CodexAppServerTransportError");
        assert.equal(error.operation, "read-process-exit-status");
      }),
  );

  it.effect("keeps the physical exit observation alive beyond a caller deadline", () =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<void>();
      const readback = yield* verifyCodexProcessExit({
        exitCode: Deferred.await(exited).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
        isRunning: Effect.succeed(false),
      }).pipe(Effect.forkScoped);
      const caller = yield* Fiber.join(readback).pipe(
        Effect.timeout("3 seconds"),
        Effect.exit,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("3 seconds");
      assert.equal((yield* Fiber.join(caller))._tag, "Failure");
      assert.isUndefined(readback.pollUnsafe());
      yield* Deferred.succeed(exited, undefined);
      yield* Fiber.join(readback);
    }).pipe(Effect.scoped),
  );
});

describe("steer delivery at turn end", () => {
  const endings = [
    "completed",
    "failed",
    "continued",
    "deferred",
    "stopped",
    "exited",
    "restart",
  ] as const;
  it.each([
    ["unclaimed", ["queue", "hold", "queue", "hold", "warn", "hold", "hold"]],
    ["not-offered", ["queue", "hold", "queue", "hold", "warn", "hold", "hold"]],
    ["declined", ["queue", "hold", "queue", "hold", "warn", "hold", "hold"]],
    ["unknown", ["warn", "warn", "warn", "warn", "warn", "warn", "warn"]],
    ["unread", ["queue", "hold", "queue", "hold", "warn", "hold", "hold"]],
    ["read", ["read", "read", "read", "read", "read", "read", "read"]],
  ] as const)("accounts for %s input across every terminal path", (evidence, outcomes) => {
    assert.deepEqual(
      endings.map((end) => decideSteerDelivery(evidence, end)),
      [...outcomes],
    );
  });
});

describe("whether Codex said what it read before a turn ended", () => {
  type Args = Parameters<typeof leavesReadUnknown>;
  const unknown = (
    status: string,
    proof: "native" | "different turn" | "different attempt" | "local" | "legacy",
    offer = "offer",
  ) =>
    leavesReadUnknown(
      { attemptCount: 1, request: { type: "provider-turn.steer" } } as Args[0],
      offer,
      {
        id: "turn",
        runAttemptId: "attempt",
        status,
        nativeTurnRef: { driver: "codex" },
      } as unknown as Args[2],
      proof === "local"
        ? null
        : proof === "legacy"
          ? undefined
          : ({
              runAttemptId: proof === "different attempt" ? "other" : "attempt",
              providerTurnId: proof === "different turn" ? "other" : "turn",
              status,
            } as unknown as Args[3]),
    );

  it.each(["completed", "failed"])(
    "only a matching native %s terminal permits replay",
    (status) => {
      assert.isFalse(unknown(status, "native"));
      assert.isTrue(unknown(status, "different turn"));
      assert.isTrue(unknown(status, "different attempt"));
      assert.isTrue(unknown(status, "legacy"));
      assert.isTrue(unknown(status, "local"));
    },
  );

  it("keeps an interrupted native turn open for a late read even after a refusal", () => {
    assert.isTrue(unknown("interrupted", "native"));
    assert.isTrue(unknown("interrupted", "different turn"));
    assert.isTrue(unknown("interrupted", "different attempt"));
    assert.isTrue(unknown("interrupted", "legacy"));
    assert.isTrue(unknown("interrupted", "local"));
  });

  it.each([
    ["codex", false, true],
    ["claude", false, true],
    ["copilot", false, true],
    ["opencode", true, true],
    ["acp", true, true],
    ["pi", false, true],
    ["pi", true, false],
  ] as const)(
    "checks the source of a pending %s item (started completed: %s)",
    (driver, optimistic, unknownRead) => {
      const effect = {
        attemptCount: 1,
        status: "succeeded",
        request: { type: "provider-turn.steer", ...(optimistic ? { noReadReceipt: true } : {}) },
      } as Args[0];
      for (const status of ["completed", "failed", "interrupted"]) {
        const turn = {
          id: "turn",
          runAttemptId: "attempt",
          status,
          nativeTurnRef: { driver },
        } as unknown as Args[2];
        const receipt = {
          runAttemptId: "attempt",
          providerTurnId: "turn",
          status,
        } as unknown as Args[3];
        assert.equal(leavesReadUnknown(effect, undefined, turn, receipt), unknownRead);
      }
    },
  );

  it("leaves an OOM-killed process without native settlement unknown regardless of its diagnostic code", () => {
    assert.isTrue(leavesReadUnknown({ attemptCount: 1 } as Args[0], "offer", undefined, null));
    assert.isTrue(unknown("failed", "local"));
    assert.isTrue(unknown("running", "local"));
    assert.isTrue(unknown("cancelled", "native"));
  });

  it("never applies to a steer that was not offered", () => {
    assert.isFalse(unknown("failed", "local", "not-offered"));
  });

  it.each(["unconfirmed", "unreported"])("always applies to an offer saved as %s", (offer) => {
    assert.isTrue(unknown("completed", "native", offer));
    assert.isTrue(unknown("failed", "native", offer));
  });
});
