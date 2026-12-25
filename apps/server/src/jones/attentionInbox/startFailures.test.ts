import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  NodeId,
  ProviderTurnId,
  type RunId,
  RuntimeRequestId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { GuardHoldDelivery } from "../destructiveGuardHold/GuardHoldDelivery.ts";
import { layerWithoutSweep } from "../destructiveGuardHold/GuardHoldService.ts";
import {
  complete,
  dispatch,
  harness,
  instanceId,
  providerTurn,
  read,
  readRun,
  record,
  seedThread,
  send,
  threadId,
} from "../orchestration/queuedRuns.testkit.ts";
import { AttentionInbox, layer as inboxLayer } from "./AttentionInboxService.ts";
import { START_FAILURES_SQL, THREAD_START_FAILURES_SQL } from "./startFailures.ts";

const layer = harness("start-failures");
const environmentId = EnvironmentId.make("env-1");

const environment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
  getEnvironmentId: Effect.succeed(environmentId),
} as ServerEnvironment.ServerEnvironment["Service"]);
const holds = layerWithoutSweep.pipe(
  Layer.provide(
    Layer.succeed(GuardHoldDelivery, { deliver: () => Effect.die("No hold is answered here") }),
  ),
  Layer.provide(SecureRandom.layerWebCrypto),
);

/** Built anew for each read, as after a server restart: nothing is remembered between reads. */
const inboxItems = Effect.gen(function* () {
  return (yield* (yield* AttentionInbox).snapshot).items;
}).pipe(Effect.provide(inboxLayer.pipe(Layer.provide(holds), Layer.provide(environment))));
const listedRuns = Effect.map(inboxItems, (items) =>
  items.flatMap((item) => (item.kind === "start_failure" ? [item.runId] : [])),
);

/** One finished run that leaves these deferred questions open. */
const ask = (...names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const asking = yield* send(`asks-${names[0]}`, "the owner");
    for (const name of names)
      yield* dispatch({
        type: "user_input_request.record",
        commandId: CommandId.make(`record:${name}`),
        threadId,
        runId: asking.id,
        rootNodeId: asking.rootNodeId!,
        providerInstanceId: instanceId,
        requestId: RuntimeRequestId.make(name),
        requestNodeId: NodeId.make(`node:${name}`),
        turnItemId: TurnItemId.make(`card:${name}`),
        question: {
          id: "response",
          header: "Review",
          question: "Ship the prepared result?",
          options: [],
          required: true,
          allowCustomAnswer: true,
        },
      });
    yield* begin(asking.id);
    yield* complete(asking.id);
  });

/** Answers a question as the owner and returns the run that carries the answer. */
const answer = (name: string) =>
  Effect.gen(function* () {
    yield* dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make(`answer:${name}`),
      threadId,
      requestId: RuntimeRequestId.make(name),
      answers: { response: ["Ship it"] },
      createdBy: "user",
      creationSource: "web",
    });
    const run = (yield* read).runs.find(
      (candidate) => candidate.userMessageId === `async-answer:${name}`,
    );
    return run ?? (yield* Effect.die(`No run delivers the answer to ${name}`));
  });
const answerQuestion = (name: string) => Effect.andThen(ask(name), answer(name));

/** The provider accepted the prompt. */
const begin = (runId: RunId) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const run = yield* readRun(runId);
    yield* record(
      [
        { type: "run.updated", payload: { ...run, status: "running", startedAt: now } },
        {
          type: "provider-turn.updated",
          payload: {
            ...providerTurn,
            id: ProviderTurnId.make(`turn:${runId}`),
            providerThreadId: run.providerThreadId!,
            nodeId: run.rootNodeId!,
            runAttemptId: run.activeAttemptId,
            ordinal: run.ordinal,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        },
      ],
      runId,
    );
  });

/** The run failed; `handedOver` is a provider that refused or never confirmed the prompt. */
const fail = (runId: RunId, message: string, handedOver = false) =>
  Effect.gen(function* () {
    const { derive } = yield* IdAllocator.IdAllocatorV2;
    const now = yield* DateTime.now;
    const run = yield* readRun(runId);
    yield* record(
      [
        {
          type: "turn-item.updated",
          payload: {
            id: derive.runSignalTurnItem({ runId, signal: "start-failure" }),
            threadId,
            runId,
            nodeId: run.rootNodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: run.ordinal * 100 + 50,
            status: "failed",
            title: "Provider could not start",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "error",
            failure: { class: "provider_error", message, code: null, retryable: false },
          },
        },
        {
          type: "run.updated",
          payload: {
            ...run,
            status: "failed",
            startedAt: handedOver ? now : run.startedAt,
            completedAt: now,
          },
        },
      ],
      runId,
    );
  });

it.live.each([
  { label: "never went to the agent", handedOver: false, delivery: "not_sent" },
  { label: "was refused while being handed over", handedOver: true, delivery: "unconfirmed" },
] as const)("lists one saved answer that $label until a later run begins", (failure) =>
  Effect.gen(function* () {
    yield* seedThread({ title: "Release" });
    const run = yield* answerQuestion("ship");
    assert.deepEqual(yield* inboxItems, []);
    yield* fail(run.id, "Codex is not signed in.", failure.handedOver);

    const items = yield* inboxItems;
    assert.lengthOf(items, 1);
    const [item] = items;
    assert.deepInclude(item, {
      environmentId,
      kind: "start_failure",
      itemId: run.id,
      runId: run.id,
      threadId,
      threadTitle: "Release",
      delivery: failure.delivery,
      reason: "Codex is not signed in.",
    });
    assert.deepEqual(yield* inboxItems, items);

    // A later message that fails to start as well proves nothing about the thread's agent.
    const retry = yield* send("retry", "the owner");
    yield* fail(retry.id, "Codex is not signed in.");
    assert.deepEqual(yield* inboxItems, items);

    const later = yield* send("later", "the owner");
    assert.deepEqual(yield* inboxItems, items);
    yield* begin(later.id);
    assert.deepEqual(yield* inboxItems, []);
    yield* complete(later.id);
    assert.deepEqual(yield* inboxItems, []);
  }).pipe(Effect.provide(layer)),
);

it.live("lists only the newest of two answers that did not start", () =>
  Effect.gen(function* () {
    yield* seedThread();
    yield* ask("first", "second");
    yield* fail((yield* answer("first")).id, "Provider exited.");
    const second = yield* answer("second");
    yield* fail(second.id, "Provider exited.");
    assert.deepEqual(yield* listedRuns, [second.id]);
  }).pipe(Effect.provide(layer)),
);

it.live("an answer the owner stopped is not listed", () =>
  Effect.gen(function* () {
    yield* seedThread();
    const run = yield* answerQuestion("stopped");
    yield* dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("stop"),
      threadId,
      runId: run.id,
    });
    yield* fail(run.id, "Stopped before the agent started.");
    assert.deepEqual(yield* inboxItems, []);
  }).pipe(Effect.provide(layer)),
);

it.live("a run that began, or that carries no answer, is not listed when it fails", () =>
  Effect.gen(function* () {
    yield* seedThread();
    const answered = yield* answerQuestion("began");
    yield* begin(answered.id);
    yield* fail(answered.id, "The provider crashed.", true);
    assert.deepEqual(yield* inboxItems, []);
    const typed = yield* send("typed", "the owner");
    yield* fail(typed.id, "Provider exited.");
    assert.deepEqual(yield* inboxItems, []);
  }).pipe(Effect.provide(layer)),
);

it.live.each(["thread.settle", "thread.archive"] as const)("%s clears the notice", (type) =>
  Effect.gen(function* () {
    yield* seedThread();
    const run = yield* answerQuestion("ship");
    yield* fail(run.id, "Provider exited.");
    assert.deepEqual(yield* listedRuns, [run.id]);
    yield* dispatch({ type, commandId: CommandId.make("close"), threadId });
    assert.deepEqual(yield* inboxItems, []);
  }).pipe(Effect.provide(layer)),
);

it.live("a missing checkout asks its own question instead, and dismissing that is enough", () =>
  Effect.gen(function* () {
    yield* seedThread();
    const run = yield* answerQuestion("ship");
    yield* fail(run.id, "This thread's worktree is missing.");
    const now = yield* DateTime.now;
    const question = {
      id: RuntimeRequestId.make(`checkout-recovery:${run.id}`),
      nodeId: NodeId.make(`checkout-recovery:${run.id}`),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input" as const,
      responseCapability: { type: "message" as const },
      createdAt: now,
    };
    yield* record([
      {
        type: "runtime-request.updated",
        payload: { ...question, status: "pending", resolvedAt: null },
      },
    ]);
    assert.deepEqual(yield* listedRuns, []);
    yield* record([
      {
        type: "runtime-request.updated",
        payload: { ...question, status: "cancelled", resolvedAt: now },
      },
    ]);
    assert.deepEqual(yield* listedRuns, []);
  }).pipe(Effect.provide(layer)),
);

it.live("reads threads from the active index and everything else by key", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const plan = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${START_FAILURES_SQL}`,
    );
    const scans = plan.map((row) => row.detail).filter((detail) => detail.startsWith("SCAN"));
    assert.lengthOf(scans, 1, plan.map((row) => row.detail).join("\n"));
    assert.include(scans[0], "orchestration_v2_projection_threads_active_shell_idx");
    const named = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${THREAD_START_FAILURES_SQL}`,
      ["[]"],
    );
    for (const { detail } of named) assert.notMatch(detail, /^SCAN (?!json_each)/);
  }).pipe(Effect.provide(layer)),
);
