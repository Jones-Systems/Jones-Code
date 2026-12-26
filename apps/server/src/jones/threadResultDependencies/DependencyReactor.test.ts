/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- Check the server composition without starting a runtime.
import * as NodeFS from "node:fs";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Queue from "effect/Queue";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Statement from "effect/sql/Statement";
import { ServerActivation } from "../../serverActivation.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { unusedCorePorts } from "../testing/UnusedCorePorts.testkit.ts";
import * as Forwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { DependencyWakeCommit } from "./DependencyCommit.ts";
import * as Changes from "./DependencyChanges.ts";
import * as Reactor from "./DependencyReactor.ts";
import * as Watch from "./RequestWatch.ts";
import { makeCommit } from "./Transactions.ts";
import * as Fixture from "./testkit.ts";

const DAY_MS = 24 * 60 * 60 * 1_000;
const linkEnding = (expiresAt: number): PeerLink => ({
  environmentId: EnvironmentId.make("peer"),
  label: "Peer",
  urls: ["https://peer.test"],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe(0),
  expiresAt: DateTime.makeUnsafe(expiresAt),
  lastReachedAt: null,
  lastError: null,
});
const storedLink = (current: () => PeerLink | undefined) =>
  Layer.mock(PeerLinks.PeerLinks)({
    get: () => Effect.sync(() => Option.fromUndefinedOr(current())),
    currentGeneration: () =>
      Effect.sync(() => Option.map(Option.fromUndefinedOr(current()), ({ label }) => label)),
  });

// Exercise the real follower, SQL facts and EventSink. The peer transport and
// provider-launch boundary are ports; neither launches a process in this test.
const ports = (
  f: Effect.Success<typeof Fixture.seed>,
  acquisition?: Orchestrator.OrchestratorV2Shape["acquireDomainEvents"],
  link: () => PeerLink | undefined = () => undefined,
) => {
  let wakeOrdinal = 1;
  const orchestrator = Layer.mock(Orchestrator.OrchestratorV2)({
    ...unusedCorePorts(),
    getThreadRecords: (threadId, fields, filter) =>
      f.projection
        .getThreadRecords(threadId, fields, filter)
        .pipe(
          Effect.mapError(
            (cause) => new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
          ),
        ),
    getThreadEventSequence: (threadId) =>
      f.sink
        .latestSequence({ threadId })
        .pipe(
          Effect.mapError(
            (cause) => new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
          ),
        ),
    streamStoredEventsFrom: (input) =>
      f.sink
        .stream(input)
        .pipe(
          Stream.mapError(
            (cause) => new Orchestrator.OrchestratorDomainEventStreamError({ cause }),
          ),
        ),
    acquireDomainEvents:
      acquisition ??
      f.sink.latestSequence().pipe(
        Effect.map((afterSequence) =>
          f.sink.stream({ afterSequence }).pipe(
            Stream.map((stored) => stored.event),
            Stream.mapError(
              (cause) => new Orchestrator.OrchestratorDomainEventStreamError({ cause }),
            ),
          ),
        ),
        Effect.mapError((cause) => new Orchestrator.OrchestratorDomainEventStreamError({ cause })),
      ),
    streamDomainEvents: f.sink.stream({ afterSequence: 0 }).pipe(
      Stream.map((stored) => stored.event),
      Stream.mapError((cause) => new Orchestrator.OrchestratorDomainEventStreamError({ cause })),
    ),
    restartContinuationPending: () => Effect.succeed(false),
    awaitRestartContinuation: () => Effect.void,
    delegatedTaskResultPending: () => Effect.succeed(false),
    recoveredQuestionPending: () => Effect.succeed(false),
    finalizeDelegatedTask: () => Effect.void,
    dispatch: (command) =>
      Effect.gen(function* () {
        if (command.type !== "message.dispatch" || command.notification === undefined)
          return yield* Effect.die("Unexpected reactor dispatch");
        const wake = yield* DependencyWakeCommit;
        const run = f.run(
          `processing:${command.messageId}`,
          command.threadId,
          "queued",
          ++wakeOrdinal,
        );
        const message = {
          ...f.message(command.messageId, run),
          text: command.text,
          notification: command.notification,
        };
        const committed = yield* f.sink.commitCommand({
          commandId: command.commandId,
          commandType: command.type,
          threadId: command.threadId,
          acceptedAt: Fixture.time,
          // Production spreads the optional wake the same way.
          ...(wake === undefined ? {} : { dependencyWake: wake }),
          events: [
            f.event({
              type: "run.created",
              threadId: command.threadId,
              runId: run.id,
              payload: run,
            }),
            f.event({
              type: "message.updated",
              threadId: command.threadId,
              runId: run.id,
              payload: message,
            }),
          ],
          effects: [],
        });
        return { sequence: committed.receipt.resultSequence, storedEvents: committed.storedEvents };
      }).pipe(
        Effect.mapError(
          (cause) =>
            new Orchestrator.OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      ),
  });
  return Layer.merge(orchestrator, storedLink(link));
};
const prepare = (f: Effect.Success<typeof Fixture.seed>) =>
  f.sql.withTransaction(
    f.store.prepare({
      dependencyId: "recovered-remote",
      operationId: "original-operation",
      waiterThreadId: f.waiter.id,
      waiterRunId: f.waiterRun.id,
      targetEnvironmentId: "peer",
      targetThreadId: f.receiver.id,
      targetLabel: "Remote receiver",
      forwardedRequestKey: "fwd:original-key",
      requestDigest: "original-digest",
      waiterGeneration: 0,
      scope: {
        environmentId: EnvironmentId.make("local"),
        requestNamespace: "original-namespace",
        thread: {
          threadId: f.waiter.id,
          providerSessionId: "original-session",
          providerInstanceId: f.waiter.providerInstanceId,
        },
      },
    }),
  );

it("server composition retains the automatic result-dependency worker", () => {
  const source = NodeFS.readFileSync(new URL("../../server.ts", import.meta.url), "utf8");
  // Worker lifecycle tests cannot detect a sync that drops its production registration.
  assert.match(source, /^\s+DependencyReactor\.layerWorker,\s*$/m);
});

it.effect(
  "server worker waits for recovery activation, delivers saved replies and follows new answers",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const changes = yield* Changes.DependencyChanges;
      const commit = makeCommit(f.sql, f.store, changes);
      const saved = yield* Effect.forEach(["first", "second", "third"], (key) => f.send(key));
      const pending = yield* f.send("pending");
      yield* prepare(f);
      for (const request of saved.slice(0, 2))
        yield* commit(
          f.store.answer(
            f.receiver.id,
            request.requestId,
            "fulfilled",
            `Saved answer: ${request.requestId}`,
            f.receiverRun.id,
          ),
        );
      const subscription = yield* changes.subscribe;
      const activation = yield* Deferred.make<void>();
      let peerObservations = 0;
      const worker = Reactor.layerWorker.pipe(
        Layer.provide(Layer.succeed(ServerActivation, Deferred.await(activation))),
        Layer.provide(Watch.layer),
        Layer.provide(ports(f)),
        Layer.provide(
          Layer.mock(Forwarding.PeerForwarding)({
            call: (_scope, tool) =>
              Effect.sync(() => {
                assert.equal(tool.name, "t3_thread_request_observe");
                peerObservations++;
                return answered;
              }),
          }),
        ),
        Layer.provide(NodeCrypto.layer),
      );
      const awaitDelivered = (count: number) =>
        Stream.fromSubscription(subscription).pipe(
          Stream.mapEffect(() => f.store.dependencies(f.waiter.id)),
          Stream.filter(
            (dependencies) =>
              dependencies.filter((dependency) => dependency.state === "delivered").length ===
              count,
          ),
          Stream.runHead,
        );
      const finishWakeRuns = Effect.gen(function* () {
        const records = yield* f.projection.getThreadRecords(f.waiter.id, ["runs"]);
        yield* f.sink.write({
          events: records.runs
            .filter((run) => run.status === "queued")
            .map((run) =>
              f.event({
                type: "run.updated",
                threadId: run.threadId,
                runId: run.id,
                payload: { ...run, status: "completed", completedAt: Fixture.time },
              }),
            ),
        });
      });
      yield* Effect.gen(function* () {
        // Route acquisition must finish while recovery still holds activation.
        // No wake may be admitted for recovery to cancel in this interval.
        yield* commit(
          f.store.answer(
            f.receiver.id,
            saved[2]!.requestId,
            "fulfilled",
            "Answer saved during recovery",
            f.receiverRun.id,
          ),
        );
        yield* f.sink.write({
          events: [
            f.event({
              type: "run.updated",
              threadId: f.waiter.id,
              runId: f.waiterRun.id,
              payload: f.waiterRun,
            }),
          ],
        });
        yield* TestClock.adjust("1 second");
        assert.deepEqual(
          (yield* f.store.dependencies(f.waiter.id)).map((dependency) => dependency.state).sort(),
          ["awaiting", "resolved", "resolved", "resolved", "sending"],
        );
        assert.equal(peerObservations, 0);
        assert.isEmpty((yield* f.projection.getThreadRecords(f.waiter.id, ["messages"])).messages);
        assert.lengthOf(
          (yield* f.projection.getThreadShell(f.waiter.id))?.pendingBackgroundTasks ?? [],
          5,
        );
        yield* Deferred.succeed(activation, undefined);
        yield* awaitDelivered(4);
        assert.equal(peerObservations, 1);
        assert.equal((yield* f.store.get("recovered-remote"))?.result, "Done");
        assert.equal((yield* f.store.get("dependency:pending"))?.state, "awaiting");
        // Shells show background waits after the reply-processing runs finish.
        yield* finishWakeRuns;
        const waiting = yield* f.projection.getThreadShell(f.waiter.id);
        assert.lengthOf(waiting?.pendingBackgroundTasks ?? [], 1);
        assert.equal(
          waiting?.pendingBackgroundTasks?.[0]?.taskId,
          "jones-dependency:dependency:pending",
        );
        yield* commit(
          f.store.answer(
            f.receiver.id,
            pending.requestId,
            "fulfilled",
            "Answer received after startup",
            f.receiverRun.id,
          ),
        );
        yield* awaitDelivered(5);
        yield* finishWakeRuns;
        assert.deepEqual(
          (yield* f.projection.getThreadShell(f.waiter.id))?.pendingBackgroundTasks,
          [],
        );
      }).pipe(Effect.provide(worker));
      // A new worker acquisition recovers the same durable store after shutdown.
      yield* TestClock.adjust("1 second").pipe(Effect.provide(worker));
      const dependencies = yield* f.store.dependencies(f.waiter.id);
      const messages = (yield* f.projection.getThreadRecords(f.waiter.id, ["messages"])).messages;
      assert.lengthOf(messages, 5);
      assert.equal(new Set(dependencies.map((dependency) => dependency.wakeMessageId)).size, 5);
      for (const dependency of dependencies) {
        assert.equal(dependency.state, "delivered");
        const message = messages.find((message) => message.id === dependency.wakeMessageId);
        assert.include(message?.text ?? "", dependency.result!);
      }
    }).pipe(Effect.provide(Fixture.layer)),
);

it.effect(
  "restart reconciles only by observation; revoked authority yields one unknown wake and no remote cancellation",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const changes = yield* Changes.DependencyChanges;
      yield* prepare(f);
      const subscription = yield* changes.subscribe;
      const calls: string[] = [];
      const peer = Layer.mock(Forwarding.PeerForwarding)({
        call: (scope, tool, _environmentId, input) =>
          Effect.suspend(() => {
            calls.push(tool.name);
            assert.equal(scope.requestNamespace, "original-namespace");
            assert.deepEqual<unknown>(input, {
              operationId: "original-operation",
              fence: true,
              timeoutMs: 50_000,
            });
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "capability_denied", message: "Link revoked" }),
            );
          }),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* Reactor.DependencyReactor;
        yield* reactor.start();
        const delivered = yield* Stream.fromSubscription(subscription).pipe(
          Stream.mapEffect(() => f.store.get("recovered-remote")),
          Stream.filter((dependency) => dependency?.state === "delivered"),
          Stream.runHead,
        );
        assert.isTrue(Option.isSome(delivered));
        assert.deepEqual(calls, ["t3_thread_request_observe"]);
        const dependency = (yield* f.store.get("recovered-remote"))!;
        // Delivery is committed before change publication. Reconciliation may
        // interrupt the completed follower before its dispatch port returns.
        const messages = (yield* f.projection.getThreadRecords(f.waiter.id, ["messages"])).messages;
        assert.lengthOf(messages, 1);
        assert.equal(messages[0]?.id, dependency.wakeMessageId);
        assert.equal(messages[0]?.notification?.source.kind, "background_task");
        assert.equal(messages[0]?.notification?.outcome, "unknown");
        assert.include(messages[0]?.notification?.detail, "Remote work may continue");
        assert.equal(dependency.outcome, "unknown");
        assert.equal(dependency.forwardedRequestKey, "fwd:original-key");
        assert.equal((yield* f.store.duties(f.waiter.id)).outgoing, 1); // Result processing is still queued.
      }).pipe(
        Effect.provide(
          Reactor.layer.pipe(
            Layer.provide(Watch.layer),
            Layer.provide(ports(f, undefined, () => linkEnding(30 * DAY_MS))),
            Layer.provide(peer),
            Layer.provide(NodeCrypto.layer),
          ),
        ),
      );
    }).pipe(Effect.provide(Fixture.layer)),
);

it.effect(
  "temporary unreachability stays a visible duty and local release never calls remote Stop",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const changes = yield* Changes.DependencyChanges;
      yield* prepare(f);
      const subscription = yield* changes.subscribe;
      const calls: string[] = [];
      const peer = Layer.mock(Forwarding.PeerForwarding)({
        call: (_scope, tool) =>
          Effect.suspend(() => {
            calls.push(tool.name);
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "orchestration_error", message: "Unreachable" }),
            );
          }),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* Reactor.DependencyReactor;
        yield* reactor.start();
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.mapEffect(() => f.store.get("recovered-remote")),
          Stream.filter((dependency) => dependency?.observation === "unreachable"),
          Stream.runHead,
        );
        assert.equal((yield* f.store.duties(f.waiter.id)).outgoing, 1);
        assert.deepEqual(
          (yield* f.projection.getThreadRecords(f.waiter.id, ["messages"])).messages,
          [],
        );
        yield* makeCommit(
          f.sql,
          f.store,
          changes,
        )(f.store.release(f.waiter.id, "recovered-remote"));
        assert.equal((yield* f.store.get("recovered-remote"))?.state, "released");
        assert.isTrue(calls.every((tool) => tool === "t3_thread_request_observe"));
      }).pipe(
        Effect.provide(
          Reactor.layer.pipe(
            Layer.provide(Watch.layer),
            Layer.provide(ports(f)),
            Layer.provide(peer),
            Layer.provide(NodeCrypto.layer),
          ),
        ),
      );
    }).pipe(Effect.provide(Fixture.layer)),
);

it.effect(
  "captures the committed start cursor and catches a real event before stream admission",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const before = yield* f.sink.latestSequence();
      const gate = yield* Deferred.make<void>();
      const finalized = yield* Queue.unbounded<typeof f.waiter.id>();
      const cursors: unknown[] = [];
      const observed = Layer.effect(
        Orchestrator.OrchestratorV2,
        Effect.gen(function* () {
          const original = yield* Orchestrator.OrchestratorV2;
          return {
            ...original,
            acquireDomainEvents: f.sink.latestSequence().pipe(
              Effect.map((afterSequence) => {
                cursors.push({ afterSequence });
                return Stream.unwrap(
                  Deferred.await(gate).pipe(
                    Effect.as(
                      f.sink.stream({ afterSequence }).pipe(
                        Stream.map((stored) => stored.event),
                        Stream.mapError(
                          (cause) => new Orchestrator.OrchestratorDomainEventStreamError({ cause }),
                        ),
                      ),
                    ),
                  ),
                );
              }),
              Effect.mapError(
                (cause) => new Orchestrator.OrchestratorDomainEventStreamError({ cause }),
              ),
            ),
            finalizeDelegatedTask: (id: typeof f.waiter.id) =>
              Queue.offer(finalized, id).pipe(Effect.asVoid),
          };
        }),
      ).pipe(Layer.provideMerge(ports(f)));
      yield* Effect.gen(function* () {
        const reactor = yield* Reactor.DependencyReactor;
        yield* reactor.start();
        assert.deepEqual(cursors, [{ afterSequence: before }]);
        yield* f.sink.write({
          events: [
            f.event({
              type: "run.updated",
              threadId: f.waiter.id,
              runId: f.waiterRun.id,
              payload: f.waiterRun,
            }),
          ],
        });
        assert.equal(yield* Queue.size(finalized), 0); // Actual source is still held at its admission gate.
        yield* Deferred.succeed(gate, undefined);
        assert.equal(yield* Queue.take(finalized), f.waiter.id);
      }).pipe(
        Effect.provide(
          Reactor.layer.pipe(
            Layer.provide(Watch.layer),
            Layer.provide(observed),
            Layer.provide(
              Layer.mock(Forwarding.PeerForwarding)({
                call: () => Effect.die("Local event must not call a peer"),
              }),
            ),
            Layer.provide(NodeCrypto.layer),
          ),
        ),
      );
    }).pipe(Effect.provide(Fixture.layer)),
);

it.effect("failed baseline acquisition refuses startup before admitting subscribers", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    const changes = yield* Changes.DependencyChanges;
    const failure = new Orchestrator.OrchestratorDomainEventStreamError({
      cause: "synthetic baseline read failure",
    });
    let subscriptions = 0;
    const observedChanges = Layer.succeed(Changes.DependencyChanges, {
      ...changes,
      subscribe: changes.subscribe.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            subscriptions++;
          }),
        ),
      ),
    });
    const result = yield* Effect.void.pipe(
      Effect.provide(
        Reactor.layerWorker.pipe(
          Layer.provide(Layer.succeed(ServerActivation, Effect.never)),
          Layer.provide(Watch.layer),
          Layer.provide(ports(f, Effect.fail(failure))),
          Layer.provide(observedChanges),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            Layer.mock(Forwarding.PeerForwarding)({
              call: () => Effect.die("Failed acquisition must not admit a follower"),
            }),
          ),
        ),
      ),
      Effect.result,
    );
    assert.equal(result._tag, "Failure");
    if (result._tag === "Failure") assert.strictEqual(result.failure, failure);
    assert.equal(subscriptions, 0);
  }).pipe(Effect.provide(Fixture.layer)),
);

it.effect("the acquired domain consumer drains when its owning startup scope closes", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    const entered = yield* Deferred.make<void>();
    const withheld = yield* Deferred.make<void>();
    let acquisitions = 0;
    let drained = false;
    const acquisition = Effect.sync(() => {
      acquisitions++;
    }).pipe(
      Effect.andThen(f.sink.latestSequence()),
      Effect.map((afterSequence) =>
        Stream.unwrap(
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(withheld)),
            Effect.as(
              f.sink.stream({ afterSequence }).pipe(
                Stream.map((stored) => stored.event),
                Stream.mapError(
                  (cause) => new Orchestrator.OrchestratorDomainEventStreamError({ cause }),
                ),
              ),
            ),
          ),
        ).pipe(
          Stream.ensuring(
            Effect.sync(() => {
              drained = true;
            }),
          ),
        ),
      ),
      Effect.mapError((cause) => new Orchestrator.OrchestratorDomainEventStreamError({ cause })),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const reactor = yield* Reactor.DependencyReactor;
        yield* reactor.start();
        yield* Deferred.await(entered);
        assert.equal(acquisitions, 1);
        assert.isFalse(drained);
      }),
    ).pipe(
      Effect.provide(
        Reactor.layer.pipe(
          Layer.provide(Watch.layer),
          Layer.provide(ports(f, acquisition)),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            Layer.mock(Forwarding.PeerForwarding)({
              call: () => Effect.die("This local subscription must not call a peer"),
            }),
          ),
        ),
      ),
    );
    assert.isTrue(drained);
  }).pipe(Effect.provide(Fixture.layer)),
);

// Let ready fibers and in-memory SQL settle without advancing the virtual clock.
const settle = Effect.forEach(Array.from({ length: 300 }), () => Effect.yieldNow, {
  discard: true,
});
const answered = {
  token: "done",
  state: "answered",
  request: null,
  admissionId: null,
  observation: "receiver_working",
  outcome: "fulfilled",
  result: "Done",
} as never;

it.effect.each([
  { next: "linking again", state: "delivered", outcome: "fulfilled", text: "Done" },
  { next: "forgetting the link", state: "delivered", outcome: "unknown", text: "may continue" },
] as const)("an expired link keeps its wait until $next", ({ next, state, outcome, text }) =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    yield* prepare(f);
    const messages = f.projection
      .getThreadRecords(f.waiter.id, ["messages"])
      .pipe(Effect.map((records) => records.messages));
    let link: PeerLink | undefined = linkEnding(0);
    let calls = 0;
    // What a call over the stored link meets: PeerLinks refuses an expired or missing one here.
    const peer = Layer.mock(Forwarding.PeerForwarding)({
      call: () =>
        Effect.gen(function* () {
          calls++;
          const now = yield* DateTime.now;
          if (link !== undefined && DateTime.isGreaterThan(link.expiresAt, now)) return answered;
          return yield* new OrchestratorMcpFailure(
            link === undefined
              ? { code: "invalid_request", message: "Not linked" }
              : { code: "capability_denied", message: "The link to Peer expired." },
          );
        }),
    });
    yield* Effect.gen(function* () {
      const reactor = yield* Reactor.DependencyReactor;
      yield* reactor.start();
      yield* settle;
      assert.equal((yield* f.store.get("recovered-remote"))?.observation, "unreachable");
      for (let minute = 0; minute < 10; minute++) {
        yield* TestClock.adjust("1 minute");
        yield* settle;
      }
      // Paced like any unreachable computer, with the wait still owed and the agent not woken.
      assert.isAtMost(calls, 16);
      assert.equal((yield* f.store.get("recovered-remote"))?.state, "sending");
      assert.equal((yield* f.store.duties(f.waiter.id)).outgoing, 1);
      assert.isEmpty(yield* messages);

      link = next === "linking again" ? linkEnding(30 * DAY_MS) : undefined;
      yield* TestClock.adjust("1 minute");
      yield* settle;
      const dependency = yield* f.store.get("recovered-remote");
      assert.equal(dependency?.state, state);
      assert.equal(dependency?.outcome, outcome);
      const delivered = yield* messages;
      assert.lengthOf(delivered, 1);
      assert.include(delivered[0]?.text, text);
    }).pipe(
      Effect.provide(
        Reactor.layer.pipe(
          Layer.provide(Watch.layer),
          Layer.provide(ports(f, undefined, () => link)),
          Layer.provide(peer),
          Layer.provide(NodeCrypto.layer),
        ),
      ),
    );
  }).pipe(Effect.provide(Fixture.layer)),
);

it.effect.each([
  { left: "5 minutes", ends: 5 * 60_000, state: "sending" },
  { left: "over 5 minutes", ends: 5 * 60_000 + 1, state: "delivered" },
] as const)(
  "a refusal by the other computer with $left left on the link leaves the wait $state",
  ({ ends, state }) =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      yield* prepare(f);
      yield* Effect.gen(function* () {
        const reactor = yield* Reactor.DependencyReactor;
        yield* reactor.start();
        yield* settle;
        assert.equal((yield* f.store.get("recovered-remote"))?.state, state);
      }).pipe(
        Effect.provide(
          Reactor.layer.pipe(
            Layer.provide(Watch.layer),
            Layer.provide(ports(f, undefined, () => linkEnding(ends))),
            Layer.provide(
              Layer.mock(Forwarding.PeerForwarding)({
                call: () =>
                  Effect.fail(
                    new OrchestratorMcpFailure({
                      code: "capability_denied",
                      message: "The linked environment no longer accepts this link.",
                    }),
                  ),
              }),
            ),
            Layer.provide(NodeCrypto.layer),
          ),
        ),
      );
    }).pipe(Effect.provide(Fixture.layer)),
);

it.effect.each([
  ["renewed", linkEnding(60_000), linkEnding(30 * DAY_MS)],
  ["replaced", linkEnding(30 * DAY_MS), { ...linkEnding(30 * DAY_MS), label: "Linked again" }],
] as const)("a refusal of a link %s while it was on its way ends no wait", ([, before, after]) =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    yield* prepare(f);
    let link: PeerLink = before;
    const peer = Layer.mock(Forwarding.PeerForwarding)({
      call: () =>
        Effect.suspend(() => {
          if (link === after) return Effect.succeed(answered);
          link = after;
          return Effect.fail(
            new OrchestratorMcpFailure({ code: "capability_denied", message: "Link refused." }),
          );
        }),
    });
    yield* Effect.gen(function* () {
      const reactor = yield* Reactor.DependencyReactor;
      yield* reactor.start();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      yield* settle;
      const dependency = yield* f.store.get("recovered-remote");
      assert.equal(dependency?.outcome, "fulfilled");
      assert.equal(dependency?.result, "Done");
    }).pipe(
      Effect.provide(
        Reactor.layer.pipe(
          Layer.provide(Watch.layer),
          Layer.provide(ports(f, undefined, () => link)),
          Layer.provide(peer),
          Layer.provide(NodeCrypto.layer),
        ),
      ),
    );
  }).pipe(Effect.provide(Fixture.layer)),
);

it.effect("paces a peer failure that carries no delay of its own with local backoff", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    yield* prepare(f);
    let calls = 0;
    const peer = Layer.mock(Forwarding.PeerForwarding)({
      call: () =>
        Effect.suspend(() => {
          calls++;
          return Effect.fail(
            new OrchestratorMcpFailure({ code: "provider_unavailable", message: "Down" }),
          );
        }),
    });
    yield* Effect.gen(function* () {
      const reactor = yield* Reactor.DependencyReactor;
      yield* reactor.start();
      yield* settle;
      assert.equal(calls, 1);
      yield* TestClock.adjust(999);
      yield* settle;
      assert.equal(calls, 1);
      yield* TestClock.adjust(1);
      yield* settle;
      assert.equal(calls, 2);
      yield* TestClock.adjust(1_999);
      yield* settle;
      assert.equal(calls, 2);
      yield* TestClock.adjust(1);
      yield* settle;
      assert.equal(calls, 3);
    }).pipe(
      Effect.provide(
        Reactor.layer.pipe(
          Layer.provide(Watch.layer),
          Layer.provide(ports(f)),
          Layer.provide(peer),
          Layer.provide(NodeCrypto.layer),
        ),
      ),
    );
  }).pipe(Effect.provide(Fixture.layer)),
);

it.effect("a follower that fails unexpectedly retries instead of waiting for another change", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    const changes = yield* Changes.DependencyChanges;
    yield* prepare(f);
    const subscription = yield* changes.subscribe;
    let calls = 0;
    const peer = Layer.mock(Forwarding.PeerForwarding)({
      call: () =>
        Effect.suspend(() => {
          calls++;
          return calls === 1 ? Effect.die("Synthetic follower defect") : Effect.succeed(answered);
        }),
    });
    yield* Effect.gen(function* () {
      const reactor = yield* Reactor.DependencyReactor;
      yield* reactor.start();
      yield* settle;
      assert.equal(calls, 1);
      yield* TestClock.adjust(1_000);
      const delivered = yield* Stream.fromSubscription(subscription).pipe(
        Stream.mapEffect(() => f.store.get("recovered-remote")),
        Stream.filter((dependency) => dependency?.state === "delivered"),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(delivered));
      assert.equal(calls, 2);
    }).pipe(
      Effect.provide(
        Reactor.layer.pipe(
          Layer.provide(Watch.layer),
          Layer.provide(ports(f)),
          Layer.provide(peer),
          Layer.provide(NodeCrypto.layer),
        ),
      ),
    );
  }).pipe(Effect.provide(Fixture.layer)),
);

it.effect.each(["startup", "change"] as const)(
  "an answered request wakes its waiter once after failed %s reads and no later event",
  (trigger) =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      // Answered without a published change, so only the reactor's own retry can find it.
      const answer = (request: Effect.Success<ReturnType<typeof f.send>>) =>
        f.sql.withTransaction(
          f.store.answer(
            f.receiver.id,
            request.requestId,
            "fulfilled",
            "Approved",
            f.receiverRun.id,
          ),
        );
      const messages = f.projection
        .getThreadRecords(f.waiter.id, ["messages"])
        .pipe(Effect.map((records) => records.messages));
      let failing = true;
      let failedReads = 0;
      const failDependencyReads: Statement.Transformer = (statement, make) =>
        Effect.sync(() => {
          const query = statement.compile()[0];
          const isDependencyRead =
            /^SELECT d\.\*(?:, h\.state AS wake_hold_state)?\s+FROM jones_thread_result_dependencies d\b/.test(
              query,
            ) && query.includes("EXISTS (SELECT 1 FROM orchestration_v2_projection_threads");
          if (!failing || !isDependencyRead) return statement;
          failedReads++;
          return make`SELECT * FROM unavailable_dependencies`;
        });
      yield* Effect.gen(function* () {
        const reactor = yield* Reactor.DependencyReactor;
        if (trigger === "startup") yield* answer(yield* f.send("saved"));
        else failing = false;
        yield* reactor
          .start()
          .pipe(Effect.provideService(Statement.CurrentTransformer, failDependencyReads));
        yield* settle;
        if (trigger === "change") {
          failing = true;
          yield* answer(yield* f.send("saved"));
          yield* settle;
        }
        assert.equal(failedReads, 1);
        yield* TestClock.adjust(1_000);
        yield* settle;
        assert.equal(failedReads, 2);
        failing = false;
        yield* TestClock.adjust(1_999);
        yield* settle;
        assert.isEmpty(yield* messages);
        yield* TestClock.adjust(1);
        yield* settle;
        const dependency = yield* f.store.get("dependency:saved");
        assert.equal(dependency?.state, "delivered");
        assert.deepEqual(
          (yield* messages).map((message) => message.id),
          [dependency?.wakeMessageId],
        );
        yield* TestClock.adjust("10 minutes");
        yield* settle;
        assert.lengthOf(yield* messages, 1);
      }).pipe(
        Effect.provide(
          Reactor.layer.pipe(
            Layer.provide(Watch.layer),
            Layer.provide(ports(f)),
            Layer.provide(NodeCrypto.layer),
            Layer.provide(
              Layer.mock(Forwarding.PeerForwarding)({
                call: () => Effect.die("A local request must not call a peer"),
              }),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(Fixture.layer)),
);

it.effect("a domain-event subscriber that stops is reacquired after a delay", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    const reacquired = yield* Deferred.make<void>();
    let acquisitions = 0;
    const acquisition: Orchestrator.OrchestratorV2Shape["acquireDomainEvents"] = Effect.suspend(
      () => {
        acquisitions++;
        if (acquisitions === 1)
          return Effect.succeed(
            Stream.fail(
              new Orchestrator.OrchestratorDomainEventStreamError({
                cause: "synthetic stream loss",
              }),
            ),
          );
        return Deferred.succeed(reacquired, undefined).pipe(Effect.as(Stream.never));
      },
    );
    yield* Effect.gen(function* () {
      const reactor = yield* Reactor.DependencyReactor;
      yield* reactor.start();
      yield* settle;
      assert.equal(acquisitions, 1);
      yield* TestClock.adjust(999);
      yield* settle;
      assert.equal(acquisitions, 1);
      yield* TestClock.adjust(1);
      yield* Deferred.await(reacquired);
      assert.equal(acquisitions, 2);
    }).pipe(
      Effect.provide(
        Reactor.layer.pipe(
          Layer.provide(Watch.layer),
          Layer.provide(ports(f, acquisition)),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            Layer.mock(Forwarding.PeerForwarding)({
              call: () => Effect.die("No dependency is open in this test"),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(Fixture.layer)),
);

it.effect("retention runs again while the reactor stays started", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    yield* Effect.gen(function* () {
      const reactor = yield* Reactor.DependencyReactor;
      yield* reactor.start(); // The startup pass finds nothing to retire.
      yield* prepare(f);
      yield* f.sql.withTransaction(f.store.release(f.waiter.id, "recovered-remote"));
      // Older than the replay window, so the next pass may retire it.
      yield* f.sql`UPDATE jones_thread_result_dependencies SET changed_sequence = -5000
        WHERE dependency_id = 'recovered-remote'`;
      yield* TestClock.adjust(60 * 60 * 1_000 - 1);
      yield* settle;
      assert.equal((yield* f.store.get("recovered-remote"))?.state, "released");
      yield* TestClock.adjust(1);
      yield* settle;
      assert.isUndefined(yield* f.store.get("recovered-remote"));
    }).pipe(
      Effect.provide(
        Reactor.layer.pipe(
          Layer.provide(Watch.layer),
          Layer.provide(ports(f)),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            Layer.mock(Forwarding.PeerForwarding)({
              call: () => Effect.die("A released dependency must not call a peer"),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(Fixture.layer)),
);

it.effect(
  "tells a waiter once that its request is held for approval, then still delivers the result",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      yield* prepare(f);
      let approved = false;
      const held = {
        token: "held",
        state: "pending",
        request: null,
        admissionId: "admission:held",
        observation: "admission_held",
        outcome: null,
        result: null,
      } as never;
      const peer = Layer.mock(Forwarding.PeerForwarding)({
        call: (_scope, _tool, _environmentId, input) =>
          Effect.suspend(() =>
            approved
              ? Effect.succeed(answered)
              : // The peer holds an unchanged observation for the requested wait.
                (input as { afterToken?: string }).afterToken === "held"
                ? Effect.sleep(50_000).pipe(Effect.as(held))
                : Effect.succeed(held),
          ),
      });
      const notices = Effect.gen(function* () {
        const { messages } = yield* f.projection.getThreadRecords(f.waiter.id, ["messages"]);
        return messages.filter((message) => message.id.startsWith("message:dependency-held:"));
      });
      yield* Effect.gen(function* () {
        const reactor = yield* Reactor.DependencyReactor;
        yield* reactor.start();
        yield* settle;
        yield* TestClock.adjust("4 minutes");
        yield* settle;
        assert.isEmpty(yield* notices);
        yield* TestClock.adjust("2 minutes");
        yield* settle;
        const [notice] = yield* notices;
        assert.include(notice?.text ?? "", "has not been delivered");
        assert.include(notice?.text ?? "", "Do not send it again");
        assert.include(
          notice?.text ?? "",
          "t3_thread_dependency_release for dependency recovered-remote",
        );
        assert.equal(
          notice?.notification?.summary,
          "Request to Remote receiver is held for approval",
        );
        // The waiter is still waiting, and a longer hold says nothing more.
        assert.notEqual((yield* f.store.get("recovered-remote"))?.state, "delivered");
        yield* TestClock.adjust("30 minutes");
        yield* settle;
        assert.lengthOf(yield* notices, 1);
        approved = true;
        yield* TestClock.adjust("1 minute");
        yield* settle;
        assert.equal((yield* f.store.get("recovered-remote"))?.result, "Done");
      }).pipe(
        Effect.provide(
          Reactor.layer.pipe(
            Layer.provide(Watch.layer),
            Layer.provide(ports(f)),
            Layer.provide(peer),
            Layer.provide(NodeCrypto.layer),
          ),
        ),
      );
    }).pipe(Effect.provide(Fixture.layer)),
);
