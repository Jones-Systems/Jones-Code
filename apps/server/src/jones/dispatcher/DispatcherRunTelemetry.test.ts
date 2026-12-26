import {
  EventId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  makeDispatcherRunTelemetry,
  type ObservedDispatcherRun,
} from "./DispatcherRunTelemetry.ts";
import type { DispatcherRunUsage } from "@t3tools/contracts/jones/dispatcher";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { recordRunLineage } from "../ingressProvenance/store.ts";
import { maintainRuns, readRuns, saveRun } from "./runRecords.ts";

const threadId = ThreadId.make("private-thread");
const runId = RunId.make("private-run");
const providerThreadId = ProviderThreadId.make("private-conversation");
const providerSessionId = ProviderSessionId.make("private-session");
const providerInstanceId = ProviderInstanceId.make("codex");
const started = DateTime.makeUnsafe(5_000);
const done = DateTime.makeUnsafe(5_600);
const run: OrchestrationV2Run = {
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId,
  providerThreadId,
  modelSelection: { instanceId: providerInstanceId, model: "codex-test" },
  userMessageId: MessageId.make("private-message"),
  rootNodeId: null,
  activeAttemptId: null,
  status: "running",
  requestedAt: started,
  startedAt: started,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
};

function fixture() {
  const telemetry = makeDispatcherRunTelemetry();
  let sequence = 0;
  const observe = (type: OrchestrationV2DomainEvent["type"], payload: unknown) =>
    telemetry.observeEvent({
      sequence: ++sequence,
      commandId: null,
      event: {
        type,
        payload,
        threadId,
        runId,
        occurredAt: started,
        id: EventId.make("private-event"),
      } as OrchestrationV2DomainEvent,
    });
  telemetry.bind(threadId);
  observe("provider-thread.updated", { id: providerThreadId, providerSessionId });
  observe("provider-turn.updated", {
    providerThreadId,
    tokenUsage: { usedTokens: 900, updatedAt: DateTime.formatIso(started) },
  });
  observe("message.updated", {
    id: run.userMessageId,
    role: "user",
    createdBy: "user",
    text: "private-prompt",
  });
  return {
    telemetry,
    observe,
    begin: (tool: string, time = 5_020) =>
      telemetry.beginTool({ threadId, providerSessionId }, tool, time),
    complete: () => observe("run.updated", { ...run, status: "completed", completedAt: done }),
  };
}

describe("Dispatcher run telemetry", () => {
  it("attributes actual UTF-8 results to the original run across completion and rebinding", () => {
    const { telemetry, observe, begin, complete } = fixture();
    observe("run.created", run);
    expect(begin("tool_call")).toBeUndefined();
    expect(
      telemetry.beginTool({ threadId, providerSessionId: "stale" }, "t3_thread_send", 5_010),
    ).toBeUndefined();
    begin("t3_thread_read")!({ kind: "input" });
    const discovery = begin("t3_thread_read")!;
    begin("t3_thread_search")!({ kind: "result", value: {} });
    begin("t3_thread_send", 5_100)!({ kind: "result", value: {} });
    begin("t3_thread_launch", 5_200)!({ kind: "result", value: {} });
    observe("provider-turn.updated", {
      providerThreadId,
      tokenUsage: { usedTokens: 1050, updatedAt: DateTime.formatIso(done) },
    });
    observe("provider-turn.updated", {
      providerThreadId: "other",
      tokenUsage: { usedTokens: 99999, updatedAt: DateTime.formatIso(done) },
    });
    expect(complete()).toBeUndefined();
    telemetry.bind(ThreadId.make("replacement"));
    const record = discovery({ kind: "result", value: "é" });
    expect(record).toEqual({
      run: { ...run, status: "completed", completedAt: done },
      runClass: "owner_launch",
      outcome: "completed",
      observedModel: null,
      completeObservation: true,
      usage: {
        startingContextTokens: 900,
        endingContextTokens: 1050,
        discoveryCalls: 2,
        discoveryResultBytes: 6,
        discoveryByTool: {
          t3_thread_read: { calls: 1, resultBytes: 4 },
          t3_thread_search: { calls: 1, resultBytes: 2 },
        },
        sendCalls: 1,
        launchCalls: 1,
        timeToFirstSendMs: 100,
        timeToFirstLaunchMs: 200,
      },
    });
    expect(JSON.stringify(record)).not.toContain("private-prompt");
    expect(discovery({ kind: "result", value: "again" })).toBeUndefined();
    expect(complete()).toBeUndefined();
  });

  it("deduplicates terminal rewrites and treats an unobserved start and unavailable bytes as partial evidence", () => {
    const { observe, begin, complete } = fixture();
    observe("run.updated", run);
    begin("t3_routing_index")!({ kind: "unavailable" });
    expect(complete()).toMatchObject({
      completeObservation: false,
      usage: { discoveryCalls: 1, discoveryResultBytes: null, startingContextTokens: 900 },
    });
    expect(complete()).toBeUndefined();
  });

  it("reports the model the provider named for the account that ran it", () => {
    const observedOn = (account: string) => {
      const { observe, complete } = fixture();
      observe("run.created", run);
      observe("provider-thread.updated", {
        id: providerThreadId,
        providerSessionId,
        runtimeIdentity: {
          requested: { providerInstanceId: account, model: "codex-test" },
          observed: { model: { status: "observed", value: "codex-actual" } },
        },
      });
      return complete()?.observedModel;
    };
    expect(observedOn("codex")).toBe("codex-actual");
    expect(observedOn("codex_other")).toBeNull();
  });
});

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
