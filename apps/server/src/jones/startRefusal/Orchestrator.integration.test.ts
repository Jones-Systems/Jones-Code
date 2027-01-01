/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { useReplayWorkspaceCopies } from "../orchestration/replayWorkspace.testkit.ts";
import * as Deferred from "effect/Deferred";
import * as Fixture from "./integration.testkit.ts";
import { historicalMessage } from "@t3tools/provider-core/server/handoffBudget";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Outbox from "../../orchestration-v2/EffectOutbox.ts";

useReplayWorkspaceCopies();

// The shared fixture captures layerMemory during import. Use the page copy only in this suite.
vi.mock(import("../../persistence/Sqlite.ts"), async (importOriginal) => {
  const original = await importOriginal();
  const { copyReplayDatabase } = await import("../orchestration/replayDatabase.testkit.ts");
  return {
    ...original,
    layerMemory: copyReplayDatabase(original.layerMemory, original.layerFromPath),
  };
});

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

it.effect("retains a completed child's claim when its admitted delivery is control-held", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    yield* f.refuse;
    const after = yield* f.orchestrator.getThreadProjection(f.threadId);
    const delivery = after.runs.find((run) => run.id === f.parent.id)!.delegatedCompletion!
      .delivery;
    assert.isNotNull(delivery);
    assert.equal(delivery!.generation, f.delivery.generation + 1);
    assert.equal(after.subagents[0]!.completionDelivery!.state, "claimed");
  }).pipe(Effect.provide(Fixture.runtime)),
);

import {
  CommandId,
  MessageId,
  NodeId,
  ProviderTurnId,
  RunId,
  RunAttemptId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as ThreadDispatch from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as Store from "./Store.ts";
import { makeDatabaseFile, makeSqlFault } from "../testing/SqlFaults.testkit.ts";
import { ScopedTaskStop } from "../remoteDelegation/StopScope.ts";
import { pruneEventLogLikeUpstream } from "../persistence/prunedEventLog.testkit.ts";
import * as Layer from "effect/Layer";
import * as Continuations from "@t3tools/provider-core/server/ProviderContinuationRequests";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Registry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Replay from "../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationService from "../../orchestration-v2/ProviderContinuationService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

const offerKey = (request: Continuations.ProviderContinuationRequest) => ({
  threadId: request.threadId,
  providerThreadId: request.providerThreadId,
  parentRunId: request.delegatedCompletion?.parentRunId,
  generation: request.delegatedCompletion?.generation,
  messageId: request.delegatedCompletion?.messageId,
});

const layerNoRestarts = Layer.mock(Outbox.EffectOutboxV2)({
  awaitRestartContinuations: () => Effect.void,
});

const consumeOffer = Effect.fnUntraced(function* (
  f: Effect.Success<typeof Fixture.seed>,
  request: Continuations.ProviderContinuationRequest,
) {
  const drained = yield* Deferred.make<void>();
  const pending: Array<Continuations.ProviderContinuationRequest> = [
    request,
    {
      threadId: request.threadId,
      providerThreadId: request.providerThreadId,
      driver: request.driver,
      detail: null,
      // A later request for the same thread runs behind this request's dispatch.
      dispatchIfCurrent: () => Deferred.succeed(drained, undefined).pipe(Effect.as(Option.none())),
    },
  ];
  let dispatches = 0;
  const requests = Layer.succeed(Continuations.ProviderContinuationRequests, {
    offer: () => Effect.die("The selected sibling delivery must not need a retry"),
    take: Effect.suspend(() => {
      const next = pending.shift();
      return next === undefined
        ? Effect.never
        : Effect.succeed({ request: next, release: () => {}, settle: () => {} });
    }),
  });
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadRecords: f.orchestrator.getThreadRecords,
    dispatch: (command) =>
      Effect.sync(() => dispatches++).pipe(Effect.andThen(f.orchestrator.dispatch(command))),
  });
  yield* Deferred.await(drained).pipe(
    Effect.provide(
      ProviderContinuationService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(requests, threads, layerIdAllocatorWithRandom, layerNoRestarts),
        ),
      ),
    ),
    Effect.scoped,
  );
  return dispatches;
});

it.effect(
  "does not reoffer an unchanged followup delivery when an acknowledged original is disposed without refusal services",
  () =>
    Effect.gen(function* () {
      const offers: Array<Continuations.ProviderContinuationRequest> = [];
      const providerStarts: Array<string> = [];
      const adapter = {
        instanceId: Fixture.selection.instanceId,
        driver: Fixture.driver,
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () =>
          Effect.sync(() => providerStarts.push("openSession")).pipe(
            Effect.andThen(Effect.die("Probe never starts a provider")),
          ),
      } as ProviderAdapter.ProviderAdapter["Service"];
      const runtime = Replay.layerWithRegistryAndServices(
        { name: "disposed-original-offer-probe" },
        Registry.layerFromAdapters([adapter]),
        {
          runEffectWorker: false,
          runContinuationWorker: false,
          continuationRequestsLayer: Layer.succeed(Continuations.ProviderContinuationRequests, {
            offer: (request) =>
              Effect.sync(() => {
                offers.push(request);
              }),
            take: Effect.never,
          }),
        },
      );
      yield* Effect.gen(function* () {
        assert.isTrue(Option.isNone(yield* Effect.serviceOption(Store.StartRefusals)));
        const f = yield* Fixture.seed;
        yield* resolveTask(f, "acknowledge", "offer-probe-original");
        yield* f.sink.write({
          events: [
            yield* f.event({
              type: "run.updated",
              threadId: f.threadId,
              runId: f.run.id,
              payload: { ...f.run, status: "completed", completedAt: yield* DateTime.now },
            }),
          ],
        });
        // Recovery joins terminal parent finalization; each dispatch below also awaits its offer callbacks.
        yield* f.orchestrator.recoverDelegatedTasks;
        const finalized = yield* f.orchestrator.getThreadProjection(f.threadId);
        assert.isNull(
          finalized.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery,
        );
        assert.equal(
          finalized.subagents.find((t) => t.id === f.taskId)!.completionDelivery!.state,
          "acknowledged",
        );
        const followupIds = [
          NodeId.make("task:offer-probe-completed"),
          NodeId.make("task:offer-probe-interrupted"),
        ];
        for (const [index, taskId] of followupIds.entries()) {
          yield* f.sink.write({
            events: [
              yield* f.event({
                type: "subagent.updated",
                threadId: f.threadId,
                runId: f.parent.id,
                payload: {
                  ...finalized.subagents[0]!,
                  id: taskId,
                  status: "running",
                  result: null,
                  completionWake: "always",
                  completionDelivery: { state: "pending", observedByRunId: null },
                },
              }),
            ],
          });
          yield* f.orchestrator.dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make(`offer-probe-followup:${index}`),
            parentThreadId: f.threadId,
            taskId,
            status: index === 0 ? "completed" : "interrupted",
            result: `Followup ${index}`,
            stoppedThere: "ran-out",
          });
        }
        const before = yield* f.orchestrator.getThreadProjection(f.threadId);
        const delivery = before.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!
          .delivery!;
        assert.deepEqual(delivery.taskIds, followupIds);
        assert.isFalse(before.messages.some((m) => m.id === delivery.messageId));
        const beforeKeys = offers.map(offerKey);
        const startCount = providerStarts.length;
        const receipt = yield* resolveTask(f, "dispose", "offer-probe-dispose-original");
        const after = yield* f.orchestrator.getThreadProjection(f.threadId);
        const appended = offers.slice(beforeKeys.length).map(offerKey);
        const unchanged = {
          delivery:
            JSON.stringify(
              after.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery,
            ) === JSON.stringify(delivery),
          messages: JSON.stringify(after.messages) === JSON.stringify(before.messages),
          notifications:
            JSON.stringify(after.turnItems.filter((i) => i.type === "notification")) ===
            JSON.stringify(before.turnItems.filter((i) => i.type === "notification")),
          runs: JSON.stringify(after.runs) === JSON.stringify(before.runs),
          attempts: JSON.stringify(after.attempts) === JSON.stringify(before.attempts),
          providerStarts: providerStarts.length === startCount,
        };
        assert.isTrue(Object.values(unchanged).every(Boolean));
        assert.equal(
          after.subagents.find((t) => t.id === f.taskId)!.completionDelivery!.state,
          "disposed",
        );
        for (const id of followupIds)
          assert.deepEqual(
            after.subagents.find((t) => t.id === id),
            before.subagents.find((t) => t.id === id),
          );
        for (const added of appended) assert.deepEqual(added, beforeKeys.at(-1));
        assert.lengthOf(providerStarts, 0);
        assert.isAbove(receipt.sequence, 0);
        assert.deepEqual(
          appended,
          [],
          "Unrelated original disposal must not reoffer the outstanding key",
        );
      }).pipe(Effect.provide(runtime));
    }),
);

const heldTasks = (count = 1) =>
  Effect.gen(function* () {
    const f = yield* Fixture.seedTasks(count);
    yield* f.refuse;
    const sql = yield* SqlClient.SqlClient;
    const read = sql<{
      state: string;
      generation: number;
      message_id: string;
      release_event_id: string | null;
    }>`
    SELECT state, generation, message_id, release_event_id FROM jones_start_refusal_holds ORDER BY generation`;
    return { ...f, sql, read };
  });
const held = heldTasks();
const witnessAfterRestart = Effect.fnUntraced(function* (f: Effect.Success<typeof Fixture.seed>) {
  const sink = yield* EventSink.EventSinkV2;
  const p = yield* f.orchestrator.getThreadProjection(f.threadId);
  const original = p.attempts.find((a) => a.id === f.run.activeAttemptId)!;
  const now = yield* DateTime.now;
  const run = {
    ...f.run,
    id: RunId.make("run:after-restart"),
    userMessageId: MessageId.make("message:after-restart"),
    activeAttemptId: RunAttemptId.make("attempt:after-restart"),
    ordinal: Math.max(...p.runs.map((r) => r.ordinal)) + 1,
    status: "running" as const,
    startedAt: now,
    completedAt: null,
  };
  const attempt = {
    ...original,
    id: run.activeAttemptId,
    runId: run.id,
    status: "running" as const,
    startedAt: now,
    completedAt: null,
  };
  yield* sink.write({
    events: [
      yield* f.event({ type: "run.created", threadId: f.threadId, runId: run.id, payload: run }),
      yield* f.event({
        type: "run-attempt.created",
        threadId: f.threadId,
        runId: run.id,
        payload: attempt,
      }),
    ],
  });
  yield* sink.write({
    events: [
      yield* f.event({
        type: "provider-turn.updated",
        threadId: f.threadId,
        runId: run.id,
        driver: Fixture.driver,
        payload: {
          id: ProviderTurnId.make("turn:after-restart"),
          providerThreadId: attempt.providerThreadId,
          nodeId: attempt.rootNodeId,
          runAttemptId: attempt.id,
          ordinal: Math.max(0, ...p.providerTurns.map((t) => t.ordinal)) + 1,
          status: "running",
          nativeTurnRef: {
            driver: Fixture.driver,
            nativeId: "native:after-restart",
            strength: "strong",
          },
          startedAt: now,
          completedAt: null,
        },
      }),
    ],
  });
});
const resolveTask = Effect.fnUntraced(function* (
  f: Effect.Success<typeof Fixture.seed>,
  action: "acknowledge" | "dispose",
  key: string,
) {
  return yield* f.orchestrator.dispatch(
    action === "acknowledge"
      ? {
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make(`ack:${key}`),
          parentThreadId: f.threadId,
          taskId: f.taskId,
          observedByRunId: f.parent.id,
        }
      : {
          type: "delegated_task.completion-delivery.dispose",
          commandId: CommandId.make(`dispose:${key}`),
          parentThreadId: f.threadId,
          taskId: f.taskId,
        },
  );
});

const startAtAdmission = Effect.fnUntraced(function* (f: Effect.Success<typeof Fixture.seed>) {
  const gate = yield* Fixture.StartingGate;
  const fiber = yield* f.startRun(f.run.id).pipe(Effect.result, Effect.forkChild);
  yield* Effect.raceFirst(
    Deferred.await(gate.entered),
    Fiber.join(fiber).pipe(
      Effect.flatMap((result) =>
        Effect.die(`Fixture start returned before control admission: ${JSON.stringify(result)}`),
      ),
    ),
  );
  const p = yield* f.orchestrator.getThreadProjection(f.threadId);
  assert.equal(p.runs.find((r) => r.id === f.run.id)!.status, "starting");
  assert.isFalse(yield* (yield* Store.StartRefusals).qualifies(f.threadId, f.run.id));
  return Deferred.succeed(gate.release, undefined).pipe(Effect.andThen(Fiber.join(fiber)));
});

it.effect("a superseded start claim cannot certify a held control refusal", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* Outbox.EffectOutboxV2;
    const finishAttempt = yield* startAtAdmission(f);
    const sequence = yield* f.sink.latestSequence({ threadId: f.threadId });
    const claim = (yield* outbox.listByThreadId(f.threadId)).find(
      (row) =>
        row.status === "running" &&
        row.request.type === "provider-turn.start" &&
        row.request.runId === f.run.id,
    )!;
    assert.isNotNull(claim.leaseOwner);

    // Change only the selected effect lease while the original control read is paused.
    const replacement = "start-refusal-replacement";
    const updatedAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { milliseconds: 1 }));
    const reassigned = yield* sql`UPDATE orchestration_v2_effect_outbox
      SET lease_owner = ${replacement}, attempt_count = attempt_count + 1, updated_at = ${updatedAt}
      WHERE effect_id = ${claim.id} AND status = 'running'
        AND lease_owner = ${claim.leaseOwner} AND attempt_count = ${claim.attemptCount}
      RETURNING effect_id`;
    assert.lengthOf(reassigned, 1);

    const result = yield* finishAttempt;
    assert.equal(yield* f.sink.latestSequence({ threadId: f.threadId }), sequence);
    const projection = yield* f.orchestrator.getThreadProjection(f.threadId);
    const run = projection.runs.find((row) => row.id === f.run.id)!;
    assert.equal(run.status, "starting");
    assert.equal(run.activeAttemptId, f.run.activeAttemptId);
    assert.equal(
      projection.attempts.find((row) => row.id === run.activeAttemptId)?.status,
      "pending",
    );
    const refusals = yield* Store.StartRefusals;
    const prefix = yield* refusals.readPrefix({
      threadId: f.threadId,
      runId: f.run.id,
      attemptId: run.activeAttemptId!,
    });
    assert.equal(prefix.state, "eligible");
    assert.lengthOf(yield* sql`SELECT 1 FROM jones_start_refusal_holds`, 0);
    const current = Option.getOrThrow(yield* outbox.get(claim.id));
    assert.equal(current.status, "running");
    assert.equal(current.leaseOwner, replacement);
    assert.equal(current.attemptCount, claim.attemptCount + 1);
    assert.equal(result._tag, "Failure");
  }).pipe(Effect.provide(Fixture.startingRuntime)),
);

const stopOriginalMember = Effect.fnUntraced(function* (f: Effect.Success<typeof Fixture.seed>) {
  const before = yield* f.orchestrator.getThreadProjection(f.threadId);
  const parent = before.runs.find((r) => r.id === f.parent.id)!;
  const survivorId = f.delivery.taskIds.find((id) => id !== f.taskId)!;
  const original = before.attempts.find((a) => a.runId === parent.id)!;
  assert.equal(original.rootNodeId, parent.rootNodeId);
  // The parent's original attempt spawned the stopped task. A later manual restart
  // spawned the survivor, so the linked Stop owns only the original attempt's task.
  const manualRoot = NodeId.make("node:refusal-parent:manual-restart");
  yield* f.sink.write({
    events: [
      yield* f.event({
        type: "run-attempt.created",
        threadId: f.threadId,
        runId: parent.id,
        payload: {
          ...original,
          id: RunAttemptId.make("attempt:refusal-parent:manual"),
          attemptOrdinal: original.attemptOrdinal + 1,
          rootNodeId: manualRoot,
          reason: "steering_restart",
        },
      }),
      yield* f.event({
        type: "subagent.updated",
        threadId: f.threadId,
        runId: parent.id,
        nodeId: survivorId,
        payload: {
          ...before.subagents.find((t) => t.id === survivorId)!,
          parentNodeId: manualRoot,
        },
      }),
    ],
  });
  yield* f.orchestrator
    .dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop:scoped-member"),
      threadId: f.threadId,
    })
    .pipe(
      Effect.provideService(ScopedTaskStop, {
        kind: "linked",
        originalRunId: parent.id,
        verify: () => Effect.succeed(true),
      }),
    );
});

it.effect.each(["acknowledge", "dispose", "scoped Stop"] as const)(
  "%s during starting retains only the admitted survivor at certification",
  (action) =>
    Effect.gen(function* () {
      const f = yield* Fixture.seedTasks(2);
      const sql = yield* SqlClient.SqlClient;
      const offers = yield* Fixture.Offers;
      const certify = yield* startAtAdmission(f);
      if (action === "scoped Stop") yield* stopOriginalMember(f);
      else yield* resolveTask(f, action, "during-starting");
      const before = yield* f.orchestrator.getThreadProjection(f.threadId);
      assert.equal(before.runs.find((r) => r.id === f.run.id)!.status, "starting");
      const survivor = f.delivery.taskIds.slice(1);
      assert.deepEqual(
        before.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery!.taskIds,
        survivor,
      );
      const disposed = before.subagents.find((t) => t.id === f.taskId)!.completionDelivery;
      yield* certify;
      yield* f.orchestrator.recoverDelegatedTasks;
      const held = yield* f.orchestrator.getThreadProjection(f.threadId);
      const delivery = held.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery!;
      assert.notEqual(delivery.messageId, f.delivery.messageId);
      assert.equal(delivery.generation, f.delivery.generation + 1);
      assert.deepEqual(delivery.taskIds, survivor);
      assert.deepEqual(yield* sql`SELECT state FROM jones_start_refusal_holds`, [
        { state: "held" },
      ]);
      const offerCount = offers.requests.length;
      yield* f.orchestrator.recoverDelegatedTasks;
      yield* f.orchestrator.recoverDelegatedTasks;
      const recovered = yield* f.orchestrator.getThreadProjection(f.threadId);
      assert.deepEqual(recovered.runs, held.runs);
      assert.deepEqual(recovered.messages, held.messages);
      assert.equal(offers.requests.length, offerCount);
      assert.deepEqual(
        recovered.subagents.find((t) => t.id === f.taskId)!.completionDelivery,
        disposed,
      );
      assert.deepEqual(
        recovered.messages.find((m) => m.id === f.delivery.messageId)!.delegatedCompletion!.taskIds,
        f.delivery.taskIds,
      );
      assert.lengthOf(yield* sql`SELECT 1 FROM jones_start_refusal_holds`, 1);
      yield* f.witness("starting-survivor");
      yield* joinRelease(f.threadId);
      assert.equal(offers.requests.length, offerCount + 1);
      assert.deepEqual((yield* acceptCurrent(f, "starting-survivor")).taskIds, survivor);
      yield* f.orchestrator.recoverDelegatedTasks;
      const final = yield* f.orchestrator.getThreadProjection(f.threadId);
      assert.deepEqual(
        final.subagents.map((t) => t.completionDelivery!.state),
        [action === "acknowledge" ? "acknowledged" : "disposed", "delivered"],
      );
      assert.lengthOf(
        final.runs.filter((r) => r.userMessageId === delivery.messageId),
        1,
      );
      assert.equal(offers.requests.length, offerCount + 1);
    }).pipe(Effect.provide(Fixture.startingRuntime)),
);

it.effect.each([false, true])(
  "disposing all admitted members during starting reserves an ordinary pending late sibling (missing proof=%s)",
  (missingProof) =>
    Effect.gen(function* () {
      const f = yield* Fixture.seedTasks(2);
      const sql = yield* SqlClient.SqlClient;
      const offers = yield* Fixture.Offers;
      const certify = yield* startAtAdmission(f);
      const p = yield* f.orchestrator.getThreadProjection(f.threadId);
      const siblingId = NodeId.make("task:late-during-starting");
      yield* f.sink.write({
        events: [
          yield* f.event({
            type: "subagent.updated",
            threadId: f.threadId,
            runId: f.parent.id,
            payload: {
              ...p.subagents[0]!,
              id: siblingId,
              status: "running",
              result: null,
              completionDelivery: { state: "pending", observedByRunId: null },
            },
          }),
        ],
      });
      yield* f.orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("complete:late-during-starting"),
        parentThreadId: f.threadId,
        taskId: siblingId,
        status: "completed",
        result: "Late sibling result",
        stoppedThere: "ran-out",
      });
      for (const taskId of f.delivery.taskIds)
        yield* resolveTask({ ...f, taskId }, "dispose", `all-starting:${taskId}`);
      const before = yield* f.orchestrator.getThreadProjection(f.threadId);
      assert.deepEqual(
        before.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery!.taskIds,
        [],
      );
      assert.equal(
        before.subagents.find((t) => t.id === siblingId)!.completionDelivery!.state,
        "pending",
      );
      const offerCount = offers.requests.length;
      yield* (yield* ThreadDispatch.ThreadCommandExecutor).withLock(
        f.threadId,
        Effect.gen(function* () {
          yield* certify;
          if (missingProof) {
            yield* sql`DELETE FROM orchestration_events WHERE event_id =
            (SELECT settlement_event_id FROM jones_start_refusal_attempts WHERE run_id = ${f.run.id})`;
            assert.equal(
              yield* (yield* Store.StartRefusals).classify(f.threadId, f.run.id),
              "unknown",
            );
          }
        }),
      );
      yield* f.orchestrator.recoverDelegatedTasks;
      const after = yield* f.orchestrator.getThreadProjection(f.threadId);
      const next = after.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery!;
      assert.deepEqual(next.taskIds, [siblingId]);
      assert.notEqual(next.messageId, f.delivery.messageId);
      assert.isAbove(offers.requests.length, offerCount);
      assert.deepEqual(offers.requests.at(-1)!.delegatedCompletion, {
        parentRunId: f.parent.id,
        generation: next.generation,
        messageId: next.messageId,
      });
      assert.lengthOf(yield* sql`SELECT 1 FROM jones_start_refusal_holds`, 0);
      yield* f.orchestrator.recoverDelegatedTasks;
      yield* f.orchestrator.recoverDelegatedTasks;
      // Ordinary recovery may reoffer the same pending message; it must not reserve another delivery.
      assert.deepEqual(
        offers.requests.slice(offerCount).map((r) => r.delegatedCompletion?.messageId),
        Array(offers.requests.length - offerCount).fill(next.messageId),
      );
      assert.deepEqual((yield* f.orchestrator.getThreadProjection(f.threadId)).runs, after.runs);
      assert.deepEqual((yield* acceptCurrent(f, "ordinary-late-starting")).taskIds, [siblingId]);
      const final = yield* f.orchestrator.getThreadProjection(f.threadId);
      assert.deepEqual(
        [...f.delivery.taskIds, siblingId].map(
          (id) => final.subagents.find((t) => t.id === id)!.completionDelivery!.state,
        ),
        ["disposed", "disposed", "delivered"],
      );
      assert.deepEqual(
        final.messages.find((m) => m.id === f.delivery.messageId)!.delegatedCompletion!.taskIds,
        f.delivery.taskIds,
      );
      assert.lengthOf(
        final.runs.filter((r) => r.userMessageId === next.messageId),
        1,
      );
    }).pipe(Effect.provide(Fixture.startingRuntime)),
);

it.effect("disposition then Stop during starting fences late refusal certification", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seedTasks(2);
    const sql = yield* SqlClient.SqlClient;
    const offers = yield* Fixture.Offers;
    const certify = yield* startAtAdmission(f);
    yield* resolveTask(f, "dispose", "before-starting-stop");
    yield* f.orchestrator.dispatch({
      type: "thread.stop",
      threadId: f.threadId,
      commandId: CommandId.make("stop:during-starting"),
      stopDelegatedTasks: false,
    });
    const offerCount = offers.requests.length;
    yield* certify;
    yield* f.orchestrator.recoverDelegatedTasks;
    yield* f.orchestrator.recoverDelegatedTasks;
    assert.lengthOf(yield* sql`SELECT 1 FROM jones_start_refusal_holds`, 0);
    assert.equal(offers.requests.length, offerCount);
    const after = yield* f.orchestrator.getThreadProjection(f.threadId);
    assert.equal(
      after.subagents.find((t) => t.id === f.taskId)!.completionDelivery!.state,
      "disposed",
    );
    assert.equal(
      after.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.disposition,
      "stopped",
    );
  }).pipe(Effect.provide(Fixture.startingRuntime)),
);

it.effect.each(["acknowledge", "dispose"] as const)(
  "%s before the first successor reservation retains the certified remainder",
  (action) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retained = yield* Effect.gen(function* () {
        const f = yield* Fixture.seedTasks(2);
        yield* sql`CREATE TEMP TRIGGER fail_first_hold BEFORE INSERT ON jones_start_refusal_holds
          BEGIN SELECT RAISE(ABORT, 'synthetic pre-reservation crash'); END`;
        yield* f.startRun(f.run.id).pipe(Effect.result);
        yield* f.orchestrator.recoverDelegatedTasks;
        assert.isTrue(yield* (yield* Store.StartRefusals).qualifies(f.threadId, f.run.id));
        assert.lengthOf(yield* sql`SELECT 1 FROM jones_start_refusal_holds`, 0);
        yield* sql`DROP TRIGGER fail_first_hold`;
        return f;
      }).pipe(Effect.provide(Fixture.runtimeOn(sql, false)));
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const f = { ...retained, orchestrator };
        yield* resolveTask(f, action, "before-first-reservation");
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.recoverDelegatedTasks;
        const p = yield* orchestrator.getThreadProjection(f.threadId);
        const delivery = p.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery!;
        assert.deepEqual(delivery.taskIds, f.delivery.taskIds.slice(1));
        assert.notEqual(delivery.messageId, f.delivery.messageId);
        assert.deepEqual(
          (yield* sql`SELECT state FROM jones_start_refusal_holds ORDER BY generation`).map(
            (r) => r.state,
          ),
          ["void", "held"],
        );
        assert.deepEqual(
          p.messages.find((m) => m.id === f.delivery.messageId)!.delegatedCompletion!.taskIds,
          f.delivery.taskIds,
        );
        yield* witnessAfterRestart(f);
        yield* joinRelease(f.threadId);
        const delivered = yield* acceptCurrent(f, "pre-reservation-remainder");
        assert.deepEqual(delivered.taskIds, f.delivery.taskIds.slice(1));
        const final = yield* orchestrator.getThreadProjection(f.threadId);
        assert.deepEqual(
          final.subagents.map((t) => t.completionDelivery!.state),
          [action === "acknowledge" ? "acknowledged" : "disposed", "delivered"],
        );
      }).pipe(Effect.provide(Fixture.runtimeOn(sql, true)));
    }).pipe(Effect.provide(Fixture.database)),
);

it.effect.each(["acknowledge", "dispose"] as const)(
  "%s of the last held member reserves a pending late sibling",
  (action) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retained = yield* Effect.gen(function* () {
        const f = yield* held;
        const p = yield* f.orchestrator.getThreadProjection(f.threadId);
        const old = p.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery!;
        const siblingId = NodeId.make("task:late-after-last");
        yield* f.sink.write({
          events: [
            yield* f.event({
              type: "subagent.updated",
              threadId: f.threadId,
              runId: f.parent.id,
              payload: {
                ...p.subagents[0]!,
                id: siblingId,
                status: "running",
                result: null,
                completionDelivery: { state: "pending", observedByRunId: null },
              },
            }),
          ],
        });
        yield* f.orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make("complete:late-after-last"),
          parentThreadId: f.threadId,
          taskId: siblingId,
          status: "completed",
          result: "Untouched late result",
          stoppedThere: "ran-out",
        });
        yield* f.sql`CREATE TEMP TRIGGER fail_late_claim BEFORE UPDATE ON orchestration_v2_projection_subagents
        WHEN NEW.subagent_id = 'task:late-after-last' AND NEW.completion_delivery_state = 'claimed'
        BEGIN SELECT RAISE(ABORT, 'synthetic sibling reservation failure'); END`;
        assert.equal(
          (yield* resolveTask(f, action, "last-held").pipe(Effect.result))._tag,
          "Failure",
        );
        const rolledBack = yield* f.orchestrator.getThreadProjection(f.threadId);
        assert.equal(
          rolledBack.subagents.find((t) => t.id === f.taskId)!.completionDelivery!.state,
          "claimed",
        );
        assert.equal(
          rolledBack.subagents.find((t) => t.id === siblingId)!.completionDelivery!.state,
          "pending",
        );
        assert.deepEqual(
          (yield* f.read).map((r) => r.state),
          ["held"],
        );
        assert.lengthOf(
          yield* f.sql`SELECT 1 FROM orchestration_command_receipts
        WHERE command_id = ${action === "acknowledge" ? "ack:last-held" : "dispose:last-held"}`,
          0,
        );
        yield* f.sql`DROP TRIGGER fail_late_claim`;
        const offers = yield* Fixture.Offers;
        const offerCount = offers.requests.length;
        yield* resolveTask(f, action, "last-held");
        const after = yield* f.orchestrator.getThreadProjection(f.threadId);
        const next = after.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery;
        assert.isNotNull(next);
        assert.deepEqual(next!.taskIds, [siblingId]);
        assert.notEqual(next!.messageId, old.messageId);
        assert.equal(next!.generation, old.generation + 1);
        const appended = offers.requests.slice(offerCount);
        assert.lengthOf(appended, 1);
        const offered = appended[0]!;
        assert.deepEqual(offerKey(offered), {
          threadId: f.threadId,
          providerThreadId: f.parent.providerThreadId!,
          parentRunId: f.parent.id,
          generation: next!.generation,
          messageId: next!.messageId,
        });
        assert.equal(
          after.subagents.find((t) => t.id === siblingId)!.completionDelivery!.state,
          "claimed",
        );
        assert.deepEqual(
          (yield* f.read).map((r) => r.state),
          ["void"],
        );
        yield* resolveTask(f, action, "last-held-replay");
        assert.equal(offers.requests.length, offerCount + 1);
        return { ...f, siblingId, old, next: next!, offered };
      }).pipe(Effect.provide(Fixture.runtimeOn(sql, false)));
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const f = { ...retained, orchestrator };
        const { siblingId, old } = retained;
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.recoverDelegatedTasks;
        const recovered = yield* orchestrator.getThreadProjection(f.threadId);
        assert.deepEqual(
          recovered.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery,
          retained.next,
        );
        yield* witnessAfterRestart(f);
        assert.isTrue(
          yield* (yield* Store.StartRefusals).blocked({
            threadId: f.threadId,
            parentRunId: f.parent.id,
            generation: old.generation,
            messageId: old.messageId,
          }),
        );
        yield* (yield* ThreadDispatch.ThreadCommandExecutor).withLock(f.threadId, Effect.void);
        assert.equal(yield* consumeOffer(f, retained.offered), 1);
        assert.equal(yield* consumeOffer(f, retained.offered), 0);
        const delivered = retained.next;
        const accept = {
          type: "notification.delivery.accept" as const,
          commandId: CommandId.make(`accept:late-after-last:${action}`),
          threadId: f.threadId,
          messageId: delivered.messageId,
        };
        yield* orchestrator.dispatch(accept);
        yield* orchestrator.dispatch(accept);
        assert.deepEqual(delivered.taskIds, [siblingId]);
        const final = yield* f.orchestrator.getThreadProjection(f.threadId);
        assert.equal(
          final.subagents.find((t) => t.id === f.taskId)!.completionDelivery!.state,
          action === "acknowledge" ? "acknowledged" : "disposed",
        );
        assert.equal(
          final.subagents.find((t) => t.id === siblingId)!.completionDelivery!.state,
          "delivered",
        );
        assert.lengthOf(
          final.runs.filter((r) => r.userMessageId === delivered.messageId),
          1,
        );
      }).pipe(Effect.provide(Fixture.runtimeOn(sql, true)));
    }).pipe(Effect.provide(Fixture.database)),
);
const joinRelease = Effect.fnUntraced(function* (threadId: ThreadId) {
  const gate = yield* Effect.serviceOption(Fixture.Gate);
  if (Option.isNone(gate)) return yield* Effect.die("Release test requires the probe gate");
  yield* Queue.take(gate.value.entered);
  yield* (yield* ThreadDispatch.ThreadCommandExecutor).withLock(threadId, Effect.void);
});
const dispatchHeld = Effect.fnUntraced(function* (
  f: Effect.Success<typeof Fixture.seed>,
  key: string,
) {
  const p = yield* f.orchestrator.getThreadProjection(f.threadId);
  const delivery = p.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery!;
  const h = { message_id: delivery.messageId, generation: delivery.generation };
  return yield* f.orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`held:${key}`),
    threadId: f.threadId,
    messageId: MessageId.make(h.message_id),
    text: "Completed child result",
    attachments: [],
    modelSelection: Fixture.selection,
    dispatchMode: { type: "queue_after_active" },
    delegatedCompletion: {
      parentRunId: f.parent.id,
      generation: h.generation,
      taskIds: delivery.taskIds,
    },
    createdBy: "agent",
    creationSource: "server",
  });
});

const acceptCurrent = Effect.fnUntraced(function* (
  f: Effect.Success<typeof Fixture.seed>,
  key: string,
) {
  const p = yield* f.orchestrator.getThreadProjection(f.threadId);
  const delivery = p.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery!;
  yield* dispatchHeld(f, key);
  const command = {
    type: "notification.delivery.accept" as const,
    commandId: CommandId.make(`accept:${key}`),
    threadId: f.threadId,
    messageId: delivery.messageId,
  };
  yield* f.orchestrator.dispatch(command);
  yield* f.orchestrator.dispatch(command);
  return delivery;
});

it.effect("holds both offers and direct admission, and survives repeated recovery", () =>
  Effect.gen(function* () {
    const f = yield* held;
    const offers = yield* Fixture.Offers;
    const count = offers.requests.length;
    assert.equal((yield* f.read)[0]!.state, "held");
    assert.equal((yield* dispatchHeld(f, "blocked").pipe(Effect.result))._tag, "Failure");
    for (let i = 0; i < 3; i++) yield* f.orchestrator.recoverDelegatedTasks;
    assert.equal(offers.requests.length, count);
    assert.lengthOf(yield* f.read, 1);
    assert.equal((yield* f.read)[0]!.state, "held");
  }).pipe(Effect.provide(Fixture.runtime)),
);

it.effect.each([
  "wake-policy",
  "remote-complete",
  "notification-accept",
  "acknowledge-other",
  "duplicate-finalization",
] as const)("the %s offer route cannot bypass a held claim", (route) =>
  Effect.gen(function* () {
    const f = yield* held;
    const offers = yield* Fixture.Offers;
    const count = offers.requests.length;
    if (route === "wake-policy")
      yield* f.orchestrator.dispatch({
        type: "delegated_task.wake-policy",
        commandId: CommandId.make("offer:policy"),
        parentThreadId: f.threadId,
        taskId: f.taskId,
        completionWake: "settled_only",
      });
    if (route === "remote-complete")
      yield* f.orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("complete:child"),
        parentThreadId: f.threadId,
        taskId: f.taskId,
        status: "completed",
        result: "Retain this result",
        stoppedThere: "ran-out",
      });
    if (route === "notification-accept")
      yield* f.orchestrator.dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make("offer:notification"),
        threadId: f.threadId,
        messageId: MessageId.make("message:parent"),
      });
    if (route === "acknowledge-other") {
      const p = yield* f.orchestrator.getThreadProjection(f.threadId);
      const task = p.subagents[0]!;
      const otherId = NodeId.make("task:other-cohort");
      yield* f.sink.write({
        events: [
          yield* f.event({
            type: "subagent.updated",
            threadId: f.threadId,
            payload: {
              ...task,
              id: otherId,
              runId: null,
              completionDelivery: { state: "delivered", observedByRunId: null },
            },
          }),
        ],
      });
      yield* f.orchestrator.dispatch({
        type: "delegated_task.completion-delivery.acknowledge",
        commandId: CommandId.make("offer:ack"),
        parentThreadId: f.threadId,
        taskId: otherId,
        observedByRunId: null,
      });
    }
    if (route === "duplicate-finalization") {
      const p = yield* f.orchestrator.getThreadProjection(f.threadId);
      yield* f.sink.write({
        events: [
          yield* f.event({
            type: "run.updated",
            threadId: f.threadId,
            runId: f.run.id,
            payload: p.runs.find((r) => r.id === f.run.id)!,
          }),
        ],
      });
      yield* f.orchestrator.recoverDelegatedTasks;
    }
    assert.equal(offers.requests.length, count);
    assert.equal((yield* f.read)[0]!.state, "held");
  }).pipe(Effect.provide(Fixture.runtime)),
);

it.effect("pre-ack, old-attempt and unsupported-driver running updates never arm", () =>
  Effect.gen(function* () {
    const f = yield* held;
    const store = yield* Store.StartRefusals;
    const preack = yield* f.witness("preack", false);
    assert.deepEqual(yield* store.armedBy(preack), []);
    const snapshot = yield* f.orchestrator.getThreadProjection(f.threadId);
    const attempt = snapshot.attempts.find((a) => a.id === f.run.activeAttemptId)!;
    const now = yield* DateTime.now;
    yield* f.sink.write({
      events: [
        yield* f.event({
          type: "provider-turn.updated",
          threadId: f.threadId,
          runId: f.run.id,
          driver: Fixture.driver,
          payload: {
            id: ProviderTurnId.make("turn:old"),
            nodeId: attempt.rootNodeId,
            providerThreadId: attempt.providerThreadId,
            runAttemptId: attempt.id,
            ordinal: Math.max(0, ...snapshot.providerTurns.map((t) => t.ordinal)) + 1,
            status: "running",
            nativeTurnRef: { driver: Fixture.driver, nativeId: "old", strength: "strong" },
            startedAt: now,
            completedAt: null,
          },
        }),
      ],
    });
    const unsupported = yield* f.witness(
      "unsupported",
      true,
      true,
      ProviderDriverKind.make("claudeAgent"),
    );
    assert.isDefined(
      unsupported.event.type === "provider-turn.updated" && unsupported.event.payload.nativeTurnRef,
    );
    assert.deepEqual(yield* store.armedBy(unsupported), []);
    const missingBirth = yield* f.witness("missing-birth", true, false);
    assert.deepEqual(yield* store.armedBy(missingBirth), []);
    assert.equal((yield* f.read)[0]!.state, "held");
    assert.equal((yield* Fixture.Gate).calls, 0);
  }).pipe(Effect.provide(Fixture.runtime)),
);

it.effect(
  "a fresh accepted start revalidates the gates and consumes one release, never the same callback twice",
  () =>
    Effect.gen(function* () {
      const f = yield* held;
      const gate = yield* Fixture.Gate;
      const store = yield* Store.StartRefusals;
      const offers = yield* Fixture.Offers;
      const count = offers.requests.length;
      gate.allow = false;
      const preack = yield* f.witness("first", false);
      assert.equal(gate.calls, 0);
      if (preack.event.type !== "provider-turn.updated")
        return yield* Effect.die("Expected the synthetic provider turn");
      const first = (yield* f.sink.write({
        events: [
          yield* f.event({
            ...preack.event,
            payload: {
              ...preack.event.payload,
              nativeTurnRef: { driver: Fixture.driver, nativeId: "first", strength: "strong" },
            },
          }),
        ],
      }))[0]!;
      yield* joinRelease(f.threadId);
      assert.equal((yield* f.read)[0]!.state, "held");
      gate.allow = true;
      yield* store.events([first]);
      assert.deepEqual(yield* store.armedBy(first), []);
      assert.equal(offers.requests.length, count);
      const second = yield* f.witness("second");
      yield* joinRelease(f.threadId);
      assert.equal((yield* f.read)[0]!.state, "consumed");
      assert.equal(offers.requests.length, count + 1);
      yield* store.events([second]);
      yield* f.orchestrator.recoverDelegatedTasks;
      assert.equal((yield* f.read)[0]!.state, "consumed");
      assert.equal(gate.calls, 2);
      // Message-ID admission is idempotent even when recovery offers it again.
      yield* dispatchHeld(f, "accepted");
      yield* dispatchHeld(f, "accepted");
      assert.equal(
        (yield* dispatchHeld(f, "accepted-different-id").pipe(Effect.result))._tag,
        "Failure",
      );
      const p = yield* f.orchestrator.getThreadProjection(f.threadId);
      const messageId = (yield* f.read)[0]!.message_id;
      assert.equal(p.messages.filter((m) => m.id === messageId).length, 1);
    }).pipe(Effect.provide(Fixture.runtime)),
);

it.effect.each(["stop", "acknowledge", "supersede"] as const)(
  "%s wins against an armed release without reviving the result",
  (action) =>
    Effect.gen(function* () {
      const f = yield* held;
      const store = yield* Store.StartRefusals;
      const witness = yield* f.witness(`race:${action}`);
      const [armed] = yield* store.armedBy(witness);
      assert.isDefined(armed);
      if (action === "stop")
        yield* f.orchestrator.dispatch({
          type: "thread.stop",
          threadId: f.threadId,
          stopDelegatedTasks: false,
          commandId: CommandId.make("race:stop"),
        });
      if (action === "acknowledge")
        yield* f.orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make("race:ack"),
          parentThreadId: f.threadId,
          taskId: f.taskId,
          observedByRunId: f.parent.id,
        });
      if (action === "supersede") {
        const p = yield* f.orchestrator.getThreadProjection(f.threadId);
        const parent = p.runs.find((r) => r.id === f.parent.id)!;
        yield* f.sink.write({
          events: [
            yield* f.event({
              type: "run.updated",
              threadId: f.threadId,
              runId: parent.id,
              payload: {
                ...parent,
                delegatedCompletion: { ...parent.delegatedCompletion!, delivery: null },
              },
            }),
          ],
        });
      }
      assert.equal((yield* f.read)[0]!.state, "void");
      assert.isFalse(yield* store.finishArming(armed!, true));
      yield* f.orchestrator.recoverDelegatedTasks;
      assert.equal((yield* f.read)[0]!.state, "void");
    }).pipe(Effect.provide(Fixture.runtimeWithoutProbe)),
);

const usageUpdate = Effect.fnUntraced(function* (
  f: Effect.Success<typeof Fixture.seed>,
  witness: OrchestrationV2StoredEvent,
) {
  if (witness.event.type !== "provider-turn.updated")
    return yield* Effect.die("Expected the synthetic provider turn");
  const [usage] = yield* f.sink.write({
    events: [
      yield* f.event({
        ...witness.event,
        payload: {
          ...witness.event.payload,
          tokenUsage: { usedTokens: 10, updatedAt: DateTime.formatIso(yield* DateTime.now) },
        },
      }),
    ],
  });
  return usage!;
});

it.effect(
  "a queued attempt keeps its first release when the preceding start already released a cohort",
  () =>
    Effect.gen(function* () {
      const f = yield* held;
      const other = yield* Fixture.seedTasks(1, ":other");
      yield* other.refuse;
      const store = yield* Store.StartRefusals;
      const { threadId } = f;
      const send = Effect.fnUntraced(function* (key: string) {
        const messageId = MessageId.make(key);
        yield* f.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(key),
          threadId,
          messageId,
          text: key,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "queue_after_active" },
        });
        const p = yield* f.orchestrator.getThreadProjection(threadId);
        return p.runs.find((run) => run.userMessageId === messageId)!;
      });
      const first = yield* send("first");
      const queued = yield* send("queued");
      assert.equal(first.status, "starting");
      assert.equal(queued.status, "queued");
      const now = yield* DateTime.now;
      const accept = Effect.fnUntraced(function* (run: typeof first) {
        const [start] = yield* f.sink.write({
          events: [
            yield* f.event({
              type: "provider-turn.updated",
              threadId,
              runId: run.id,
              driver: Fixture.driver,
              payload: {
                id: ProviderTurnId.make(`turn:${run.id}`),
                nodeId: run.rootNodeId!,
                providerThreadId: run.providerThreadId!,
                runAttemptId: run.activeAttemptId!,
                ordinal: run.ordinal,
                status: "running",
                nativeTurnRef: { driver: Fixture.driver, nativeId: run.id, strength: "strong" },
                startedAt: now,
                completedAt: null,
              },
            }),
          ],
        });
        return start!;
      });
      const start = yield* accept(first);
      const [armed] = yield* store.armedBy(start);
      assert.equal(armed?.parentRunId, f.parent.id);
      assert.isTrue(yield* store.finishArming(armed!, true));
      yield* resolveTask(f, "acknowledge", "first-released");
      assert.equal(
        (yield* f.read).find((h) => h.release_event_id === start.event.id)?.state,
        "void",
      );
      const usage = yield* usageUpdate(f, start);
      assert.deepEqual(yield* store.armedBy(usage), []);
      yield* f.sink.write({
        events: [
          yield* f.event({
            type: "run.updated",
            threadId,
            runId: first.id,
            payload: { ...first, status: "completed", startedAt: now, completedAt: now },
          }),
        ],
      });
      yield* f.sink
        .stream({ threadId, afterSequence: usage.sequence, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === queued.id &&
              event.payload.status === "starting",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
      const promoted = (yield* f.orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.id === queued.id,
      )!;
      assert.equal(promoted.activeAttemptId, queued.activeAttemptId);
      const [next] = yield* store.armedBy(yield* accept(promoted));
      assert.equal(next?.parentRunId, other.parent.id);
      assert.isTrue(yield* store.finishArming(next!, true));
      assert.isFalse(yield* store.finishArming(next!, true));
    }).pipe(Effect.provide(Fixture.runtimeWithoutProbe)),
);

it.effect(
  "a usage update cannot replace the original accepted start while its probe is pending",
  () =>
    Effect.gen(function* () {
      const f = yield* held;
      const store = yield* Store.StartRefusals;
      const witness = yield* f.witness("before-usage");
      const [armed] = yield* store.armedBy(witness);
      assert.isDefined(armed);
      assert.deepEqual(yield* store.armedBy(yield* usageUpdate(f, witness)), []);
      assert.isTrue(yield* store.finishArming(armed!, true));
      assert.isFalse(yield* store.finishArming(armed!, true));
    }).pipe(Effect.provide(Fixture.runtimeWithoutProbe)),
);

it.effect("restart leaves armed work held and completes only an already consumed offer", () =>
  Effect.gen(function* () {
    const f = yield* held;
    const store = yield* Store.StartRefusals;
    const offers = yield* Fixture.Offers;
    const count = offers.requests.length;
    const witness = yield* f.witness("crash");
    const [armed] = yield* store.armedBy(witness);
    assert.isDefined(armed);
    yield* f.orchestrator.recoverDelegatedTasks;
    assert.equal((yield* f.read)[0]!.state, "armed");
    assert.equal(offers.requests.length, count);
    assert.equal((yield* dispatchHeld(f, "armed-blocked").pipe(Effect.result))._tag, "Failure");
    assert.isTrue(yield* store.finishArming(armed!, true));
    yield* f.orchestrator.recoverDelegatedTasks;
    assert.equal(offers.requests.length, count + 1);
    assert.isFalse(yield* store.finishArming(armed!, true));
  }).pipe(Effect.provide(Fixture.runtimeWithoutProbe)),
);

it.effect.each([
  { missing: "both tables", runtime: Fixture.legacyRuntime },
  { missing: "eligibility table", runtime: Fixture.missingAttemptsRuntime },
  { missing: "hold table", runtime: Fixture.missingHoldsRuntime },
])("missing $missing preserves the result without certifying delivery", ({ runtime }) =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    yield* f.refuse;
    const p = yield* f.orchestrator.getThreadProjection(f.threadId);
    assert.equal(p.subagents[0]!.completionDelivery!.state, "claimed");
    assert.equal(p.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery, null);
    assert.equal(
      p.turnItems.filter((item) => item.title === "Delegated result delivery not confirmed").length,
      1,
    );
  }).pipe(Effect.provide(runtime)),
);

it.effect.each([false, true])(
  "a crash after certification but before successor reservation retains the source claim for recovery (pruned: %s)",
  (pruned) =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TEMP TRIGGER fail_hold BEFORE INSERT ON jones_start_refusal_holds
    BEGIN SELECT RAISE(ABORT, 'synthetic reservation failure'); END`;
      yield* f.startRun(f.run.id).pipe(Effect.result);
      yield* f.orchestrator.recoverDelegatedTasks;
      const failed = yield* f.orchestrator.getThreadProjection(f.threadId);
      assert.equal(failed.subagents[0]!.completionDelivery!.state, "claimed");
      assert.equal(
        failed.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery!.messageId,
        f.delivery.messageId,
      );
      assert.lengthOf(yield* sql`SELECT 1 FROM jones_start_refusal_holds`, 0);
      yield* sql`DROP TRIGGER fail_hold`;
      if (pruned) {
        const certificate = (yield* sql<{ settlement_event_id: string }>`SELECT settlement_event_id
          FROM jones_start_refusal_attempts WHERE state = 'refused'`)[0]!;
        const settlement = (yield* sql<{
          sequence: number;
        }>`SELECT sequence FROM orchestration_events
          WHERE event_id = ${certificate.settlement_event_id}`)[0]!;
        const head = (yield* f.sink.write({
          events: [
            yield* f.event({
              type: "subagent.updated",
              threadId: f.threadId,
              runId: f.parent.id,
              payload: failed.subagents[0]!,
            }),
          ],
        }))[0]!;
        assert.isAbove(head.sequence, settlement.sequence);
        assert.include(yield* pruneEventLogLikeUpstream(head.sequence), settlement.sequence);
        assert.lengthOf(
          yield* sql`SELECT 1 FROM orchestration_events
          WHERE event_id = ${certificate.settlement_event_id}`,
          0,
        );
        assert.lengthOf(
          yield* sql`SELECT 1 FROM orchestration_events
          WHERE event_id = ${head.event.id}`,
          1,
        );
        assert.lengthOf(
          yield* sql`SELECT 1 FROM jones_start_refusal_attempts
          WHERE state = 'refused' AND settlement_event_id = ${certificate.settlement_event_id}`,
          1,
        );
        const offers = (yield* Fixture.Offers).requests;
        const beforeOffers = offers.length;
        for (let i = 0; i < 3; i++) {
          yield* f.orchestrator.recoverDelegatedTasks;
          const recovered = yield* f.orchestrator.getThreadProjection(f.threadId);
          assert.equal(recovered.subagents[0]!.completionDelivery!.state, "claimed");
          assert.deepEqual(recovered.runs, failed.runs);
          assert.deepEqual(recovered.attempts, failed.attempts);
          assert.lengthOf(yield* sql`SELECT 1 FROM jones_start_refusal_holds`, 0);
          assert.lengthOf(offers, beforeOffers);
        }
        return;
      }
      yield* f.orchestrator.recoverDelegatedTasks;
      yield* f.orchestrator.recoverDelegatedTasks;
      assert.lengthOf(yield* sql`SELECT 1 FROM jones_start_refusal_holds`, 1);
    }).pipe(Effect.provide(Fixture.runtimeWithoutProbe)),
);

it.effect(
  "a failed certification transaction can retry without leaving a false terminal certificate",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TEMP TRIGGER fail_refusal BEFORE UPDATE ON jones_start_refusal_attempts
    WHEN NEW.state = 'refused' BEGIN SELECT RAISE(ABORT, 'synthetic refusal failure'); END`;
      yield* f.startRun(f.run.id).pipe(Effect.result);
      const failed = yield* f.orchestrator.getThreadProjection(f.threadId);
      assert.equal(failed.runs.find((r) => r.id === f.run.id)!.status, "starting");
      assert.equal(
        (yield* sql`SELECT state FROM jones_start_refusal_attempts`)[0]!.state,
        "eligible",
      );
      yield* sql`DROP TRIGGER fail_refusal`;
      yield* f.refuse;
      assert.equal((yield* sql`SELECT state FROM jones_start_refusal_holds`)[0]!.state, "held");
    }).pipe(Effect.provide(Fixture.runtimeWithoutProbe)),
);

it.effect("successor commit revalidates the exact claimed task set in its transaction", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    const sql = yield* SqlClient.SqlClient;
    const dispatch = yield* ThreadDispatch.ThreadCommandExecutor;
    yield* dispatch.withLock(
      f.threadId,
      Effect.gen(function* () {
        yield* f.startRun(f.run.id).pipe(Effect.result);
        const p = yield* f.orchestrator.getThreadProjection(f.threadId);
        const parent = p.runs.find((r) => r.id === f.parent.id)!;
        const successor = {
          ...f.delivery,
          generation: f.delivery.generation + 1,
          messageId: MessageId.make("message:stale-successor"),
        };
        yield* f.sink.write({
          events: [
            yield* f.event({
              type: "subagent.updated",
              threadId: f.threadId,
              payload: {
                ...p.subagents[0]!,
                completionDelivery: { state: "acknowledged", observedByRunId: parent.id },
              },
            }),
          ],
        });
        const written = yield* f.sink.writeWithEffects({
          startRefusalHold: {
            threadId: f.threadId,
            parentRunId: parent.id,
            refusedRunId: f.run.id,
            source: f.delivery,
            successor,
          },
          updateDelegatedCompletionOnly: true,
          effects: [],
          events: [
            yield* f.event({
              type: "run.updated",
              threadId: f.threadId,
              runId: parent.id,
              payload: {
                ...parent,
                delegatedCompletion: {
                  ...parent.delegatedCompletion!,
                  delivery: successor,
                  nextGeneration: successor.generation + 1,
                },
              },
            }),
          ],
        });
        assert.lengthOf(written, 0);
        assert.lengthOf(yield* sql`SELECT 1 FROM jones_start_refusal_holds`, 0);
      }),
    );
  }).pipe(Effect.provide(Fixture.runtimeWithoutProbe)),
);

it.effect(
  "a re-refusal holds the next generation and cannot spend the previous acceptance twice",
  () =>
    Effect.gen(function* () {
      const f = yield* held;
      const store = yield* Store.StartRefusals;
      const offers = yield* Fixture.Offers;
      const first = yield* f.witness("first-generation");
      yield* joinRelease(f.threadId);
      assert.equal((yield* f.read)[0]!.state, "consumed");
      const current = yield* f.orchestrator.getThreadProjection(f.threadId);
      const acceptedRun = current.runs.find((r) => r.id === first.event.runId)!;
      const acceptedAttempt = current.attempts.find((a) => a.id === acceptedRun.activeAttemptId)!;
      const turn = current.providerTurns.find((t) => t.runAttemptId === acceptedAttempt.id)!;
      const now = yield* DateTime.now;
      yield* f.sink.write({
        events: [
          yield* f.event({
            type: "run.updated",
            threadId: f.threadId,
            runId: acceptedRun.id,
            payload: { ...acceptedRun, status: "completed", completedAt: now },
          }),
          yield* f.event({
            type: "run-attempt.updated",
            threadId: f.threadId,
            runId: acceptedRun.id,
            payload: { ...acceptedAttempt, status: "completed", completedAt: now },
          }),
          yield* f.event({
            type: "provider-turn.updated",
            threadId: f.threadId,
            runId: acceptedRun.id,
            driver: Fixture.driver,
            payload: { ...turn, status: "completed", completedAt: now },
          }),
        ],
      });
      yield* dispatchHeld(f, "first-generation");
      const admitted = yield* f.orchestrator.getThreadProjection(f.threadId);
      const messageId = (yield* f.read)[0]!.message_id;
      const successor = admitted.runs.find((r) => r.userMessageId === messageId)!;
      assert.equal(successor.status, "starting");
      const nextHold = yield* f.sink
        .stream({ threadId: f.threadId, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === f.parent.id &&
              event.payload.delegatedCompletion?.delivery?.generation === f.delivery.generation + 2,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkChild,
        );
      yield* Effect.yieldNow;
      yield* f.startRun(successor.id).pipe(Effect.result);
      yield* Fiber.join(nextHold);
      assert.lengthOf(yield* f.read, 2);
      assert.equal((yield* f.read)[1]!.state, "held");
      const count = offers.requests.length;
      yield* store.events([first]);
      yield* f.orchestrator.recoverDelegatedTasks;
      assert.deepEqual(yield* store.armedBy(first), []);
      assert.equal((yield* f.read)[1]!.state, "held");
      assert.equal(offers.requests.length, count);
      yield* f.witness("next-generation");
      yield* joinRelease(f.threadId);
      assert.equal((yield* f.read)[1]!.state, "consumed");
      assert.equal(offers.requests.length, count + 1);
    }).pipe(Effect.provide(Fixture.runtime)),
);

it.effect(
  "retained refusal messages remain notifications excluded from recovered provider history",
  () =>
    Effect.gen(function* () {
      const f = yield* held;
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      yield* f.orchestrator.recoverDelegatedTasks;
      const items = yield* projection.getTurnStartHistory(f.threadId);
      const p = yield* f.orchestrator.getThreadProjection(f.threadId);
      const notice = p.turnItems.find(
        (item) => item.runId === f.run.id && item.type === "notification",
      );
      assert.isDefined(notice);
      assert.equal(historicalMessage(notice!), null);
      assert.isFalse(items.some((item) => item.id === notice!.id));
      assert.isTrue(
        p.messages.some(
          (message) =>
            message.id === f.delivery.messageId &&
            message.delegatedCompletion?.parentRunId === f.parent.id,
        ),
      );
      assert.isFalse(
        items
          .flatMap((item) => historicalMessage(item) ?? [])
          .some((item) => item.kind === "notification"),
      );
      assert.equal(
        p.subagents.find((task) => task.id === f.taskId)?.completionDelivery?.state,
        "claimed",
      );
    }).pipe(Effect.provide(Fixture.runtime)),
);

it.effect.each(["held", "armed"] as const)(
  "a reconstructed orchestrator releases only armed persisted work (%s)",
  (state) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retained = yield* Effect.gen(function* () {
        const f = yield* held;
        if (state === "armed") yield* f.witness("before-restart");
        assert.equal((yield* f.read)[0]!.state, state);
        return { threadId: f.threadId, parentRunId: f.parent.id };
      }).pipe(Effect.provide(Fixture.runtimeOn(sql, false)));
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const offers = yield* Fixture.Offers;
        if (state === "armed") yield* Queue.take(offers.offered);
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.recoverDelegatedTasks;
        assert.equal(
          (yield* sql`SELECT state FROM jones_start_refusal_holds`)[0]!.state,
          state === "armed" ? "consumed" : "held",
        );
        if (state === "held") assert.lengthOf(offers.requests, 0);
        const projection = yield* orchestrator.getThreadProjection(retained.threadId);
        assert.isNotNull(
          projection.runs.find((run) => run.id === retained.parentRunId)!.delegatedCompletion!
            .delivery,
        );
        assert.equal(projection.subagents[0]!.completionDelivery!.state, "claimed");
      }).pipe(Effect.provide(Fixture.runtimeOn(sql, true)));
    }).pipe(Effect.provide(Fixture.database)),
);

it.effect("late siblings preserve the immutable refused membership and remain pending", () =>
  Effect.gen(function* () {
    const f = yield* held;
    yield* f.orchestrator.dispatch({
      type: "delegated_task.wake-policy",
      commandId: CommandId.make("policy:claimed-member"),
      parentThreadId: f.threadId,
      taskId: f.taskId,
      completionWake: "settled_only",
    });
    const before = yield* f.orchestrator.getThreadProjection(f.threadId);
    assert.equal(before.subagents[0]!.completionDelivery!.state, "claimed");
    const siblingId = NodeId.make("task:late-sibling");
    yield* f.sink.write({
      events: [
        yield* f.event({
          type: "subagent.updated",
          threadId: f.threadId,
          runId: f.parent.id,
          payload: {
            ...before.subagents[0]!,
            id: siblingId,
            status: "running",
            completionDelivery: { state: "pending", observedByRunId: null },
            result: null,
          },
        }),
      ],
    });
    yield* f.orchestrator.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make("complete:late-sibling"),
      parentThreadId: f.threadId,
      taskId: siblingId,
      status: "completed",
      result: "Late sibling result",
      stoppedThere: "ran-out",
    });
    const after = yield* f.orchestrator.getThreadProjection(f.threadId);
    assert.deepEqual(
      after.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery!.taskIds,
      [f.taskId],
    );
    assert.equal(
      after.subagents.find((t) => t.id === siblingId)!.completionDelivery!.state,
      "pending",
    );
    assert.equal((yield* f.read)[0]!.state, "held");
    yield* f.orchestrator.recoverDelegatedTasks;
    const witness = yield* f.witness("late-sibling-release");
    yield* joinRelease(f.threadId);
    const first = yield* acceptCurrent(f, "first-child");
    assert.deepEqual(first.taskIds, [f.taskId]);
    const second = yield* acceptCurrent(f, "late-child");
    assert.deepEqual(second.taskIds, [siblingId]);
    yield* (yield* Store.StartRefusals).events([witness]);
    yield* f.orchestrator.recoverDelegatedTasks;
    const delivered = yield* f.orchestrator.getThreadProjection(f.threadId);
    assert.deepEqual(
      delivered.subagents.map((t) => t.completionDelivery!.state),
      ["delivered", "delivered"],
    );
    assert.isNull(delivered.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery);
    for (const delivery of [first, second])
      assert.lengthOf(
        delivered.runs.filter((r) => r.userMessageId === delivery.messageId),
        1,
      );
  }).pipe(Effect.provide(Fixture.runtime)),
);

it.effect("partial acknowledgement reserves a held remainder under a fresh key", () =>
  Effect.gen(function* () {
    const f = yield* heldTasks(3);
    const sql = yield* SqlClient.SqlClient;
    const before = yield* f.orchestrator.getThreadProjection(f.threadId);
    const old = before.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery!;
    yield* f.orchestrator.dispatch({
      type: "delegated_task.completion-delivery.acknowledge",
      commandId: CommandId.make("ack:partial"),
      parentThreadId: f.threadId,
      taskId: f.taskId,
      observedByRunId: f.parent.id,
    });
    const after = yield* f.orchestrator.getThreadProjection(f.threadId);
    const remainder = after.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery!;
    assert.notEqual(remainder.messageId, old.messageId);
    assert.equal(remainder.generation, old.generation + 1);
    assert.deepEqual(
      remainder.taskIds,
      old.taskIds.filter((id) => id !== f.taskId),
    );
    assert.deepEqual(
      (yield* sql`SELECT state FROM jones_start_refusal_holds ORDER BY generation`).map(
        (r) => r.state,
      ),
      ["void", "held"],
    );
    const store = yield* Store.StartRefusals;
    const stale = yield* f.witness("remainder-stale");
    yield* joinRelease(f.threadId);
    const nextTask = remainder.taskIds[0]!;
    const ack = {
      type: "delegated_task.completion-delivery.acknowledge" as const,
      commandId: CommandId.make("ack:second"),
      parentThreadId: f.threadId,
      taskId: nextTask,
      observedByRunId: f.parent.id,
    };
    yield* f.orchestrator.dispatch(ack);
    yield* f.orchestrator.dispatch({ ...ack, commandId: CommandId.make("ack:second-duplicate") });
    yield* store.events([stale]);
    yield* f.orchestrator.recoverDelegatedTasks;
    assert.deepEqual(
      (yield* f.read).map((r) => r.state),
      ["void", "void", "held"],
    );
    yield* f.witness("remainder-fresh");
    yield* joinRelease(f.threadId);
    const final = yield* acceptCurrent(f, "only-unacknowledged");
    assert.deepEqual(final.taskIds, [old.taskIds[2]!]);
    yield* f.orchestrator.recoverDelegatedTasks;
    const delivered = yield* f.orchestrator.getThreadProjection(f.threadId);
    assert.deepEqual(
      delivered.subagents.map((t) => t.completionDelivery!.state),
      ["acknowledged", "acknowledged", "delivered"],
    );
    assert.isNull(delivered.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery);
  }).pipe(Effect.provide(Fixture.runtime)),
);

it.effect("a scoped Stop of one held member re-keys the survivor and delivers it once", () =>
  Effect.gen(function* () {
    const f = yield* heldTasks(2);
    const offers = yield* Fixture.Offers;
    const before = yield* f.orchestrator.getThreadProjection(f.threadId);
    const parent = before.runs.find((r) => r.id === f.parent.id)!;
    const old = parent.delegatedCompletion!.delivery!;
    const survivorId = old.taskIds.find((id) => id !== f.taskId)!;
    assert.deepEqual(
      (yield* f.read).map((r) => r.state),
      ["held"],
    );

    yield* stopOriginalMember(f);
    const stopped = yield* f.orchestrator.getThreadProjection(f.threadId);
    assert.deepEqual(
      stopped.subagents.map((t) => [t.id, t.completionDelivery!.state]),
      [
        [f.taskId, "disposed"],
        [survivorId, "claimed"],
      ],
    );
    const remainder = stopped.runs.find((r) => r.id === parent.id)!.delegatedCompletion!.delivery!;
    assert.notEqual(remainder.messageId, old.messageId);
    assert.equal(remainder.generation, old.generation + 1);
    assert.deepEqual(remainder.taskIds, [survivorId]);
    assert.deepEqual(
      (yield* f.read).map((r) => r.state),
      ["void", "held"],
    );

    const count = offers.requests.length;
    yield* f.witness("scoped-stop-survivor");
    yield* joinRelease(f.threadId);
    assert.equal(offers.requests.length, count + 1);
    const delivered = yield* acceptCurrent(f, "scoped-stop-survivor");
    assert.deepEqual(delivered.taskIds, [survivorId]);
    yield* f.orchestrator.recoverDelegatedTasks;
    yield* f.orchestrator.recoverDelegatedTasks;
    assert.equal(offers.requests.length, count + 1);
    const final = yield* f.orchestrator.getThreadProjection(f.threadId);
    assert.deepEqual(
      final.subagents.map((t) => t.completionDelivery!.state),
      ["disposed", "delivered"],
    );
    assert.lengthOf(
      final.messages.filter((m) => m.id === delivered.messageId),
      1,
    );
    assert.lengthOf(
      final.runs.filter((r) => r.userMessageId === delivered.messageId),
      1,
    );
  }).pipe(Effect.provide(Fixture.runtime)),
);

it.effect("remainder reservation failure rolls back acknowledgement and its command receipt", () =>
  Effect.gen(function* () {
    const f = yield* heldTasks(2);
    yield* f.sql`CREATE TEMP TRIGGER fail_remainder BEFORE INSERT ON jones_start_refusal_holds
      BEGIN SELECT RAISE(ABORT, 'synthetic remainder failure'); END`;
    const command = {
      type: "delegated_task.completion-delivery.acknowledge" as const,
      commandId: CommandId.make("ack:transaction"),
      parentThreadId: f.threadId,
      taskId: f.taskId,
      observedByRunId: f.parent.id,
    };
    assert.equal((yield* f.orchestrator.dispatch(command).pipe(Effect.result))._tag, "Failure");
    assert.deepEqual(
      (yield* f.read).map((r) => r.state),
      ["held"],
    );
    const before = yield* f.orchestrator.getThreadProjection(f.threadId);
    assert.isTrue(before.subagents.every((t) => t.completionDelivery!.state === "claimed"));
    yield* f.sql`DROP TRIGGER fail_remainder`;
    yield* f.orchestrator.dispatch(command);
    assert.deepEqual(
      (yield* f.read).map((r) => r.state),
      ["void", "held"],
    );
  }).pipe(Effect.provide(Fixture.runtimeWithoutProbe)),
);

it.effect.each(["stop", "missing-claimed-member"] as const)(
  "reconstructed remainder retains its correlation and %s cannot resurrect it",
  (action) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retained = yield* Effect.gen(function* () {
        const f = yield* heldTasks(3);
        yield* f.orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make("ack:before-restart"),
          parentThreadId: f.threadId,
          taskId: f.taskId,
          observedByRunId: f.parent.id,
        });
        const witness = yield* f.witness("remainder-before-restart");
        const armed = (yield* (yield* Store.StartRefusals).armedBy(witness))[0]!;
        assert.isDefined(armed);
        const p = yield* f.orchestrator.getThreadProjection(f.threadId);
        return {
          witness,
          armed,
          threadId: f.threadId,
          parentRunId: f.parent.id,
          delivery: p.runs.find((r) => r.id === f.parent.id)!.delegatedCompletion!.delivery!,
          event: f.event,
        };
      }).pipe(Effect.provide(Fixture.runtimeOn(sql, false)));
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const store = yield* Store.StartRefusals;
        const sink = yield* EventSink.EventSinkV2;
        const key = {
          threadId: retained.threadId,
          parentRunId: retained.parentRunId,
          generation: retained.delivery.generation,
          messageId: retained.delivery.messageId,
        };
        assert.isTrue(yield* store.canRekey(key));
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.recoverDelegatedTasks;
        assert.lengthOf((yield* Fixture.Offers).requests, 0);
        if (action === "stop")
          yield* orchestrator.dispatch({
            type: "thread.stop",
            threadId: retained.threadId,
            stopDelegatedTasks: false,
            commandId: CommandId.make("stop:remainder"),
          });
        else {
          const p = yield* orchestrator.getThreadProjection(retained.threadId);
          const parent = p.runs.find((r) => r.id === retained.parentRunId)!;
          yield* sink.write({
            events: [
              yield* retained.event({
                type: "run.updated",
                threadId: retained.threadId,
                runId: parent.id,
                payload: {
                  ...parent,
                  delegatedCompletion: {
                    ...parent.delegatedCompletion!,
                    delivery: { ...retained.delivery, taskIds: retained.delivery.taskIds.slice(1) },
                  },
                },
              }),
            ],
          });
        }
        assert.isFalse(yield* store.canRekey(key));
        assert.isFalse(yield* store.finishArming(retained.armed, true));
        yield* store.events([retained.witness]);
        assert.isTrue(yield* store.blocked(key));
        assert.deepEqual(
          (yield* sql`SELECT state FROM jones_start_refusal_holds ORDER BY generation`).map(
            (r) => r.state,
          ),
          ["void", "void"],
        );
        yield* orchestrator.recoverDelegatedTasks;
        assert.lengthOf((yield* Fixture.Offers).requests, 0);
      }).pipe(Effect.provide(Fixture.runtimeOn(sql, true)));
    }).pipe(Effect.provide(Fixture.database)),
);

const childHolds = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly state: string }>`SELECT state FROM jones_start_refusal_holds`;
});

it.live("an unreadable gate keeps a refused child result armed and then releases it once", () =>
  Effect.gen(function* () {
    const database = yield* makeDatabaseFile();
    const fault = yield* makeSqlFault(Fixture.isGateRead);
    const { control, layer } = yield* Fixture.makeControl;
    yield* Effect.gen(function* () {
      const f = yield* Fixture.seed;
      yield* f.refuse;
      const offers = yield* Fixture.Offers;
      yield* Queue.clear(offers.offered);
      const before = offers.requests.length;
      control.held = false;
      fault.state.remaining = 2;
      // The only accepted start. No later one can release the result.
      yield* f.witness("only");
      yield* Queue.take(offers.offered).pipe(Effect.timeout("12 seconds"));
      assert.equal(fault.state.remaining, 0);
      assert.deepEqual(yield* childHolds, [{ state: "consumed" }]);
      assert.equal(offers.requests.length, before + 1);
    }).pipe(
      Effect.provide(Fixture.runtimeWithGates(database(), layer).pipe(Layer.provide(fault.layer))),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a control hold found after a failed read still returns the child result to held", () =>
  Effect.gen(function* () {
    const database = yield* makeDatabaseFile();
    const fault = yield* makeSqlFault(Fixture.isGateRead);
    const { control, layer } = yield* Fixture.makeControl;
    yield* Effect.gen(function* () {
      const f = yield* Fixture.seed;
      yield* f.refuse;
      const offers = yield* Fixture.Offers;
      yield* Queue.clear(offers.offered);
      const before = offers.requests.length;
      yield* Queue.clear(control.refused);
      fault.state.remaining = 1;
      const first = yield* f.witness("closed");
      yield* Queue.take(fault.state.failed);
      yield* Queue.take(control.refused).pipe(Effect.timeout("12 seconds"));
      yield* (yield* ThreadDispatch.ThreadCommandExecutor).withLock(f.threadId, Effect.void);
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(yield* sql`SELECT state, created_sequence FROM jones_start_refusal_holds`, [
        { state: "held", created_sequence: first.sequence },
      ]);
      assert.equal(offers.requests.length, before);
      // A later start can still release it once the control hold clears.
      control.held = false;
      yield* f.witness("open");
      yield* Queue.take(offers.offered).pipe(Effect.timeout("12 seconds"));
    }).pipe(
      Effect.provide(Fixture.runtimeWithGates(database(), layer).pipe(Layer.provide(fault.layer))),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a child result armed just before a crash is released by the next server", () =>
  Effect.gen(function* () {
    const database = yield* makeDatabaseFile();
    const { control, layer } = yield* Fixture.makeControl;
    yield* Effect.gen(function* () {
      const f = yield* Fixture.seed;
      yield* f.refuse;
      yield* f.witness("before-crash");
      assert.deepEqual(yield* childHolds, [{ state: "armed" }]);
    }).pipe(Effect.provide(Fixture.runtimeCrashingBeforeRelease(database(), layer)));
    control.held = false;
    yield* Effect.gen(function* () {
      const offers = yield* Fixture.Offers;
      yield* Queue.take(offers.offered).pipe(Effect.timeout("12 seconds"));
      assert.lengthOf(offers.requests, 1);
      assert.deepEqual(yield* childHolds, [{ state: "consumed" }]);
    }).pipe(Effect.provide(Fixture.runtimeWithGates(database(), layer)));
  }).pipe(Effect.provide(NodeServices.layer)),
);
