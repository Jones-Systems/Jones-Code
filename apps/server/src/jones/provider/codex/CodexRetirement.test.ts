import { assert, describe, it } from "@effect/vitest";
import { ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  codexProducerOwnershipIsExclusive,
  makeCodexProducerRetirement,
  makeCodexThreadRetirements,
} from "./CodexRetirement.ts";

const binding = Schema.decodeSync(ProviderRuntimeBinding)({
  threadId: "application-thread",
  providerThreadId: "provider-thread",
  providerSessionId: "session",
  providerInstanceId: "codex",
  driver: "codex",
  nativeThreadId: "native-thread",
  runtimeGeneration: "producer-generation",
});
const unsubscribeRejection = (code: number, method = "thread/unsubscribe") =>
  CodexErrors.CodexAppServerRequestError.fromProtocolError(
    { code, message: "Synthetic unsubscribe reply" },
    method,
    "idle-unsubscribe",
  );
const unresolvedUnsubscribeOutcomes: ReadonlyArray<{
  readonly label: string;
  readonly outcome: Effect.Effect<unknown, CodexErrors.CodexAppServerError>;
}> = [
  { label: "internal response", outcome: Effect.fail(unsubscribeRejection(-32603)) },
  {
    label: "different response method",
    outcome: Effect.fail(unsubscribeRejection(-32600, "thread/read")),
  },
  {
    label: "transport loss",
    outcome: Effect.fail(new CodexErrors.CodexAppServerInputStreamEndedError({})),
  },
  { label: "interruption", outcome: Effect.interrupt },
  { label: "notLoaded acknowledgement", outcome: Effect.succeed({ status: "notLoaded" }) },
];

describe("retained Codex producer retirement", () => {
  it.effect(
    "joins the original scope finalizers and physical exit after deadline and cancellation",
    () =>
      Effect.gen(function* () {
        const scopeClosing = yield* Deferred.make<void>();
        const finishScope = yield* Deferred.make<void>();
        const exited = yield* Deferred.make<void>();
        let closes = 0;
        let releases = 0;
        const retirement = yield* makeCodexProducerRetirement(
          Effect.sync(() => {
            closes++;
          }).pipe(
            Effect.andThen(Deferred.succeed(scopeClosing, undefined)),
            Effect.andThen(Deferred.await(finishScope)),
          ),
          Effect.sync(() => {
            releases++;
          }),
        );
        retirement.captureProcessExit(Deferred.await(exited));
        yield* retirement.observeProcessExit;
        const first = yield* retirement.close.pipe(
          Effect.timeout("3 seconds"),
          Effect.exit,
          Effect.forkChild,
        );
        yield* Deferred.await(scopeClosing);
        const cancelled = yield* retirement.close.pipe(Effect.forkChild);
        yield* Fiber.interrupt(cancelled);
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* Fiber.join(first))._tag, "Failure");
        const late = yield* retirement.close.pipe(Effect.forkChild);
        yield* Deferred.succeed(exited, undefined);
        assert.isUndefined(
          late.pollUnsafe(),
          "physical exit cannot finish pending scope finalizers",
        );
        assert.equal(releases, 0);
        yield* Deferred.succeed(finishScope, undefined);
        yield* Fiber.join(late);
        yield* retirement.close;
        assert.equal(closes, 1);
        assert.equal(releases, 1);
      }),
  );

  it.effect(
    "retries only captured exit observation after a recoverable failure without closing twice",
    () =>
      Effect.gen(function* () {
        let closes = 0;
        let observations = 0;
        let releases = 0;
        const retirement = yield* makeCodexProducerRetirement(
          Effect.sync(() => {
            closes++;
          }),
          Effect.sync(() => {
            releases++;
          }),
        );
        retirement.captureProcessExit(
          Effect.suspend(() => {
            observations++;
            return observations === 1
              ? Effect.fail(
                  new CodexErrors.CodexAppServerTransportError({
                    operation: "read-process-exit-status",
                    cause: "Synthetic recoverable observation failure",
                  }),
                )
              : Effect.void;
          }),
        );
        const first = yield* retirement.processExit!.pipe(Effect.result);
        assert.equal(first._tag, "Failure");
        assert.equal(closes, 0);
        yield* retirement.close;
        yield* retirement.close;
        assert.equal(observations, 2);
        assert.equal(closes, 1);
        assert.equal(releases, 1);
      }),
  );

  it.effect("does not mistake completed finalizers for physical exit", () =>
    Effect.gen(function* () {
      const finalized = yield* Deferred.make<void>();
      const exited = yield* Deferred.make<void>();
      const retirement = yield* makeCodexProducerRetirement(
        Deferred.succeed(finalized, undefined).pipe(Effect.asVoid),
      );
      retirement.captureProcessExit(Deferred.await(exited));
      const pending = yield* retirement.close.pipe(Effect.forkChild);
      yield* Deferred.await(finalized);
      assert.isUndefined(pending.pollUnsafe());
      yield* TestClock.adjust("30 seconds");
      assert.isUndefined(pending.pollUnsafe());
      yield* Deferred.succeed(exited, undefined);
      yield* Fiber.join(pending);
    }),
  );
});

describe("captured native thread retirement", () => {
  it.effect("settles a transfer only after exact native closure cleanup", () =>
    Effect.gen(function* () {
      const state = makeCodexThreadRetirements<object>();
      const producer = {};
      const { nativeThreadId } = binding;
      const cleanupStarted = yield* Deferred.make<void>();
      const cleanupFinished = yield* Deferred.make<void>();
      yield* state.trackIdleUnsubscribe(producer, nativeThreadId, binding, Effect.void);
      const request = yield* state.begin({
        producer,
        binding,
        processExit: undefined,
        dispatch: Effect.die("transfer must join the original unsubscribe"),
      });
      const waiting = yield* request!.wait.pipe(Effect.forkChild);
      const cleanup = yield* state
        .observeClosed(producer, nativeThreadId, (owned) =>
          owned
            ? Deferred.succeed(cleanupStarted, undefined).pipe(
                Effect.andThen(Deferred.await(cleanupFinished)),
              )
            : Effect.die("the original close has a retained observer"),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(cleanupStarted);
      assert.isUndefined(waiting.pollUnsafe());
      yield* Deferred.succeed(cleanupFinished, undefined);
      assert.isTrue(yield* Fiber.join(cleanup));
      assert.deepEqual(yield* Fiber.join(waiting), { binding, evidence: "thread_closed" });
    }),
  );

  it.effect.each([false, true])(
    "joins the exact idle unsubscribe with closure already observed=%s",
    (closedBeforeRetirement) =>
      Effect.gen(function* () {
        const state = makeCodexThreadRetirements<object>();
        const producer = {};
        const { nativeThreadId } = binding;
        assert.isTrue(
          yield* state.trackIdleUnsubscribe(producer, nativeThreadId, binding, Effect.void),
        );
        if (closedBeforeRetirement) yield* state.observeClosed(producer, nativeThreadId);
        assert.isTrue(state.canCaptureWriterRetirement(producer, binding, false));
        assert.isFalse(state.canCaptureWriterRetirement({}, binding, false));
        assert.isFalse(
          state.canCaptureWriterRetirement(
            producer,
            { ...binding, runtimeGeneration: "stale" },
            false,
          ),
        );
        const request = yield* state.begin({
          producer,
          binding,
          processExit: undefined,
          dispatch: Effect.die("idle retirement must join the original unsubscribe"),
        });
        assert.isDefined(request);
        const waiting = yield* request!.wait.pipe(Effect.forkChild);
        if (!closedBeforeRetirement) {
          yield* state.observeClosed({}, nativeThreadId);
          yield* state.observeClosed(producer, "sibling-thread");
          yield* TestClock.adjust("10 seconds");
          assert.isUndefined(waiting.pollUnsafe());
          yield* state.observeClosed(producer, nativeThreadId);
        }
        assert.deepEqual(yield* Fiber.join(waiting), { binding, evidence: "thread_closed" });
      }),
  );

  it.effect.each([false, true])(
    "dispatches one actual retirement after a matched idle rejection (already joined=%s)",
    (joined) =>
      Effect.gen(function* () {
        const state = makeCodexThreadRetirements<object>();
        const producer = {};
        const { nativeThreadId } = binding;
        const started = yield* Deferred.make<void>();
        const reject = yield* Deferred.make<void>();
        const dispatched = yield* Deferred.make<void>();
        let sends = 0;
        const idle = yield* state
          .trackIdleUnsubscribe(
            producer,
            nativeThreadId,
            binding,
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(reject)),
              Effect.andThen(Effect.fail(unsubscribeRejection(-32600))),
            ),
          )
          .pipe(Effect.exit, Effect.forkChild);
        yield* Deferred.await(started);
        const finishIdle = Effect.gen(function* () {
          yield* Deferred.succeed(reject, undefined);
          assert.equal((yield* Fiber.join(idle))._tag, "Failure");
        });
        if (!joined) yield* finishIdle;
        const input = {
          producer,
          binding,
          processExit: undefined,
          dispatch: Effect.sync(() => sends++).pipe(
            Effect.andThen(Deferred.succeed(dispatched, undefined)),
            Effect.as("thread" as const),
          ),
        };
        const request = yield* state.begin(input);
        if (joined) {
          assert.equal(sends, 0);
          yield* finishIdle;
        }
        yield* Deferred.await(dispatched);
        assert.equal(yield* state.begin(input), request);
        assert.isFalse(
          yield* state.trackIdleUnsubscribe(
            producer,
            nativeThreadId,
            binding,
            Effect.die("retirement owns the next unsubscribe"),
          ),
        );
        yield* state.observeClosed(producer, nativeThreadId);
        assert.equal((yield* request!.wait).evidence, "thread_closed");
        assert.equal(sends, 1);
      }),
  );

  it.effect.each(unresolvedUnsubscribeOutcomes)(
    "retains idle ownership after $label",
    ({ outcome }) =>
      Effect.gen(function* () {
        const state = makeCodexThreadRetirements<object>();
        const producer = {};
        const { nativeThreadId } = binding;
        yield* state
          .trackIdleUnsubscribe(producer, nativeThreadId, binding, outcome)
          .pipe(Effect.exit);
        let sends = 0;
        const send = Effect.sync(() => sends++);
        assert.isFalse(yield* state.trackIdleUnsubscribe(producer, nativeThreadId, binding, send));
        const request = yield* state.begin({
          producer,
          binding,
          processExit: undefined,
          dispatch: send.pipe(Effect.as("thread" as const)),
        });
        const waiting = yield* request!.wait.pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        assert.isUndefined(waiting.pollUnsafe());
        assert.equal(sends, 0);
        yield* state.observeClosed(producer, nativeThreadId);
        assert.equal((yield* Fiber.join(waiting)).evidence, "thread_closed");
      }),
  );

  it.effect("does not reuse an idle close for a different binding on the same producer", () =>
    Effect.gen(function* () {
      const state = makeCodexThreadRetirements<object>();
      const producer = {};
      const { nativeThreadId } = binding;
      yield* state.trackIdleUnsubscribe(
        producer,
        nativeThreadId,
        {
          ...binding,
          providerThreadId: ProviderThreadId.make("other-provider-thread"),
        },
        Effect.void,
      );
      assert.isFalse(state.canCaptureWriterRetirement(producer, binding, false));
      const request = yield* state.begin({
        producer,
        binding,
        processExit: undefined,
        dispatch: Effect.succeed("thread" as const),
      });
      const waiting = yield* request!.wait.pipe(Effect.forkChild);
      yield* state.observeClosed(producer, nativeThreadId);
      yield* TestClock.adjust("10 seconds");
      assert.isUndefined(waiting.pollUnsafe());
      yield* Fiber.interrupt(waiting);
    }),
  );

  it.effect("requires a fresh close after native resume of a previously closed binding", () =>
    Effect.gen(function* () {
      const state = makeCodexThreadRetirements<object>();
      const producer = {};
      const { nativeThreadId } = binding;
      const dispatched = yield* Deferred.make<void>();
      yield* state.trackIdleUnsubscribe(producer, nativeThreadId, binding, Effect.void);
      yield* state.observeClosed(producer, nativeThreadId);
      yield* state.trackReload(producer, nativeThreadId, Effect.void);
      assert.isFalse(state.canCaptureWriterRetirement(producer, binding, false));
      const request = yield* state.begin({
        producer,
        binding,
        processExit: undefined,
        dispatch: Deferred.succeed(dispatched, undefined).pipe(Effect.as("thread" as const)),
      });
      const waiting = yield* request!.wait.pipe(Effect.forkChild);
      yield* Deferred.await(dispatched);
      assert.isUndefined(waiting.pollUnsafe());
      yield* state.observeClosed(producer, nativeThreadId);
      assert.equal((yield* Fiber.join(waiting)).evidence, "thread_closed");
    }),
  );

  it.effect("a late close crossing native reload cannot retire the new live load", () =>
    Effect.gen(function* () {
      const state = makeCodexThreadRetirements<object>();
      const producer = {};
      const { nativeThreadId } = binding;
      const dispatched = yield* Deferred.make<void>();
      const exited = yield* Deferred.make<void>();
      yield* state.trackIdleUnsubscribe(producer, nativeThreadId, binding, Effect.void);
      yield* state.trackReload(producer, nativeThreadId, Effect.void);
      const request = yield* state.begin({
        producer,
        binding,
        processExit: Deferred.await(exited),
        dispatch: Deferred.succeed(dispatched, undefined).pipe(Effect.as("thread" as const)),
      });
      const waiting = yield* request!.wait.pipe(Effect.forkChild);
      yield* Deferred.await(dispatched);
      assert.isFalse(yield* state.observeClosed(producer, nativeThreadId));
      yield* TestClock.adjust("10 seconds");
      assert.isUndefined(waiting.pollUnsafe());
      yield* Deferred.succeed(exited, undefined);
      assert.equal((yield* Fiber.join(waiting)).evidence, "producer_exited");
    }),
  );

  it.effect.each([false, true])(
    "accepts an exact archive only with its acknowledgement and root event (event first=%s)",
    (eventFirst) =>
      Effect.gen(function* () {
        const state = makeCodexThreadRetirements<object>();
        const producer = {};
        const { nativeThreadId } = binding;
        const started = yield* Deferred.make<void>();
        const ack = yield* Deferred.make<void>();
        const archived = yield* state
          .trackIdleArchive(
            producer,
            nativeThreadId,
            binding,
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(ack))),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const notify = state.observeArchived(producer, nativeThreadId);
        const acknowledge = Deferred.succeed(ack, undefined).pipe(
          Effect.andThen(Fiber.join(archived)),
        );
        yield* eventFirst ? notify : acknowledge;
        const dispatched = yield* Deferred.make<void>();
        const request = yield* state.begin({
          producer,
          binding,
          processExit: undefined,
          dispatch: Deferred.succeed(dispatched, undefined).pipe(Effect.as("thread" as const)),
        });
        yield* Deferred.await(dispatched);
        const waiting = yield* request!.wait.pipe(Effect.forkChild);
        yield* state.observeArchived({}, nativeThreadId);
        yield* state.observeArchived(producer, "sibling-thread");
        yield* TestClock.adjust("1 second");
        assert.isUndefined(waiting.pollUnsafe());
        yield* eventFirst ? acknowledge : notify;
        assert.deepEqual(yield* Fiber.join(waiting), { binding, evidence: "thread_closed" });
      }),
  );

  it.effect("accepts a later exact archive after a matched archive error and reload", () =>
    Effect.gen(function* () {
      const state = makeCodexThreadRetirements<object>();
      const producer = {};
      const { nativeThreadId } = binding;
      const rejection = CodexErrors.CodexAppServerRequestError.fromProtocolError(
        { code: -32603, message: "Synthetic archive failure" },
        "thread/archive",
        "idle-archive",
      );
      assert.equal(
        (yield* state
          .trackIdleArchive(producer, nativeThreadId, binding, Effect.fail(rejection))
          .pipe(Effect.exit))._tag,
        "Failure",
      );
      yield* state.trackReload(producer, nativeThreadId, Effect.void);
      assert.isTrue(yield* state.trackIdleArchive(producer, nativeThreadId, binding, Effect.void));
      yield* state.observeArchived(producer, nativeThreadId);
      assert.isFalse(
        yield* state.trackIdleUnsubscribe(producer, nativeThreadId, binding, Effect.void),
      );
      const retirement = yield* state.begin({
        producer,
        binding,
        processExit: undefined,
        dispatch: Effect.die("the current archive already retired this writer"),
      });
      assert.deepEqual(yield* retirement!.wait, { binding, evidence: "thread_closed" });
    }),
  );

  it.effect("preserves verified archive evidence while a fallback unsubscribe is pending", () =>
    Effect.gen(function* () {
      const state = makeCodexThreadRetirements<object>();
      const producer = {};
      const { nativeThreadId } = binding;
      yield* state.trackIdleArchive(producer, nativeThreadId, binding, Effect.void);
      yield* state.trackIdleUnsubscribe(producer, nativeThreadId, binding, Effect.void);
      const request = yield* state.begin({
        producer,
        binding,
        processExit: undefined,
        dispatch: Effect.die("fallback unsubscribe already issued"),
      });
      yield* state.observeArchived(producer, nativeThreadId);
      assert.deepEqual(yield* request!.wait, { binding, evidence: "thread_closed" });
    }),
  );

  it.effect("does not send an idle unsubscribe after exact archive proof", () =>
    Effect.gen(function* () {
      const state = makeCodexThreadRetirements<object>();
      const producer = {};
      const { nativeThreadId } = binding;
      yield* state.trackIdleArchive(producer, nativeThreadId, binding, Effect.void);
      yield* state.observeArchived(producer, nativeThreadId);
      assert.isFalse(
        yield* state.trackIdleUnsubscribe(
          producer,
          nativeThreadId,
          binding,
          Effect.die("archive already retired this load"),
        ),
      );
    }),
  );

  it.effect.each([false, true])(
    "requires current load evidence after reload (old archive was proven=%s)",
    (proven) =>
      Effect.gen(function* () {
        const state = makeCodexThreadRetirements<object>();
        const producer = {};
        const { nativeThreadId } = binding;
        yield* state.trackIdleArchive(producer, nativeThreadId, binding, Effect.void);
        if (proven) yield* state.observeArchived(producer, nativeThreadId);
        yield* state.trackReload(producer, nativeThreadId, Effect.void);
        if (!proven) {
          yield* state.trackIdleArchive(producer, nativeThreadId, binding, Effect.void);
          yield* state.observeArchived(producer, nativeThreadId);
        }
        const dispatched = yield* Deferred.make<void>();
        const request = yield* state.begin({
          producer,
          binding,
          processExit: undefined,
          dispatch: Deferred.succeed(dispatched, undefined).pipe(Effect.as("thread" as const)),
        });
        yield* Deferred.await(dispatched);
        const waiting = yield* request!.wait.pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        assert.isUndefined(waiting.pollUnsafe());
        yield* state.observeClosed(producer, nativeThreadId);
        assert.deepEqual(yield* Fiber.join(waiting), { binding, evidence: "thread_closed" });
      }),
  );

  it.effect(
    "an archive notification after an ambiguous archive request cannot retire the load",
    () =>
      Effect.gen(function* () {
        const state = makeCodexThreadRetirements<object>();
        const producer = {};
        const { nativeThreadId } = binding;
        yield* state
          .trackIdleArchive(producer, nativeThreadId, binding, Effect.interrupt)
          .pipe(Effect.exit);
        yield* state.observeArchived(producer, nativeThreadId);
        const exited = yield* Deferred.make<void>();
        const request = yield* state.begin({
          producer,
          binding,
          processExit: Deferred.await(exited),
          dispatch: Effect.succeed("thread" as const),
        });
        const waiting = yield* request!.wait.pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        assert.isUndefined(waiting.pollUnsafe());
        yield* Deferred.succeed(exited, undefined);
        assert.deepEqual(yield* Fiber.join(waiting), { binding, evidence: "producer_exited" });
      }),
  );

  it.effect("retains matching closure and never redispatches a duplicate unsubscribe", () =>
    Effect.gen(function* () {
      const state = makeCodexThreadRetirements<object>();
      const producer = {};
      const sent = yield* Deferred.make<void>();
      let sends = 0;
      const input = {
        producer,
        binding,
        processExit: undefined,
        dispatch: Effect.gen(function* () {
          sends++;
          yield* Deferred.succeed(sent, undefined);
          return "thread" as const;
        }),
      };
      const request = yield* state.begin(input);
      assert.isDefined(request);
      yield* Deferred.await(sent);
      yield* state.observeClosed(producer, binding.nativeThreadId);
      const duplicate = yield* state.begin(input);
      assert.equal(duplicate, request);
      const receipt = yield* duplicate!.wait;
      assert.deepEqual(receipt, { binding, evidence: "thread_closed" });
      assert.equal(sends, 1);
      assert.isTrue(state.owns(producer, binding.nativeThreadId));
    }),
  );

  it.effect(
    "notLoaded ACK, wrong thread, stale producer and cancelled callers cannot release a transfer",
    () =>
      Effect.gen(function* () {
        const state = makeCodexThreadRetirements<object>();
        const producer = {};
        const acknowledged = yield* Deferred.make<void>();
        const request = yield* state.begin({
          producer,
          binding,
          processExit: undefined,
          dispatch: Deferred.succeed(acknowledged, undefined).pipe(Effect.as("thread" as const)),
        });
        yield* Deferred.await(acknowledged);
        const first = yield* request!.wait.pipe(Effect.forkChild);
        yield* state.observeClosed({}, binding.nativeThreadId);
        yield* state.observeClosed(producer, "wrong-thread");
        assert.isUndefined(first.pollUnsafe());
        yield* Fiber.interrupt(first);
        const duplicate = yield* state.begin({
          producer,
          binding,
          processExit: undefined,
          dispatch: Effect.die("must not redispatch"),
        });
        const late = yield* duplicate!.wait.pipe(Effect.forkChild);
        yield* TestClock.adjust("30 seconds");
        assert.isUndefined(late.pollUnsafe());
        yield* state.observeClosed(producer, binding.nativeThreadId);
        assert.equal((yield* Fiber.join(late)).evidence, "thread_closed");
      }),
  );

  it.effect(
    "allows a later exact observer to recover process-exit proof without another detach",
    () =>
      Effect.gen(function* () {
        const state = makeCodexThreadRetirements<object>();
        const observed = yield* Deferred.make<void>();
        let observations = 0;
        let sends = 0;
        const request = yield* state.begin({
          producer: {},
          binding,
          dispatch: Effect.sync(() => {
            sends++;
            return "producer" as const;
          }),
          processExit: Effect.suspend(() => {
            observations++;
            return observations === 1
              ? Deferred.succeed(observed, undefined).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new CodexErrors.CodexAppServerTransportError({
                        operation: "read-process-exit-status",
                        cause: "synthetic",
                      }),
                    ),
                  ),
                )
              : Effect.void;
          }),
        });
        yield* Deferred.await(observed);
        const receipt = yield* request!.wait;
        assert.deepEqual(receipt, { binding, evidence: "producer_exited" });
        assert.equal(sends, 1);
        assert.equal(observations, 2);
      }),
  );

  it.effect("separates identical native IDs on different producer generations", () =>
    Effect.gen(function* () {
      const state = makeCodexThreadRetirements<object>();
      const oldProducer = {};
      const newProducer = {};
      const old = yield* state.begin({
        producer: oldProducer,
        binding,
        processExit: undefined,
        dispatch: Effect.succeed("thread" as const),
      });
      const next = yield* state.begin({
        producer: newProducer,
        binding: { ...binding, runtimeGeneration: "next" },
        processExit: undefined,
        dispatch: Effect.succeed("thread" as const),
      });
      const waiting = yield* next!.wait.pipe(Effect.forkChild);
      yield* state.observeClosed(oldProducer, binding.nativeThreadId);
      assert.equal((yield* old!.wait).binding.runtimeGeneration, binding.runtimeGeneration);
      assert.isUndefined(waiting.pollUnsafe());
      yield* state.observeClosed(newProducer, binding.nativeThreadId);
      assert.equal((yield* Fiber.join(waiting)).binding.runtimeGeneration, "next");
    }),
  );

  it.effect("exclusive producer retirement requires physical exit despite a thread closure", () =>
    Effect.gen(function* () {
      const state = makeCodexThreadRetirements<object>();
      const producer = {};
      const exited = yield* Deferred.make<void>();
      const request = yield* state.begin({
        producer,
        binding,
        processExit: Deferred.await(exited),
        dispatch: Effect.succeed("producer" as const),
      });
      const waiting = yield* request!.wait.pipe(Effect.forkChild);
      yield* state.observeClosed(producer, binding.nativeThreadId);
      assert.isUndefined(waiting.pollUnsafe());
      yield* Deferred.succeed(exited, undefined);
      assert.deepEqual(yield* Fiber.join(waiting), { binding, evidence: "producer_exited" });
    }),
  );
});

describe("native producer ownership", () => {
  it.effect.each(["exclusive", "sibling", "active", "goal", "terminal", "unknown"] as const)(
    "permits producer retirement only with complete exclusive evidence (%s)",
    (kind) =>
      Effect.gen(function* () {
        const result = yield* codexProducerOwnershipIsExclusive({
          nativeThreadId: binding.nativeThreadId,
          request: (method) => {
            if (kind === "unknown")
              return Effect.fail(
                CodexErrors.CodexAppServerRequestError.invalidRequest("unsupported"),
              );
            if (method === "thread/loaded/list")
              return Effect.succeed({
                data:
                  kind === "sibling"
                    ? [binding.nativeThreadId, "sibling"]
                    : [binding.nativeThreadId],
              });
            if (method === "thread/read")
              return Effect.succeed({
                thread: {
                  id: binding.nativeThreadId,
                  status: { type: kind === "active" ? "active" : "idle" },
                },
              });
            if (method === "thread/goal/get")
              return Effect.succeed({
                goal:
                  kind === "goal" ? { threadId: binding.nativeThreadId, status: "active" } : null,
              });
            if (method === "thread/backgroundTerminals/list")
              return Effect.succeed({ data: kind === "terminal" ? [{}] : [], nextCursor: null });
            return Effect.die(`Unexpected native request ${method}`);
          },
        });
        assert.equal(result, kind === "exclusive");
      }),
  );
});
