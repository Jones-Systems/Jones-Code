/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderThreadId,
  ContextTransferId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Handoff from "../../orchestration-v2/ContextHandoffService.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { historicalMessage } from "@t3tools/provider-core/server/handoffBudget";
import * as Forwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as Changes from "./DependencyChanges.ts";
import * as Reactor from "./DependencyReactor.ts";
import * as Watch from "./RequestWatch.ts";
import { makeDependencyStore } from "./DependencyStore.ts";
import { DependencyWakeCommit } from "./DependencyCommit.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { layerMcpServerConfig } from "../mcp/mcpServerConfig.testkit.ts";
import { notification } from "./Wake.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { makeDatabaseFile, makeSqlFault } from "../testing/SqlFaults.testkit.ts";
import * as Fixture from "../startRefusal/integration.testkit.ts";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

const layer = Fixture.runtime.pipe(
  Layer.provideMerge(Changes.layer),
  Layer.provideMerge(
    Handoff.layer.pipe(Layer.provide([layerIdAllocatorWithRandom, layerMcpServerConfig])),
  ),
);
const peerReactor = Reactor.layer.pipe(
  Layer.provideMerge(Watch.layer),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(Layer.mock(Forwarding.PeerForwarding)({})),
  Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
);
const prepare = Effect.gen(function* () {
  const f = yield* Fixture.seed;
  const sql = yield* SqlClient.SqlClient;
  const store = makeDependencyStore(sql, makeJonesTablePresence(sql));
  yield* f.sink.write({
    events: [
      yield* f.event({
        type: "run.updated",
        threadId: f.threadId,
        runId: f.run.id,
        payload: { ...f.run, status: "completed" },
      }),
    ],
  });
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* store.prepare({
        dependencyId: "peer",
        operationId: "operation:peer",
        waiterThreadId: f.threadId,
        waiterRunId: f.parent.id,
        targetEnvironmentId: "remote",
        targetThreadId: f.threadId,
        targetLabel: "Peer result",
        scope: {
          environmentId: EnvironmentId.make("local"),
          requestNamespace: "peer",
          thread: {
            threadId: f.threadId,
            providerSessionId: "fixture",
            providerInstanceId: f.run.providerInstanceId,
          },
        },
        forwardedRequestKey: "peer",
        requestDigest: "peer",
        waiterGeneration: 0,
      });
      yield* store.resolve("peer", 0, "fulfilled", "PEER_HISTORY_MARKER");
    }),
  );
  const dispatch = (generation: number, key: string) =>
    Effect.gen(function* () {
      const dependency = (yield* store.get("peer"))!;
      const note = notification(dependency);
      const messageId = MessageId.make(`message:peer:${key}`);
      yield* f.orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`dispatch:peer:${key}`),
          threadId: f.threadId,
          messageId,
          text: note.detail ?? note.summary,
          notification: note,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.provideService(DependencyWakeCommit, {
            dependencyId: "peer",
            generation,
            waiterThreadId: f.threadId,
            messageId,
          }),
        );
      return (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.find(
        (r) => r.userMessageId === messageId,
      )!;
    });
  const run = yield* dispatch(0, "refused");
  return { ...f, sql, store, dispatch, run };
});

it.effect(
  "real provider-control refusal atomically holds a peer wake and accepted start drives exactly one successor through the reactor",
  () =>
    Effect.gen(function* () {
      const f = yield* prepare;
      yield* f.startRun(f.run.id).pipe(Effect.result);
      assert.equal((yield* f.store.get("peer"))?.wakeHold, "held");
      assert.equal((yield* f.store.duties(f.threadId)).outgoing, 1);
      assert.lengthOf(yield* f.sql`SELECT * FROM jones_peer_wake_bindings`, 1);
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const refused = (yield* f.orchestrator.getThreadProjection(f.threadId)).turnItems.find(
        (item) => item.runId === f.run.id && item.type === "notification",
      );
      assert.isDefined(refused);
      assert.equal(historicalMessage(refused!), null);
      const retry = yield* projectionStore.getTurnStartHistory(f.threadId);
      assert.isFalse(JSON.stringify(retry).includes("PEER_HISTORY_MARKER"));
      const snapshot = yield* f.orchestrator.getThreadProjection(f.threadId);
      const handoff = yield* Handoff.ContextHandoffServiceV2;
      for (const strategy of ["delta_since_target_last_seen", "full_thread_summary"] as const) {
        const assembled = yield* handoff.prepareProviderHandoff({
          threadId: f.threadId,
          targetRunId: f.run.id,
          transferId: ContextTransferId.make(`transfer:${strategy}`),
          fromProviderThreadIds: snapshot.providerThreads.map((t) => t.id),
          toProviderThreadId: ProviderThreadId.make("provider:successor"),
          fromProviderInstanceId: f.run.providerInstanceId,
          toProviderInstanceId: ProviderInstanceId.make("codex"),
          coveredRunOrdinals: { from: 1, to: f.run.ordinal },
          strategy,
          items: snapshot.turnItems,
          runs: snapshot.runs,
          createdAt: f.run.requestedAt,
        });
        assert.isFalse(JSON.stringify(assembled).includes("PEER_HISTORY_MARKER"));
      }
      const before = snapshot.runs.length;
      yield* Effect.gen(function* () {
        yield* (yield* Reactor.DependencyReactor).start();
        assert.equal((yield* f.orchestrator.getThreadProjection(f.threadId)).runs.length, before);
        const changes = yield* Changes.DependencyChanges;
        const updates = yield* changes.subscribe;
        yield* changes.publish({ sequence: yield* f.store.sequence, threadIds: [f.threadId] });
        yield* f.sink.write({
          events: [
            yield* f.event({
              type: "thread.unarchived",
              threadId: f.threadId,
              payload: snapshot.thread,
            }),
            yield* f.event({
              type: "thread.unsettled",
              threadId: f.threadId,
              payload: snapshot.thread,
            }),
            yield* f.event({
              type: "run.updated",
              threadId: f.threadId,
              runId: f.run.id,
              payload: { ...f.run, status: "failed" },
            }),
          ],
        });
        const gate = yield* Fixture.Gate;
        gate.allow = false;
        yield* f.witness("peer-blocked");
        yield* Stream.fromSubscription(updates).pipe(
          Stream.mapEffect(() => f.store.get("peer")),
          Stream.filter((d) => d?.wakeHold === "held"),
          Stream.take(1),
          Stream.runDrain,
        );
        assert.equal(gate.calls, 1);
        assert.equal(
          (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.length,
          before + 1,
        );
        gate.allow = true;
        yield* changes.publish({ sequence: yield* f.store.sequence, threadIds: [f.threadId] });
        assert.equal((yield* f.store.get("peer"))?.wakeHold, "held");
        const blocked = (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.find(
          (r) => r.userMessageId === MessageId.make("message:witness:peer-blocked"),
        )!;
        yield* f.sink.write({
          events: [
            yield* f.event({
              type: "run.updated",
              threadId: f.threadId,
              runId: blocked.id,
              payload: { ...blocked, status: "completed" },
            }),
          ],
        });
        const event = yield* f.witness("peer-release");
        yield* Stream.fromSubscription(updates).pipe(
          Stream.mapEffect(() => f.store.get("peer")),
          Stream.filter((d) => d?.state === "delivered"),
          Stream.take(1),
          Stream.runDrain,
        );
        const current = (yield* f.store.get("peer"))!;
        assert.equal(current.generation, 1);
        assert.equal(current.wakeHold, "consumed");
        const projection = yield* f.orchestrator.getThreadProjection(f.threadId);
        const successor = projection.messages.find((m) => m.id === current.wakeMessageId)!;
        assert.equal(successor.notification?.detail?.match(/PEER_HISTORY_MARKER/g)?.length, 1);
        yield* f.sink.write({
          events: [
            {
              ...event.event,
              id: (yield* f.event({
                type: "run.updated",
                threadId: f.threadId,
                runId: f.run.id,
                payload: f.run,
              })).id,
            },
          ],
        });
        assert.equal(
          (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.length,
          projection.runs.length,
        );
        const witnessRun = projection.runs.find((r) => r.id === event.event.runId)!;
        yield* f.sink.write({
          events: [
            yield* f.event({
              type: "run.updated",
              threadId: f.threadId,
              runId: witnessRun.id,
              payload: { ...witnessRun, status: "completed" },
            }),
          ],
        });
        const successorRun = projection.runs.find((r) => r.id === successor.runId)!;
        if (
          (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.find(
            (r) => r.id === successorRun.id,
          )?.status === "queued"
        )
          yield* f.orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("promote:peer"),
            threadId: f.threadId,
          });
        yield* f.startRun(successorRun.id).pipe(Effect.result);
        assert.equal((yield* f.store.get("peer"))?.wakeHold, "held");
        assert.equal((yield* f.store.get("peer"))?.generation, 2);
        const recoveredHistory = yield* projectionStore.getTurnStartHistory(f.threadId);
        assert.isFalse(JSON.stringify(recoveredHistory).includes("PEER_HISTORY_MARKER"));
        const reRefused = yield* f.orchestrator.getThreadProjection(f.threadId);
        assert.equal(
          reRefused.turnItems.filter(
            (i) => i.runId === successorRun.id && i.type === "notification",
          ).length,
          1,
        );
        yield* f.sink.write({
          events: [
            {
              ...event.event,
              id: (yield* f.event({
                type: "run.updated",
                threadId: f.threadId,
                runId: f.run.id,
                payload: f.run,
              })).id,
            },
          ],
        });
        assert.equal((yield* f.store.get("peer"))?.wakeHold, "held");
        assert.equal((yield* f.store.get("peer"))?.generation, 2);
      }).pipe(Effect.provide(peerReactor));
    }).pipe(Effect.provide(layer)),
);

/** Waits until the peer answer has been sent to the waiting thread again. */
const delivered = Effect.fnUntraced(function* (
  f: Pick<Effect.Success<typeof prepare>, "threadId" | "store">,
) {
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.stream({ threadId: f.threadId }).pipe(
    Stream.mapEffect(() => f.store.get("peer")),
    Stream.filter((dependency) => dependency?.state === "delivered"),
    Stream.take(1),
    Stream.runDrain,
    Effect.timeout("12 seconds"),
  );
  const dependency = (yield* f.store.get("peer"))!;
  assert.equal(dependency.wakeHold, "consumed");
  assert.equal(dependency.generation, 1);
});

it.live("an unreadable gate keeps a refused peer wake armed and then delivers it once", () =>
  Effect.gen(function* () {
    const database = yield* makeDatabaseFile();
    const fault = yield* makeSqlFault(Fixture.isGateRead);
    const { control, layer } = yield* Fixture.makeControl;
    yield* Effect.gen(function* () {
      const f = yield* prepare;
      yield* f.startRun(f.run.id).pipe(Effect.result);
      assert.equal((yield* f.store.get("peer"))?.wakeHold, "held");
      control.held = false;
      yield* (yield* Reactor.DependencyReactor).start();
      fault.state.remaining = 1;
      yield* f.witness("only");
      yield* delivered(f);
      assert.equal(fault.state.remaining, 0);
    }).pipe(
      Effect.provide(
        peerReactor.pipe(
          Layer.provideMerge(Fixture.runtimeWithGates(database(), layer)),
          Layer.provideMerge(Changes.layer),
          Layer.provide(fault.layer),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a peer wake armed just before a crash is delivered by the next server", () =>
  Effect.gen(function* () {
    const database = yield* makeDatabaseFile();
    const { control, layer } = yield* Fixture.makeControl;
    const threadId = yield* Effect.gen(function* () {
      // No reactor runs here, so the accepted start commits and nothing consumes it.
      const f = yield* prepare;
      yield* f.startRun(f.run.id).pipe(Effect.result);
      assert.equal((yield* f.store.get("peer"))?.wakeHold, "held");
      yield* f.witness("before-crash");
      assert.equal((yield* f.store.get("peer"))?.wakeHold, "armed");
      return f.threadId;
    }).pipe(Effect.provide(Fixture.runtimeCrashingBeforeRelease(database(), layer)));
    control.held = false;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = makeDependencyStore(sql, makeJonesTablePresence(sql));
      yield* (yield* Reactor.DependencyReactor).start();
      yield* delivered({ threadId, store });
    }).pipe(
      Effect.provide(
        peerReactor.pipe(
          Layer.provideMerge(Fixture.runtimeWithGates(database(), layer)),
          Layer.provideMerge(Changes.layer),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
