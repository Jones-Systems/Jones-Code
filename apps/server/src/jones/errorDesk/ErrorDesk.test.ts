import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ErrorDeskRequest } from "@t3tools/contracts/jones/errorDesk";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  harness,
  providerTurn,
  readRun,
  record,
  seedThread,
  send,
  threadId,
} from "../orchestration/queuedRuns.testkit.ts";
import { pruneEventLogLikeUpstream } from "../persistence/prunedEventLog.testkit.ts";
import { makeRefusedStarts } from "../provider/RefusedStarts.ts";
import * as ErrorDesk from "./ErrorDesk.ts";
import { makePreparationFailureRecorder } from "./preparationFailures.ts";
import { FAILED_START_SQL } from "./startCollector.ts";

const environment = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
  getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
});
const layer = Layer.mergeAll(environment, ServerSettings.layerTest()).pipe(
  Layer.provideMerge(harness("error-desk")),
);

/** Each use is a new desk over the same database, as after a server restart. */
const withDesk = <A, E, R>(use: (desk: ErrorDesk.ErrorDesk["Service"]) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(ErrorDesk.ErrorDesk, use).pipe(Effect.provide(ErrorDesk.layer));
const collect = withDesk((desk) => desk.collect);
const ask = (request: ErrorDeskRequest) => withDesk((desk) => desk.handle(request));
const incidents = Effect.map(
  ask({ action: "list", includeDismissed: true, limit: 200 }),
  (response) => response.incidents!,
);

const ago = (minutes: number) =>
  Effect.map(DateTime.now, (now) => DateTime.subtract(now, { minutes }));

type Failure = Parameters<typeof makeProviderFailure>[0];

/** A run whose start failed `minutes` ago. The record is what the start service writes. */
const failStart = (
  name: string,
  failure: Failure,
  options: { readonly minutes?: number; readonly signal?: string } = {},
) =>
  Effect.gen(function* () {
    const { derive } = yield* IdAllocator.IdAllocatorV2;
    const at = yield* ago(options.minutes ?? 20);
    const run = yield* readRun((yield* send(name, "the owner")).id);
    const failed = { ...run, status: "failed" as const, completedAt: at };
    yield* record(
      [
        {
          type: "turn-item.updated",
          payload: {
            id: derive.runSignalTurnItem({
              runId: run.id,
              signal: options.signal ?? "provider-thread-load-failure",
            }),
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: run.ordinal * 100 + 50,
            status: "failed",
            title: "Provider could not start",
            startedAt: at,
            completedAt: at,
            updatedAt: at,
            type: "error",
            failure: makeProviderFailure(failure),
          },
        },
        { type: "run.updated", payload: failed },
      ],
      run.id,
    );
    return failed;
  });

const beginTurn = (runId: RunId, minutes: number, nativeId: string | null = "native-turn") =>
  Effect.gen(function* () {
    const at = yield* ago(minutes);
    const run = yield* readRun(runId);
    yield* record(
      [
        {
          type: "provider-turn.updated",
          payload: {
            ...providerTurn,
            id: ProviderTurnId.make(`turn:${runId}`),
            providerThreadId: run.providerThreadId!,
            nodeId: run.rootNodeId!,
            runAttemptId: run.activeAttemptId,
            nativeTurnRef:
              nativeId === null
                ? null
                : { driver: providerTurnDriver, nativeId, strength: "strong" as const },
            ordinal: run.ordinal,
            status: "running",
            startedAt: at,
            completedAt: null,
          },
        },
      ],
      runId,
    );
    return at;
  });
const providerTurnDriver = "codex" as NonNullable<typeof providerTurn.nativeTurnRef>["driver"];

const stale = { code: "runtime_use_workspace_replaced", class: "provider_error" } as const;

it.live("starts from now, then counts each failed start once across restarts", () =>
  Effect.gen(function* () {
    yield* seedThread();
    yield* failStart("before the desk", stale);
    yield* collect;
    yield* collect;
    assert.deepEqual(yield* incidents, []);

    const failed = yield* failStart("first", stale);
    yield* collect;
    yield* collect;
    // The run is saved again for another reason, as when a parent takes a result.
    yield* record([{ type: "run.updated", payload: failed }], failed.id);
    yield* collect;
    const [incident, ...rest] = yield* incidents;
    assert.deepEqual(rest, []);
    assert.deepInclude(incident!, {
      source: "thread_start",
      subsystem: "provider",
      stage: "provider_thread_load_failure",
      code: "runtime_use_workspace_replaced",
      driverOrPlatform: "codex",
      verdict: "fault",
      state: "recorded",
      occurrenceCount: 1,
    });
    const shown = yield* ask({ action: "show", incidentId: incident!.incidentId });
    assert.lengthOf(shown.occurrences!, 1);
    assert.deepInclude(shown.occurrences![0]!, {
      threadId,
      runId: failed.id,
      deliveryCertainty: "uncertain",
      summary: null,
    });

    // Replaying the log from the start adds nothing either.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE jones_error_desk_cursor SET last_sequence = ${
      (yield* sql<{ first: number }>`SELECT min(sequence) AS first FROM orchestration_events
        WHERE json_extract(payload_json, '$.id') = ${failed.id}`)[0]!.first
    }`;
    yield* collect;
    assert.equal((yield* incidents)[0]!.occurrenceCount, 1);
  }).pipe(Effect.provide(layer)),
);

it.live("waits for a retry, and a start that works within ten minutes is not recorded", () =>
  Effect.gen(function* () {
    yield* seedThread();
    yield* collect;
    yield* failStart("recovers", stale, { minutes: 30 });
    const retry = yield* send("retry", "the owner");
    const at = yield* beginTurn(retry.id, 25);
    yield* record(
      [{ type: "run.updated", payload: { ...retry, status: "running", startedAt: at } }],
      retry.id,
    );
    yield* collect;
    assert.deepEqual(yield* incidents, []);

    yield* record(
      [{ type: "run.updated", payload: { ...retry, status: "completed", completedAt: at } }],
      retry.id,
    );
    yield* failStart("too recent", stale, { minutes: 2 });
    yield* collect;
    assert.deepEqual(yield* incidents, []);
    assert.isAbove((yield* ask({ action: "status" })).status!.eventsBehind, 0);
  }).pipe(Effect.provide(layer)),
);

it.live("a retry that starts after the wait does not hide the fault", () =>
  Effect.gen(function* () {
    yield* seedThread();
    yield* collect;
    yield* failStart("fails", stale, { minutes: 30 });
    const late = yield* send("late", "the owner");
    const at = yield* beginTurn(late.id, 15);
    yield* record(
      [{ type: "run.updated", payload: { ...late, status: "running", startedAt: at } }],
      late.id,
    );
    yield* collect;
    assert.lengthOf(yield* incidents, 1);
  }).pipe(Effect.provide(layer)),
);

it.live("leaves out runs that began, holds, limits and stopped runs", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedThread();
    yield* collect;
    yield* failStart("held", { message: "Held." }, { signal: "provider-control-held" });
    yield* failStart("limited", { class: "usage_limit", message: "Limit." });
    const began = yield* failStart("began", stale);
    yield* beginTurn(began.id, 21);
    const stopped = yield* failStart("stopped", stale);
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'run_interrupt_request'
      WHERE run_id = ${stopped.id} AND type <> 'error'`;
    yield* collect;
    assert.deepEqual(yield* incidents, []);
  }).pipe(Effect.provide(layer)),
);

it.live("says a prompt was unsent only when a record proves it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedThread();
    yield* collect;
    // Codex had opened a turn but never confirmed it, so the prompt may have arrived.
    const unconfirmed = yield* failStart("unconfirmed", stale);
    yield* beginTurn(unconfirmed.id, 21, null);
    const refused = yield* failStart("refused", stale);
    yield* beginTurn(refused.id, 21);
    yield* makeRefusedStarts(sql).record(
      threadId,
      refused.id,
      refused.activeAttemptId ?? RunAttemptId.make("none"),
    );
    yield* collect;
    const [incident] = yield* incidents;
    const { occurrences } = yield* ask({ action: "show", incidentId: incident!.incidentId });
    assert.deepEqual(
      Object.fromEntries(occurrences!.map((row) => [row.runId, row.deliveryCertainty])),
      { [unconfirmed.id]: "uncertain", [refused.id]: "confirmed_unsent" },
    );
  }).pipe(Effect.provide(layer)),
);

it.live("names why a workspace could not be prepared, without the error's text", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const keep = makePreparationFailureRecorder(Option.some(sql));
    yield* seedThread();
    const cause = {
      _tag: "ThreadLaunchError",
      operation: "provision-worktree",
      cause: Object.assign(new Error("ENOENT: /home/jane/secret"), { code: "ENOENT" }),
    };
    // Nothing is kept until the desk records.
    yield* keep({ runId: RunId.make("early"), cause });
    yield* collect;
    const failed = yield* failStart(
      "prepares",
      {
        code: "workspace_preparation_failed",
        message: "/home/jane/secret",
        class: "validation_error",
      },
      // The cause is saved just before the failure, so the failure here is the later one.
      { minutes: 20 },
    );
    yield* keep({ runId: failed.id, cause });
    yield* sql`UPDATE jones_error_desk_preparations
      SET recorded_at = ${DateTime.formatIso(yield* ago(21))}`;
    assert.deepEqual(
      yield* sql`SELECT run_id, stage, cause_code FROM jones_error_desk_preparations`,
      [{ run_id: failed.id, stage: "provision-worktree", cause_code: "ENOENT" }],
    );
    yield* collect;
    const [incident] = yield* incidents;
    assert.deepInclude(incident!, {
      subsystem: "workspace",
      stage: "prepare_provision_worktree",
      code: "enoent",
      verdict: "fault",
    });
    const shown = yield* ask({ action: "show", incidentId: incident!.incidentId });
    assert.equal(shown.occurrences![0]!.deliveryCertainty, "confirmed_unsent");
    for (const table of ["incidents", "occurrences", "preparations"])
      assert.notInclude(
        JSON.stringify(yield* sql`SELECT * FROM ${sql(`jones_error_desk_${table}`)}`),
        "jane",
      );
  }).pipe(Effect.provide(layer)),
);

it.live("ignores errors from threads the desk started and from their children", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const desk = ThreadId.make("thread:desk");
    yield* seedThread({ id: desk });
    yield* seedThread({
      lineage: { parentThreadId: desk, relationshipToParent: "subagent", rootThreadId: desk },
    });
    yield* collect;
    const seed = yield* ask({ action: "report", requestId: "seed", summary: "A known fault" });
    yield* sql`INSERT INTO jones_error_desk_threads
      VALUES (${desk}, ${seed.incident!.incidentId}, '2027-01-01T00:00:00.000Z')`;
    yield* failStart("child of the desk", stale);
    yield* collect;
    assert.lengthOf(yield* incidents, 1);
    for (const reporter of [desk, threadId]) {
      const refused = yield* Effect.flip(
        ask({ action: "report", requestId: `from ${reporter}`, summary: "Me", threadId: reporter }),
      );
      assert.equal(refused._tag === "ErrorDeskRefused" && refused.code, "desk_thread");
    }
  }).pipe(Effect.provide(layer)),
);

it.live("a dropped connection becomes a fault on its third failed run", () =>
  Effect.gen(function* () {
    yield* seedThread();
    yield* collect;
    const verdicts = [];
    for (const name of ["one", "two", "three"]) {
      yield* failStart(name, { class: "transport_error", message: "socket hang up" });
      yield* collect;
      verdicts.push((yield* incidents)[0]!.verdict);
    }
    assert.deepEqual(verdicts, ["unknown", "unknown", "fault"]);
  }).pipe(Effect.provide(layer)),
);

it.live("turning the desk off forgets its place, and its own trouble only shows in status", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* seedThread();
    yield* collect;
    yield* settings.updateSettings({ errorDesk: { mode: "off" } });
    yield* collect;
    const refused = yield* Effect.flip(ask({ action: "report", requestId: "off", summary: "x" }));
    assert.equal(refused._tag === "ErrorDeskRefused" && refused.code, "recording_off");
    yield* failStart("while off", stale);
    yield* settings.updateSettings({ errorDesk: { mode: "record" } });
    yield* collect;
    yield* collect;
    assert.deepEqual(yield* incidents, []);

    yield* withDesk((desk) =>
      Effect.gen(function* () {
        yield* failStart("while broken", stale);
        yield* sql`ALTER TABLE jones_error_desk_occurrences RENAME TO hidden_occurrences`;
        yield* desk.collect;
        yield* sql`ALTER TABLE hidden_occurrences RENAME TO jones_error_desk_occurrences`;
        const { status } = yield* desk.handle({ action: "status" });
        assert.equal(status!.lastFailure?.reason, "database");
        assert.equal(status!.openIncidents, 0);
        yield* desk.collect;
        assert.equal((yield* desk.handle({ action: "status" })).status!.openIncidents, 1);
      }),
    );
  }).pipe(Effect.provide(layer)),
);

it.live("carries on past a pruned failure", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedThread();
    yield* collect;
    yield* failStart("pruned", stale);
    const kept = yield* failStart("kept", stale);
    const [{ first } = { first: 0 }] = yield* sql<{ first: number }>`
      SELECT min(sequence) AS first FROM orchestration_events
      WHERE json_extract(payload_json, '$.id') = ${kept.id}`;
    yield* pruneEventLogLikeUpstream(first - 1);
    yield* collect;
    const [incident] = yield* incidents;
    const shown = yield* ask({ action: "show", incidentId: incident!.incidentId });
    assert.deepEqual(
      shown.occurrences!.map((row) => row.runId),
      [kept.id],
    );
    assert.equal((yield* ask({ action: "status" })).status!.eventsBehind, 0);
  }).pipe(Effect.provide(layer)),
);

it.live("reads one failed start through indexes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const plan = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${FAILED_START_SQL}`,
      ["run", "attempt", "a", "b"],
    );
    for (const { detail } of plan) assert.notMatch(detail, /^SCAN (?!CONSTANT)/);
  }).pipe(Effect.provide(layer)),
);
