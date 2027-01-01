import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { makeStore, type RecordedOccurrence } from "./store.ts";

const occurrence = (operationId: string): RecordedOccurrence => ({
  source: "thread_start",
  subsystem: "workspace",
  stage: "prepare_create_thread",
  code: "sqlite_5",
  driverOrPlatform: "codex",
  verdict: "fault",
  operationId,
  environmentId: "env-1",
  installedVersion: "1.0.0",
  installedSha: null,
  deliveryCertainty: "confirmed_unsent",
  threadId: "thread",
  runId: operationId,
  summary: null,
  occurredAt: "2027-01-01T00:00:00.000Z",
});
const all = { includeDismissed: true, limit: 200 };

it.effect("1,000 concurrent repeats, each sent twice, make one incident", () =>
  Effect.gen(function* () {
    const store = makeStore(yield* SqlClient.SqlClient);
    const names = Array.from({ length: 1_000 }, (_, index) => `run-${index}`);
    yield* Effect.forEach([...names, ...names], (name) => store.record(occurrence(name)), {
      concurrency: 16,
      discard: true,
    });
    const incidents = yield* store.list(all);
    assert.lengthOf(incidents, 1);
    assert.equal(incidents[0]!.occurrenceCount, 1_000);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("the fault decides the incident; the host, build, thread and time do not", () =>
  Effect.gen(function* () {
    const store = makeStore(yield* SqlClient.SqlClient);
    yield* store.record(occurrence("one"));
    yield* store.record({
      ...occurrence("two"),
      environmentId: "env-2",
      installedVersion: "2.0.0",
      installedSha: "abc",
      threadId: "other",
      occurredAt: "2026-12-31T00:00:00.000Z",
    });
    yield* store.record({ ...occurrence("three"), driverOrPlatform: "claudeAgent" });
    const incidents = yield* store.list(all);
    assert.deepEqual(incidents.map((incident) => incident.occurrenceCount).toSorted(), [1, 2]);
    const both = incidents.find((incident) => incident.occurrenceCount === 2)!;
    assert.equal(both.firstSeenAt, "2026-12-31T00:00:00.000Z");
    assert.equal(both.lastSeenAt, "2027-01-01T00:00:00.000Z");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a linked incident keeps counting; a dismissed one stays closed and a repeat reopens",
  () =>
    Effect.gen(function* () {
      const store = makeStore(yield* SqlClient.SqlClient);
      const first = (yield* store.record(occurrence("one")))!;
      const prUrl = "https://github.com/example/repo/pull/1";
      yield* store.setState(first.incidentId, { state: "pr_open", prUrl });
      const linked = (yield* store.record(occurrence("two")))!;
      assert.deepInclude(linked, { state: "pr_open", prUrl, occurrenceCount: 2 });

      yield* store.setState(first.incidentId, { state: "dismissed" });
      const again = (yield* store.record(occurrence("three")))!;
      assert.deepInclude(again, {
        episode: 2,
        priorIncidentId: first.incidentId,
        state: "recorded",
        occurrenceCount: 1,
      });
      const closed = yield* store.setState(first.incidentId, { state: "pr_open", prUrl });
      assert.equal(closed!.state, "dismissed");
      assert.lengthOf(yield* store.list({ ...all, includeDismissed: false }), 1);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
