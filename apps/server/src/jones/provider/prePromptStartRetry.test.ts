import { assert, describe, it } from "@effect/vitest";
import { ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { classifyStartRefusal } from "@t3tools/provider-core/server/jones/startRefusal";
import { ProviderControlOutcomeUnknown } from "@t3tools/provider-core/server/jones/providerControlOutcome";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { NativeSessionIdentityRejected } from "../taskContinuation/requiredNativeSession.ts";
import { EffectClaimLost } from "../workspaceLifecycle/ActiveEffectClaim.ts";
import {
  PRE_PROMPT_START_RETRY_DELAY,
  retryPrePromptStartRefusalOnce,
} from "./prePromptStartRetry.ts";

const startError = (cause: unknown, refusedBeforePrompt?: boolean) =>
  new ProviderAdapter.ProviderAdapterTurnStartError({
    driver: ProviderDriverKind.make("claudeAgent"),
    threadId: ThreadId.make("thread:retry"),
    providerThreadId: ProviderThreadId.make("provider-thread:retry"),
    runId: RunId.make("run:retry"),
    cause,
    ...(refusedBeforePrompt === undefined ? {} : { refusedBeforePrompt }),
  });

const busy = new NativeSessionIdentityRejected({
  expected: "native-session",
  observed: null,
  reason: "unobserved_live_query",
});
const prePromptBusy = startError(busy, true);

// Fails with the queued errors in order, then succeeds; counts every start.
const makeStart = Effect.fn("makeStart")(function* (
  failures: ReadonlyArray<ProviderAdapter.ProviderAdapterTurnStartError>,
) {
  const starts = yield* Ref.make(0);
  const start = Ref.getAndUpdate(starts, (count) => count + 1).pipe(
    Effect.flatMap((count) =>
      count < failures.length ? Effect.fail(failures[count]!) : Effect.succeed("started" as const),
    ),
  );
  return { start, starts };
});

const runWithClock = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    yield* TestClock.adjust(PRE_PROMPT_START_RETRY_DELAY);
    return yield* Fiber.await(fiber);
  });

describe("retryPrePromptStartRefusalOnce", () => {
  it.effect(
    "starts the same attempt once more after a busy session refused before the prompt",
    () =>
      Effect.gen(function* () {
        const { start, starts } = yield* makeStart([prePromptBusy]);
        const exit = yield* runWithClock(
          retryPrePromptStartRefusalOnce(start, {
            stillCurrent: Effect.succeed(true),
            guarded: false,
          }),
        );
        assert.deepEqual(exit, Exit.succeed("started"));
        assert.equal(yield* Ref.get(starts), 2);
      }),
  );

  it.effect("retries only once", () =>
    Effect.gen(function* () {
      const second = startError(busy, true);
      const { start, starts } = yield* makeStart([prePromptBusy, second]);
      const exit = yield* runWithClock(
        retryPrePromptStartRefusalOnce(start, {
          stillCurrent: Effect.succeed(true),
          guarded: false,
        }),
      );
      assert.deepEqual(exit, Exit.fail(second));
      assert.equal(yield* Ref.get(starts), 2);
    }),
  );

  it.effect("does not retry what the adapter did not prove unsent or what cannot clear", () =>
    Effect.gen(function* () {
      for (const failure of [
        startError(busy),
        startError(
          new NativeSessionIdentityRejected({
            expected: "native-session",
            observed: "other",
            reason: "init_mismatch",
          }),
          true,
        ),
        startError(new Error("opaque"), true),
        startError(
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: ProviderDriverKind.make("claudeAgent"),
            detail: "Claude provider query ended before the turn could start.",
            cause: new ProviderControlOutcomeUnknown({
              driver: "claudeAgent",
              providerSessionId: "provider-session",
              nativeThreadId: "native",
              operation: "retire",
            }),
          }),
          true,
        ),
        startError(new EffectClaimLost({ effectId: "effect:retry", cause: busy }), true),
      ]) {
        const { start, starts } = yield* makeStart([failure]);
        const exit = yield* retryPrePromptStartRefusalOnce(start, {
          stillCurrent: Effect.succeed(true),
          guarded: false,
        }).pipe(Effect.exit);
        assert.deepEqual(exit, Exit.fail(failure));
        assert.equal(yield* Ref.get(starts), 1);
      }
    }),
  );

  it.effect("returns the refusal when the attempt stopped during the delay", () =>
    Effect.gen(function* () {
      const { start, starts } = yield* makeStart([prePromptBusy]);
      const exit = yield* runWithClock(
        retryPrePromptStartRefusalOnce(start, {
          stillCurrent: Effect.succeed(false),
          guarded: false,
        }),
      );
      assert.deepEqual(exit, Exit.fail(prePromptBusy));
      assert.equal(yield* Ref.get(starts), 1);
    }),
  );

  it.effect("returns the recheck's own error when admission fails during the delay", () =>
    Effect.gen(function* () {
      const refused = new EffectClaimLost({ effectId: "effect:admission" });
      const { start, starts } = yield* makeStart([prePromptBusy]);
      const exit = yield* runWithClock(
        retryPrePromptStartRefusalOnce(start, {
          stillCurrent: Effect.fail(refused),
          guarded: false,
        }),
      );
      assert.deepEqual(exit, Exit.fail(refused));
      assert.equal(yield* Ref.get(starts), 1);
    }),
  );

  it.effect("a guarded continuation retries only refusals that keep the live process", () =>
    Effect.gen(function* () {
      const ended = startError(
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: ProviderDriverKind.make("claudeAgent"),
          detail: "Claude provider query ended before the turn could start.",
        }),
        true,
      );
      const guardedEnded = yield* makeStart([ended]);
      assert.deepEqual(
        yield* retryPrePromptStartRefusalOnce(guardedEnded.start, {
          stillCurrent: Effect.succeed(true),
          guarded: true,
        }).pipe(Effect.exit),
        Exit.fail(ended),
      );
      assert.equal(yield* Ref.get(guardedEnded.starts), 1);
      // The failure keeps its retryable classification for a manual retry.
      assert.isTrue(classifyStartRefusal(ended)?.retryable);

      const unguardedEnded = yield* makeStart([ended]);
      assert.deepEqual(
        yield* runWithClock(
          retryPrePromptStartRefusalOnce(unguardedEnded.start, {
            stillCurrent: Effect.succeed(true),
            guarded: false,
          }),
        ),
        Exit.succeed("started" as const),
      );

      const guardedBusy = yield* makeStart([prePromptBusy]);
      assert.deepEqual(
        yield* runWithClock(
          retryPrePromptStartRefusalOnce(guardedBusy.start, {
            stillCurrent: Effect.succeed(true),
            guarded: true,
          }),
        ),
        Exit.succeed("started" as const),
      );
    }),
  );

  it.effect("an interrupt during the delay starts nothing more", () =>
    Effect.gen(function* () {
      const { start, starts } = yield* makeStart([prePromptBusy]);
      const fiber = yield* Effect.forkChild(
        retryPrePromptStartRefusalOnce(start, {
          stillCurrent: Effect.succeed(true),
          guarded: false,
        }),
      );
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiber);
      yield* TestClock.adjust(PRE_PROMPT_START_RETRY_DELAY);
      assert.equal(yield* Ref.get(starts), 1);
    }),
  );
});
