import { assert, it } from "@effect/vitest";
import { ProviderSessionId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderRuntimeBindingError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { makeProviderRecoveryRetirements } from "./providerRecoveryRetirement.ts";

const binding: ProviderRuntimeBinding = {
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("account"),
  providerSessionId: ProviderSessionId.make("session"),
  providerThreadId: ProviderThreadId.make("provider-thread"),
  threadId: ThreadId.make("thread"),
  nativeThreadId: "native",
  runtimeGeneration: "generation",
};

it.effect("retains exact native proof across cleanup failure and pending-ledger removal", () =>
  Effect.gen(function* () {
    const owner = makeProviderRecoveryRetirements();
    let attempts = 0;
    const handle = owner.retain(
      binding,
      Effect.suspend(() => {
        attempts += 1;
        return attempts === 1
          ? Effect.fail(
              new ProviderRuntimeBindingError({
                driver: binding.driver,
                detail: "synthetic manager cleanup failure",
              }),
            )
          : Effect.void;
      }),
    );
    const waiting = yield* handle.awaitRetired.pipe(Effect.forkChild);
    assert.isUndefined(waiting.pollUnsafe());
    assert.isNull(owner.capture({ ...binding, runtimeGeneration: "foreign" }));
    yield* owner.complete({
      binding: { ...binding, nativeThreadId: "foreign" },
      evidence: "thread_closed",
    });
    assert.isUndefined(waiting.pollUnsafe());
    const receipt = { binding, evidence: "thread_closed" as const };
    yield* owner.complete(receipt);
    assert.equal((yield* Fiber.await(waiting))._tag, "Failure");
    assert.strictEqual(owner.capture(binding), handle);
    assert.deepEqual(yield* handle.awaitRetired, receipt);
    assert.equal(attempts, 2);
    assert.deepEqual(yield* handle.awaitRetired, receipt);
    assert.equal(attempts, 2, "a completed capture keeps its receipt, not its cleanup");
  }),
);

it.effect("drops the cleanup of a capture its owner already finished", () =>
  Effect.gen(function* () {
    const owner = makeProviderRecoveryRetirements();
    let cleanups = 0;
    const handle = owner.retain(
      binding,
      Effect.sync(() => {
        cleanups += 1;
      }),
    );
    const receipt = { binding, evidence: "producer_exited" as const };
    yield* owner.complete(receipt);
    owner.settled(binding);
    assert.deepEqual(yield* handle.awaitRetired, receipt);
    assert.equal(cleanups, 0, "the owner already ran it");

    const early = makeProviderRecoveryRetirements();
    let earlyCleanups = 0;
    const unfinished = early.retain(
      binding,
      Effect.sync(() => {
        earlyCleanups += 1;
      }),
    );
    early.settled(binding);
    yield* early.complete(receipt);
    assert.deepEqual(yield* unfinished.awaitRetired, receipt);
    assert.equal(earlyCleanups, 1, "an unfinished capture keeps its cleanup");
  }),
);

it.effect("reports a writer proved ended elsewhere, and never replaces a recorded receipt", () =>
  Effect.gen(function* () {
    const owner = makeProviderRecoveryRetirements();
    const ledger = yield* Deferred.make<void>();
    let cleanups = 0;
    const proved = { binding, evidence: "producer_exited" as const };
    const handle = owner.retain(
      binding,
      Effect.sync(() => {
        cleanups += 1;
      }),
      Deferred.await(ledger).pipe(Effect.as(proved)),
    );
    const waiting = yield* handle.awaitRetired.pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    assert.isUndefined(waiting.pollUnsafe());
    yield* Deferred.succeed(ledger, undefined);
    assert.deepEqual(yield* Fiber.join(waiting), proved);
    assert.equal(cleanups, 1);
    yield* owner.complete({ binding, evidence: "thread_closed" });
    assert.deepEqual(yield* handle.awaitRetired, proved, "the first receipt stays");
    assert.equal(cleanups, 1);

    const native = makeProviderRecoveryRetirements();
    const closed = { binding, evidence: "thread_closed" as const };
    const first = native.retain(binding, Effect.void, Effect.succeed(proved));
    yield* native.complete(closed);
    assert.deepEqual(yield* first.awaitRetired, closed, "native proof recorded first wins");
  }),
);
