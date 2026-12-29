import { assert, it } from "@effect/vitest";
import { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { makeRetirementLedger, WriterRetirementError } from "./RetirementLedger.ts";
import {
  awaitRetirementForAdmission,
  awaitWriterRetirement,
  awaitWriterRetirements,
  RETIREMENT_ADMISSION_BUDGET_MS,
} from "./admissionWait.ts";

const fixture = Effect.gen(function* () {
  const record = makeRetirementLedger().retain({
    source: {},
    scope: yield* Scope.make(),
    providerSessionId: ProviderSessionId.make("shared-codex-session"),
    threadIds: new Set(),
    kind: "transfer",
    sessionWide: false,
    bindings: [],
  });
  const deadline = (yield* Clock.currentTimeMillis) + RETIREMENT_ADMISSION_BUDGET_MS;
  return { record, deadline };
});

it.effect("pending proof waits beyond ordinary retries and resumes the same operation once", () =>
  Effect.gen(function* () {
    const { record, deadline } = yield* fixture;
    let calls = 0;
    let starts = 0;
    let revalidations = 0;
    const waiting = yield* awaitRetirementForAdmission(
      Effect.sync(() => {
        calls++;
      }).pipe(Effect.andThen(awaitWriterRetirement(record, 10_000))),
      deadline,
      Effect.sync(() => {
        revalidations++;
      }),
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          starts++;
        }),
      ),
      Effect.forkChild,
    );
    yield* TestClock.adjust("100 seconds");
    assert.isUndefined(waiting.pollUnsafe());
    assert.equal(starts, 0);
    assert.equal(calls, 1);
    assert.isAbove(revalidations, 0);
    yield* Deferred.succeed(record.completion, undefined);
    yield* Fiber.join(waiting);
    assert.equal(starts, 1);
    assert.equal(calls, 1);
  }),
);

it.effect("the wait expires after 110 seconds without discarding proof", () =>
  Effect.gen(function* () {
    const { record, deadline } = yield* fixture;
    const waiting = yield* awaitRetirementForAdmission(
      awaitWriterRetirement(record, 10_000),
      deadline,
      Effect.void,
    ).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("109 seconds");
    assert.isUndefined(waiting.pollUnsafe());
    yield* TestClock.adjust("1 second");
    assert.isDefined(waiting.pollUnsafe());
    const failure = yield* Fiber.join(waiting);
    assert.equal(failure._tag, "WriterRetirementWaitExpiredError");
    assert.include(failure.message, "shared-codex-session");
    assert.include(failure.message, "within 110 seconds");
    assert.include(failure.message, "Please retry");
    assert.notInclude(failure.message, "Failed to release");
    assert.isFalse(yield* Deferred.isDone(record.completion));
  }),
);

it.effect.each([false, true])(
  "real retirement failure remains immediate (after pending: %s)",
  (late) =>
    Effect.gen(function* () {
      const { record, deadline } = yield* fixture;
      const failure = new WriterRetirementError({
        providerSessionId: record.providerSessionId,
        cause: "proof unavailable",
      });
      if (!late) yield* Deferred.fail(record.completion, failure);
      const waiting = yield* awaitRetirementForAdmission(
        awaitWriterRetirement(record, 10_000),
        deadline,
        Effect.void,
      ).pipe(Effect.flip, Effect.forkChild);
      if (late) {
        yield* TestClock.adjust("1 minute");
        yield* Deferred.fail(record.completion, failure);
      }
      assert.strictEqual(yield* Fiber.join(waiting), failure);
    }),
);

it.effect(
  "cancellation interrupts admission while preserving the retained retirement observer",
  () =>
    Effect.gen(function* () {
      const { record, deadline } = yield* fixture;
      const waiting = yield* awaitRetirementForAdmission(
        awaitWriterRetirement(record, 10_000),
        deadline,
        Effect.void,
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.interrupt(waiting);
      assert.isDefined(waiting.pollUnsafe());
      assert.isFalse(yield* Deferred.isDone(record.completion));
      yield* Deferred.succeed(record.completion, undefined);
    }),
);

it.effect("a cancelled or superseded run stops awaiting proof on its currentness fence", () =>
  Effect.gen(function* () {
    const { record, deadline } = yield* fixture;
    let current = true;
    const waiting = yield* awaitRetirementForAdmission(
      awaitWriterRetirement(record, 10_000),
      deadline,
      Effect.suspend(() => (current ? Effect.void : Effect.fail("stale attempt"))),
    ).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("1 minute");
    current = false;
    yield* TestClock.adjust("1 second");
    assert.equal(yield* Fiber.join(waiting), "stale attempt");
    assert.isFalse(yield* Deferred.isDone(record.completion));
  }),
);

it.effect("a multi-record conversation barrier cannot resume after only its first closure", () =>
  Effect.gen(function* () {
    const first = yield* fixture;
    const second = yield* fixture;
    const waiting = yield* awaitRetirementForAdmission(
      awaitWriterRetirements([first.record, second.record], 10_000),
      first.deadline,
      Effect.void,
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 minute");
    yield* Deferred.succeed(first.record.completion, undefined);
    yield* TestClock.adjust("40 seconds");
    assert.isUndefined(waiting.pollUnsafe());
    yield* Deferred.succeed(second.record.completion, undefined);
    yield* Fiber.join(waiting);
  }),
);

it.effect("the initial wait of a later barrier cannot admit proof at 111 seconds", () =>
  Effect.gen(function* () {
    const { record, deadline } = yield* fixture;
    yield* TestClock.adjust("109 seconds");
    const waiting = yield* awaitRetirementForAdmission(
      awaitWriterRetirement(record, 10_000),
      deadline,
      Effect.void,
    ).pipe(Effect.result, Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    yield* Deferred.succeed(record.completion, undefined);
    const result = yield* Fiber.join(waiting);
    assert.equal(result._tag, "Failure");
    if (result._tag === "Failure")
      assert.equal(result.failure._tag, "WriterRetirementWaitExpiredError");
    yield* awaitWriterRetirement(record, 10_000);
  }),
);

it.effect("thirteen closures share one initial wait and retain all late observers", () =>
  Effect.gen(function* () {
    const records = yield* Effect.forEach(Array.from({ length: 13 }), () =>
      fixture.pipe(Effect.map(({ record }) => record)),
    );
    const initial = yield* awaitWriterRetirements(records, 10_000).pipe(
      Effect.result,
      Effect.forkChild,
    );
    yield* TestClock.adjust("9 seconds");
    yield* Deferred.succeed(records[0]!.completion, undefined);
    yield* TestClock.adjust("1 second");
    assert.isDefined(initial.pollUnsafe());
    const result = yield* Fiber.join(initial);
    if (result._tag !== "Failure" || result.failure._tag !== "WriterRetirementPendingError")
      return assert.fail("The lease holder must receive the remaining wait.");
    const observer = yield* result.failure.awaitCompletion.pipe(Effect.forkChild);
    for (const record of records.slice(1, -1)) {
      yield* Deferred.succeed(record.completion, undefined);
    }
    yield* TestClock.adjust("1 second");
    assert.isUndefined(observer.pollUnsafe());
    yield* Deferred.succeed(records.at(-1)!.completion, undefined);
    yield* Fiber.join(observer);
  }),
);
