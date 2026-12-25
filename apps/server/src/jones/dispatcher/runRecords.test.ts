import { assert, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DispatcherRunUsage } from "@t3tools/contracts/jones/dispatcher";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../../persistence/Sqlite.ts";
import { recordRunLineage } from "../ingressProvenance/store.ts";
import type { ObservedDispatcherRun } from "./DispatcherRunTelemetry.ts";
import { maintainRuns, readRuns, saveRun } from "./runRecords.ts";

const layer = Layer.fresh(Sqlite.layerMemory);
const first = ThreadId.make("first-dispatcher");
const second = ThreadId.make("second-dispatcher");
const instanceId = ProviderInstanceId.make("codex");
const at = (minutes: number) => DateTime.makeUnsafe(minutes * 60_000);

const finished = (id: string, threadId: ThreadId, minutes: number): OrchestrationV2Run => ({
  id: RunId.make(id),
  threadId,
  ordinal: 1,
  providerInstanceId: instanceId,
  providerThreadId: null,
  modelSelection: { instanceId, model: "gpt-requested" },
  userMessageId: MessageId.make("message:" + id),
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  requestedAt: at(minutes),
  startedAt: at(minutes),
  completedAt: at(minutes + 1),
  checkpointId: null,
  contextHandoffId: null,
});
const unwatched = (run: OrchestrationV2Run): ObservedDispatcherRun => ({
  run,
  runClass: "owner_route",
  outcome: "completed",
  observedModel: null,
  completeObservation: false,
  usage: null,
});
const usage: DispatcherRunUsage = {
  startingContextTokens: null,
  endingContextTokens: 1_200,
  discoveryCalls: 1,
  discoveryResultBytes: null,
  discoveryByTool: { t3_thread_search: { calls: 1, resultBytes: null } },
  sendCalls: 1,
  launchCalls: 0,
  timeToFirstSendMs: 400,
  timeToFirstLaunchMs: null,
};

const bindAt = Effect.fn("test.bindAt")(function* (
  threadId: ThreadId,
  revision: number,
  minutes: number,
) {
  const result = JSON.stringify({
    revision,
    binding: { threadId, updatedAt: DateTime.formatIso(at(minutes)) },
  });
  yield* (yield* SqlClient.SqlClient)`
    INSERT INTO jones_dispatcher_requests (client_request_id, request_digest, result_json)
    VALUES (${"bind-" + revision}, 'digest', ${result})
  `;
});

it.effect("keeps unknown usage unknown until a watched run replaces it", () =>
  Effect.gen(function* () {
    yield* bindAt(first, 1, 0);
    const run = finished("run", first, 1);
    yield* recordRunLineage({
      runId: run.id,
      threadId: first,
      rootIngressId: "ingress",
      channel: "mobile_ui",
      trustTier: "interactive_authenticated",
      originLabel: "Mobile",
      parentRunId: null,
      viaTool: null,
      recordedAt: DateTime.formatIso(at(1)),
    });
    const unknown = {
      runId: run.id,
      threadId: first,
      completedAt: "1970-01-01T00:02:00.000Z",
      runClass: "owner_route",
      outcome: "completed",
      ingressChannel: "mobile_ui",
      providerInstanceId: instanceId,
      requestedModel: "gpt-requested",
      observedModel: null,
      onRetiredThread: false,
      completeObservation: false,
      usage: null,
      durationMs: 60_000,
    };
    yield* saveRun(unwatched(run));
    assert.deepEqual(yield* readRuns(10), [unknown]);

    const watched = { observedModel: "gpt-actual", completeObservation: true, usage };
    yield* saveRun({ ...unwatched(run), ...watched });
    yield* saveRun(unwatched(run));
    assert.deepEqual(yield* readRuns(10), [{ ...unknown, ...watched }]);
  }).pipe(Effect.provide(layer)),
);

it.effect("marks only runs requested after their Dispatcher was replaced", () =>
  Effect.gen(function* () {
    yield* bindAt(first, 1, 0);
    yield* bindAt(second, 2, 10);
    // This run started before the replacement and ended after it.
    const spanning = { ...finished("spanning", first, 9), completedAt: at(12) };
    for (const run of [spanning, finished("late", first, 13), finished("current", second, 14)])
      yield* saveRun(unwatched(run));
    const flags = (yield* readRuns(10)).map((row) => [row.runId, row.onRetiredThread]);
    assert.deepEqual(flags, [
      ["current", false],
      ["late", true],
      ["spanning", false],
    ]);
    assert.lengthOf(yield* readRuns(1), 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps 90 days of runs and no more than the newest 5,000", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const day = 24 * 60;
    yield* TestClock.setTime(100 * day * 60_000);
    yield* saveRun(unwatched(finished("expired", first, 9 * day)));
    yield* saveRun(unwatched(finished("kept", first, 11 * day)));
    const nothingMissed = {
      getRun: () => Effect.die("no Dispatcher was ever bound"),
      getMessagesById: () => Effect.die("no Dispatcher was ever bound"),
    };
    yield* maintainRuns(nothingMissed);
    assert.deepEqual(
      (yield* readRuns(10)).map(({ runId }) => runId),
      [RunId.make("kept")],
    );

    yield* sql`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
      INSERT INTO jones_dispatcher_runs
      SELECT 'newer-' || i, thread_id, ${DateTime.formatIso(at(99 * day))}, run_class, outcome,
             ingress_channel, provider_instance_id, requested_model, observed_model,
             on_retired_thread, complete_observation, usage_json, duration_ms
      FROM jones_dispatcher_runs, n
    `;
    yield* maintainRuns(nothingMissed);
    const [left] = yield* sql<{ total: number; kept: number }>`
      SELECT COUNT(*) AS total, SUM(run_id = 'kept') AS kept FROM jones_dispatcher_runs
    `;
    assert.deepEqual(left, { total: 5_000, kept: 0 });
  }).pipe(Effect.provide(layer)),
);
