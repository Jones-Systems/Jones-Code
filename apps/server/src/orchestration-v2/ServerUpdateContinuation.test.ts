import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "./ProjectionStore.ts";
import {
  clearProviderSessionContinuationMarkers,
  markOptedInProviderSessionsForContinuation,
  markRunningProviderSessionsForContinuation,
} from "./ServerUpdateContinuation.ts";
import { continuationLayer, seedRunningThread } from "./ServerUpdateContinuation.testkit.ts";

const optedInProject = ProjectId.make("project:update-continuation:opted-in");
const optedOutProject = ProjectId.make("project:update-continuation:opted-out");

const layer = continuationLayer;
const settingsLayer = layer({
  projectSettingsOverrides: { [optedOutProject]: { continueThreadsAfterServerUpdate: false } },
});

interface MarkerRow {
  readonly effect_id: string;
  readonly thread_id: string;
  readonly status: string;
  readonly source_run_id: string;
  readonly prepared_for_restart: number;
  readonly continue_without_preference: number;
}

const markerRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<MarkerRow>`SELECT effect_id, thread_id, status,
      json_extract(payload_json, '$.sourceRunId') AS source_run_id,
      json_extract(payload_json, '$.preparedForRestart') AS prepared_for_restart,
      json_extract(payload_json, '$.continueWithoutPreference') AS continue_without_preference
    FROM orchestration_v2_effect_outbox
    WHERE command_id GLOB 'command:server-update-prepare:*'
      AND effect_type = 'provider-runtime.continue'
    ORDER BY thread_id`;
});

it.effect("marks only opted-in running threads through EventSink and clears their markers", () =>
  Effect.gen(function* () {
    const optedIn = yield* seedRunningThread("opted-in", optedInProject);
    yield* seedRunningThread("opted-out", optedOutProject);

    const marked = yield* markOptedInProviderSessionsForContinuation;

    assert.deepEqual(marked, [optedIn.threadId]);
    const rows = yield* markerRows;
    assert.deepEqual(
      rows.map(({ effect_id: _, ...row }) => row),
      [
        {
          thread_id: optedIn.threadId,
          status: "pending",
          source_run_id: optedIn.runId,
          prepared_for_restart: 1,
          continue_without_preference: 0,
        },
      ],
    );
    // A repeated preparation reuses the pending marker instead of adding another.
    assert.deepEqual(yield* markOptedInProviderSessionsForContinuation, [optedIn.threadId]);
    assert.deepEqual(
      (yield* markerRows).map((row) => row.effect_id),
      [rows[0]!.effect_id],
    );

    yield* clearProviderSessionContinuationMarkers(marked);
    assert.deepEqual(
      (yield* markerRows).map((row) => row.status),
      ["cancelled"],
    );
  }).pipe(Effect.provide(settingsLayer)),
);

it.effect(
  "marks every running thread and upgrades an opted-in marker to continue without preference",
  () =>
    Effect.gen(function* () {
      const optedIn = yield* seedRunningThread("opted-in", optedInProject);
      const optedOut = yield* seedRunningThread("opted-out", optedOutProject);
      yield* markOptedInProviderSessionsForContinuation;
      const [prior] = yield* markerRows;

      const marked = yield* markRunningProviderSessionsForContinuation;

      assert.sameMembers([...marked], [optedIn.threadId, optedOut.threadId]);
      const rows = yield* markerRows;
      assert.deepEqual(
        rows.map((row) => [row.thread_id, row.status, row.continue_without_preference]),
        [
          [optedIn.threadId, "pending", 1],
          [optedOut.threadId, "pending", 1],
        ],
      );
      // The opted-in marker is updated in place rather than duplicated.
      assert.equal(rows[0]!.effect_id, prior!.effect_id);

      yield* clearProviderSessionContinuationMarkers(marked);
      assert.deepEqual(
        (yield* markerRows).map((row) => row.status),
        ["cancelled", "cancelled"],
      );
    }).pipe(Effect.provide(settingsLayer)),
);

it.effect("rolls back every marker in a preparation that fails part way", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const first = yield* seedRunningThread("a-first", optedInProject);
    yield* markOptedInProviderSessionsForContinuation;
    const second = yield* seedRunningThread("b-second", optedInProject);
    // Preparation visits threads in recovery order; the upgrade below must precede the failure.
    assert.deepEqual(
      [...(yield* projections.getRecoveryThreadIds("runtime"))],
      [first.threadId, second.threadId],
    );
    // SQLite triggers cannot bind parameters; the fixture's thread ID is a fixed literal.
    yield* sql.unsafe(`CREATE TEMP TRIGGER fail_second_marker
      BEFORE INSERT ON orchestration_v2_effect_outbox
      WHEN NEW.thread_id = '${second.threadId}'
      BEGIN SELECT RAISE(ABORT, 'synthetic marker failure'); END`);

    const failure = yield* Effect.flip(markRunningProviderSessionsForContinuation);

    assert.equal(failure._tag, "EventSinkWriteError");
    assert.include(Cause.pretty(Cause.fail(failure)), "synthetic marker failure");
    // The first thread's upgrade and any second marker rolled back with the failed write.
    assert.deepEqual(
      (yield* markerRows).map((row) => [
        row.thread_id,
        row.status,
        row.continue_without_preference,
      ]),
      [[first.threadId, "pending", 0]],
    );
  }).pipe(Effect.provide(layer())),
);
