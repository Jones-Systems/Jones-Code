/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it, vi } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { applyOrchestrationV2ProjectionEvent } from "../../../../../packages/client-runtime/src/state/orchestrationV2Projection.ts";
import {
  makeMessage,
  makeRun,
  makeTurnItem,
  runEvent,
  turnItemUpdatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import { OrchestratorProjectionError } from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type { RecordedLifecycleEvent } from "../../orchestration-v2/RecordedTypes.ts";
import { THREAD_RESUME_MAX_REPLAY_EVENTS } from "../../orchestration-v2/ThreadStream.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { subscribeOrchestrationV2Thread } from "../../ws.ts";

const now = DateTime.makeUnsafe("2026-11-17T00:00:00.000Z");
const threadId = ThreadId.make("thread:private-replay");
const projectId = ProjectId.make("project:private-replay");
const instanceId = ProviderInstanceId.make("codex");

const thread = (title: string): OrchestrationV2AppThread => ({
  id: threadId,
  projectId,
  title,
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "synthetic" },
  createdBy: "user",
  creationSource: "web",
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  deletedAt: null,
  settledAt: null,
  settledOverride: null,
  lastVisitedAt: null,
});

const metadataUpdate = (title: string): RecordedLifecycleEvent => ({
  id: EventId.make(`private-replay:${title}`),
  type: "thread.metadata-updated",
  threadId,
  occurredAt: now,
  payload: thread(title),
});

// Receiving-era shared-ledger preflight rows, at the positions receiving committed them.
// Their payloads are deliberately undecodable: replay must exclude these rows in SQL, not
// decode them and drop them afterwards.
const insertHistoricalPreflight = Effect.fn("privateReplay.test.preflight")(function* (
  type: "legacy-bootstrap.preflight-intent" | "legacy-bootstrap.preflight-outcome",
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly sequence: number }>`
    INSERT INTO orchestration_events (
      event_id, aggregate_kind, stream_id, stream_version, event_type,
      occurred_at, actor_kind, payload_json, metadata_json, application_event_version
    ) VALUES (
      ${`private-replay:${type}`}, 'thread', ${threadId},
      COALESCE((SELECT MAX(stream_version) + 1 FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}), 0),
      ${type}, ${DateTime.formatIso(now)}, 'server', '{}', '{}', 2
    ) RETURNING sequence
  `;
  if (row === undefined) return yield* Effect.die("Historical preflight position required");
  return row.sequence;
});

// A row the event store itself would not write: a newer server's event, or a malformed one.
interface RawEvent {
  readonly rawType: string;
  readonly payload: string;
}
let rawEvents = 0;
const insertRaw = Effect.fn("privateReplay.test.insertRaw")(function* (event: RawEvent) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly sequence: number }>`
    INSERT INTO orchestration_events (
      event_id, aggregate_kind, stream_id, stream_version, event_type,
      occurred_at, actor_kind, payload_json, metadata_json, application_event_version
    ) VALUES (
      ${`raw:${++rawEvents}`}, 'thread', ${threadId},
      COALESCE((SELECT MAX(stream_version) + 1 FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}), 0),
      ${event.rawType}, ${DateTime.formatIso(now)}, 'server', ${event.payload}, '{}', 2
    ) RETURNING sequence
  `;
  return row!.sequence;
});

const layerStore = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect("private preflight rows neither consume the resume replay limit nor reach the wire", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const [base] = yield* store.appendAgentEvents({ events: [metadataUpdate("base")] });
    const cursor = base!.sequence;
    yield* insertHistoricalPreflight("legacy-bootstrap.preflight-intent");
    // Exactly the replay limit of public rows; counting either private row would exceed it.
    const publics = yield* store.appendAgentEvents({
      events: Array.from({ length: THREAD_RESUME_MAX_REPLAY_EVENTS }, (_, index) =>
        metadataUpdate(`public-${index}`),
      ),
    });
    const outcome = yield* insertHistoricalPreflight("legacy-bootstrap.preflight-outcome");
    // The high-water includes the private outcome, so live resumes after it.
    const highWater = yield* store.latestAgentSequence(threadId);
    assert.equal(highWater, outcome);

    const liveFrom: Array<number | undefined> = [];
    let liveSequence = 0;
    const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
      ensureLegacyTranscript: () => Effect.void,
      getThreadSnapshot: () => Effect.die("Private preflight must not force a snapshot"),
      getThreadSnapshotWindow: () => Effect.die("Private preflight must not force a snapshot"),
      getThreadShell: () => Effect.die("Replay holds no creation event"),
      streamStoredEventsFrom: (input) => {
        liveFrom.push(input?.afterSequence);
        return store.streamApplicationEvents({ afterSequence: input?.afterSequence ?? 0 }).pipe(
          Stream.filter((event): event is OrchestrationV2StoredEvent => "event" in event),
          Stream.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
        );
      },
    });
    const items = yield* subscribeOrchestrationV2Thread({
      threadId,
      afterSequence: cursor,
      requestCompletionMarker: true,
      acceptCompactThreadVisits: true,
    }).pipe(
      Effect.flatMap((stream) =>
        stream.pipe(
          Stream.tap((item) =>
            item.kind === "synchronized"
              ? store.appendAgentEvents({ events: [metadataUpdate("live")] }).pipe(
                  Effect.tap((stored) =>
                    Effect.sync(() => {
                      liveSequence = stored[0]!.sequence;
                    }),
                  ),
                  Effect.flatMap(store.publishCommitted),
                )
              : Effect.void,
          ),
          Stream.takeUntil((item) => item.kind === "event" && item.sequence === liveSequence),
          Stream.runCollect,
        ),
      ),
      Effect.provide(threads),
    );

    const frames = Array.from(items);
    assert.deepEqual(
      frames.map((item) => item.kind),
      [
        ...Array.from({ length: THREAD_RESUME_MAX_REPLAY_EVENTS }, () => "event"),
        "synchronized",
        "event",
      ],
    );
    assert.deepEqual(
      frames.flatMap((item) => (item.kind === "event" ? [item.sequence] : [])),
      [...publics.map((stored) => stored.sequence), liveSequence],
    );
    assert.isFalse(
      frames.some(
        (item) => item.kind === "event" && item.event.type.startsWith("legacy-bootstrap."),
      ),
    );
    assert.deepEqual(liveFrom, [highWater]);
  }).pipe(Effect.scoped, Effect.provide(layerStore)),
);

const runId = RunId.make("run:resume-replay");

const message = (index: number, text: string, streaming: boolean): OrchestrationV2DomainEvent => ({
  id: EventId.make(`resume-replay:message:${index}`),
  type: "message.updated",
  threadId,
  runId,
  occurredAt: now,
  payload: {
    id: MessageId.make("message:answer"),
    threadId,
    runId,
    nodeId: null,
    createdBy: "agent",
    creationSource: "provider",
    role: "assistant",
    text,
    attachments: [],
    streaming,
    createdAt: now,
    updatedAt: now,
  },
});

const command = (
  index: number,
  item: string,
  status: "running" | "completed",
  ordinal = 1,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`resume-replay:command:${index}`),
  type: "turn-item.updated",
  threadId,
  runId,
  occurredAt: now,
  payload: {
    id: TurnItemId.make(item),
    type: "command_execution",
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status,
    title: null,
    startedAt: now,
    completedAt: status === "completed" ? now : null,
    updatedAt: now,
    input: "synthetic",
    output: `output ${index}`,
  },
});

const range = (length: number) => Array.from({ length }, (_, index) => index);

/** Bytes of JSON text SQLite is asked to parse from here on, over the test's one connection. */
const countJsonBytes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const prepare = vi.spyOn(NodeSqlite.DatabaseSync.prototype, "prepare");
  yield* sql`SELECT ${"find the connection"} AS "probe", ${rawEvents} AS "unique"`;
  const connection = prepare.mock.contexts[0] as NodeSqlite.DatabaseSync | undefined;
  prepare.mockRestore();
  if (connection === undefined) return yield* Effect.die("The test connection is required");
  const parser = new NodeSqlite.DatabaseSync(":memory:");
  yield* Effect.addFinalizer(() => Effect.sync(() => parser.close()));
  let bytes = 0;
  for (const name of ["json_extract", "json_type"]) {
    const builtin = parser.prepare(`SELECT ${name}(?, ?) AS "value"`);
    connection.function(name, { deterministic: true }, (json, path) => {
      if (typeof json === "string") bytes += json.length;
      return builtin.get(json, path)!.value!;
    });
  }
  return () => bytes;
});

const snapshotRequested = Symbol("snapshot requested");

/** Resumes a client that missed `missed`: the events it receives, or that it was sent a snapshot. */
const resumeAfter = (missed: ReadonlyArray<RecordedLifecycleEvent | RawEvent>) =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const [base] = yield* store.appendAgentEvents({ events: [metadataUpdate("base")] });
    const stored: Array<number> = [];
    for (const event of missed) {
      if ("rawType" in event) stored.push(yield* insertRaw(event));
      else stored.push((yield* store.appendAgentEvents({ events: [event] }))[0]!.sequence);
    }
    const jsonBytes = yield* countJsonBytes;
    let bodyReads = 0;
    const result = yield* subscribeOrchestrationV2Thread({
      threadId,
      afterSequence: base!.sequence,
      requestCompletionMarker: true,
      acceptCompactThreadVisits: true,
    }).pipe(
      Effect.flatMap((stream) =>
        stream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.runCollect,
        ),
      ),
      Effect.map((items) => ({
        mode: "replay" as const,
        sequences: Array.from(items).flatMap((item) =>
          item.kind === "event" ? [item.sequence] : [],
        ),
      })),
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(OrchestrationEventStore.OrchestrationEventStore, {
            ...store,
            readAgentEvents: (input) => {
              bodyReads += 1;
              return store.readAgentEvents(input);
            },
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            ensureLegacyTranscript: () => Effect.void,
            getThreadSnapshot: () => Effect.die(snapshotRequested),
            getThreadSnapshotWindow: () => Effect.die(snapshotRequested),
            getThreadShell: () => Effect.die(snapshotRequested),
            streamStoredEventsFrom: () =>
              Stream.never.pipe(
                Stream.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
              ),
          }),
        ),
      ),
      Effect.catchDefect((defect) =>
        defect === snapshotRequested
          ? Effect.succeed({ mode: "snapshot" as const, sequences: [] })
          : Effect.die(defect),
      ),
    );
    return { ...result, bodyReads, stored, jsonBytes: jsonBytes() };
  }).pipe(Effect.scoped, Effect.provide(layerStore));

it.effect("a long streamed gap replays when it merges to a few events", () =>
  Effect.gen(function* () {
    const updates = THREAD_RESUME_MAX_REPLAY_EVENTS * 3;
    const result = yield* resumeAfter([
      ...range(updates).map((index) => message(index, `text ${index}`, true)),
      message(updates, "done", false),
      command(0, "item:command", "completed"),
    ]);
    assert.equal(result.mode, "replay");
    // The last streaming update, the finished message and the command.
    assert.deepEqual(result.sequences, result.stored.slice(-3));
  }),
);

it.effect("the replay limit still applies to events that cannot merge", () =>
  Effect.gen(function* () {
    const completed = (count: number) =>
      range(count).map((index) => command(index, `item:${index}`, "completed"));
    const fits = yield* resumeAfter(completed(THREAD_RESUME_MAX_REPLAY_EVENTS));
    assert.equal(fits.mode, "replay");
    const over = yield* resumeAfter(completed(THREAD_RESUME_MAX_REPLAY_EVENTS + 1));
    // Decoding the bodies first would slow the snapshot this gap ends in.
    assert.deepInclude(over, { mode: "snapshot", bodyReads: 0 });
  }),
);

it.effect("updates that alternate between two running commands are counted unmerged", () =>
  Effect.gen(function* () {
    const result = yield* resumeAfter(
      range(THREAD_RESUME_MAX_REPLAY_EVENTS + 2).map((index) =>
        command(index, `item:${index % 2}`, "running"),
      ),
    );
    assert.deepInclude(result, { mode: "snapshot", bodyReads: 0 });
  }),
);

it.effect("a gap over the raw payload limit still sends a snapshot, however well it merges", () =>
  Effect.gen(function* () {
    const result = yield* resumeAfter(
      range(200).map((index) => message(index, "x".repeat(6_000), true)),
    );
    assert.deepInclude(result, { mode: "snapshot", bodyReads: 0 });
  }),
);

it.effect("an unknown stored event that is not JSON is skipped, not measured", () =>
  Effect.gen(function* () {
    const unknown = { rawType: "newer-server.event", payload: "not JSON" };
    const result = yield* resumeAfter([
      ...range(THREAD_RESUME_MAX_REPLAY_EVENTS - 1).map((index) =>
        message(index, `text ${index}`, true),
      ),
      unknown,
      message(THREAD_RESUME_MAX_REPLAY_EVENTS, "done", false),
    ]);
    assert.lengthOf(result.stored, THREAD_RESUME_MAX_REPLAY_EVENTS + 1);
    assert.equal(result.mode, "replay");
    assert.deepEqual(result.sequences, [result.stored.at(-3), result.stored.at(-1)]);
  }),
);

it.effect("a gap that cannot be measured sends a snapshot instead of failing the resume", () =>
  Effect.gen(function* () {
    const result = yield* resumeAfter([
      ...range(THREAD_RESUME_MAX_REPLAY_EVENTS + 1).map((index) =>
        message(index, `text ${index}`, true),
      ),
      { rawType: "turn-item.updated", payload: "not JSON" },
    ]);
    assert.deepInclude(result, { mode: "snapshot", bodyReads: 0 });
  }),
);

it.effect("a malformed event inside the first count sends a snapshot too", () =>
  Effect.gen(function* () {
    const result = yield* resumeAfter([
      ...range(THREAD_RESUME_MAX_REPLAY_EVENTS).map((index) =>
        message(index, `text ${index}`, true),
      ),
      { rawType: "turn-item.updated", payload: "not JSON" },
    ]);
    assert.lengthOf(result.stored, THREAD_RESUME_MAX_REPLAY_EVENTS + 1);
    assert.deepInclude(result, { mode: "snapshot", bodyReads: 0 });
  }),
);

it.effect("a thread recreated late in a long gap is still noticed", () =>
  Effect.gen(function* () {
    const result = yield* resumeAfter([
      ...range(THREAD_RESUME_MAX_REPLAY_EVENTS * 2).map((index) =>
        message(index, `text ${index}`, true),
      ),
      {
        id: EventId.make("resume-replay:created"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread("recreated"),
      },
    ]);
    assert.deepInclude(result, { mode: "snapshot", bodyReads: 0 });
  }),
);

it.effect("a gap over the raw payload limit is refused before SQLite parses its later bodies", () =>
  Effect.gen(function* () {
    const small = range(THREAD_RESUME_MAX_REPLAY_EVENTS + 1).map((index) =>
      message(index, "small", true),
    );
    const baseline = yield* resumeAfter(small);
    assert.equal(baseline.mode, "replay");
    assert.isAbove(baseline.jsonBytes, 0);

    const large = "x".repeat(64 * 1024);
    const bodies = yield* resumeAfter([
      ...small,
      ...range(800).map((index) => message(small.length + index, large, true)),
    ]);
    assert.deepInclude(bodies, { mode: "snapshot", bodyReads: 0, jsonBytes: 0 });

    // Every event that shares a prompt is sent with it, so few stored bytes can restore to many.
    const anchor = { rawType: "subagent.updated", payload: `{"id":"agent","prompt":"${large}"}` };
    const prompts = yield* resumeAfter([
      anchor,
      ...small,
      ...range(100).map(() => ({
        rawType: "subagent.updated",
        // The base event is the store's first row, so the anchor is its second.
        payload: '{"id":"agent","status":"running","promptSequence":2}',
      })),
    ]);
    assert.deepInclude(prompts, { mode: "snapshot", bodyReads: 0 });
    // The anchor is read where it is stored, once per field, and never again for its references.
    assert.isBelow(prompts.jsonBytes, 12 * large.length);
  }),
);

it.effect("a client that resumes a mixed history ends where a fresh page starts", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const commit = Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2DomainEvent>) {
      const stored = yield* store.appendAgentEvents({ events });
      for (const event of events) yield* projections.apply(event);
      return stored;
    });
    const run = makeRun(threadId, runId, now, { status: "running" });
    const answer = (index: number, text: string, streaming: boolean) => [
      message(index, text, streaming),
      turnItemUpdatedEvent(
        `resume-replay:answer:${index}`,
        makeTurnItem(threadId, TurnItemId.make("item:answer"), now, {
          type: "assistant_message",
          runId,
          ordinal: 3,
          messageId: MessageId.make("message:answer"),
          text,
          streaming,
          status: streaming ? "running" : "completed",
        }),
      ),
    ];
    const base = yield* commit([
      {
        id: EventId.make("resume-replay:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread("mixed"),
      },
      runEvent("resume-replay:run", "run.created", run),
      command(0, "item:command", "running", 2),
    ]);
    let client = (yield* projections.getThreadSnapshot(threadId)).projection;

    const queued = MessageId.make("message:queued");
    yield* commit([
      ...range(70).map((index) => command(index + 1, "item:command", "running", 2)),
      command(71, "item:command", "completed", 2),
      ...range(80).flatMap((index) => answer(index, `text ${index}`, true)),
      // A prompt queued while the answer is still streaming.
      {
        id: EventId.make("resume-replay:queued"),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: makeMessage(threadId, queued, now, { role: "user", text: "next" }),
      },
      turnItemUpdatedEvent(
        "resume-replay:queued-item",
        makeTurnItem(threadId, TurnItemId.make("item:queued"), now, {
          type: "user_message",
          ordinal: 4,
          messageId: queued,
          createdBy: "user",
          creationSource: "web",
          inputIntent: "queued_turn",
          attachments: [],
          text: "next",
          status: "completed",
        }),
      ),
    ]);
    yield* insertRaw({ rawType: "newer-server.event", payload: "not JSON" });
    yield* commit([
      ...answer(80, "done", false),
      runEvent("resume-replay:run-done", "run.updated", {
        ...run,
        status: "completed",
        completedAt: now,
      }),
    ]);

    let duringReplay: number | undefined;
    const subscribe = (afterSequence?: number) =>
      subscribeOrchestrationV2Thread({
        threadId,
        ...(afterSequence === undefined ? {} : { afterSequence }),
        requestCompletionMarker: true,
        acceptCompactThreadVisits: true,
      }).pipe(
        Effect.flatMap((stream) =>
          stream.pipe(
            Stream.takeUntil((item) =>
              afterSequence === undefined
                ? item.kind === "snapshot"
                : item.kind === "event" && item.sequence === duringReplay,
            ),
            Stream.runCollect,
          ),
        ),
        Effect.map((items) => Array.from(items)),
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(OrchestrationEventStore.OrchestrationEventStore, {
              ...store,
              readAgentEvents: (input) =>
                store.readAgentEvents(input).pipe(
                  // One more item lands while the missed events are being read.
                  Stream.onStart(
                    Effect.gen(function* () {
                      const stored = yield* commit([
                        turnItemUpdatedEvent(
                          "resume-replay:late",
                          makeTurnItem(threadId, TurnItemId.make("item:late"), now, {
                            type: "assistant_message",
                            ordinal: 5,
                            messageId: MessageId.make("message:late"),
                            text: "late",
                            streaming: false,
                            status: "completed",
                          }),
                        ),
                      ]);
                      duringReplay = stored[0]!.sequence;
                      yield* store.publishCommitted(stored);
                    }).pipe(Effect.orDie),
                  ),
                ),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              ensureLegacyTranscript: () => Effect.void,
              getThreadSnapshot: () => projections.getThreadSnapshot(threadId).pipe(Effect.orDie),
              streamStoredEventsFrom: (input) =>
                store.streamApplicationEvents({ afterSequence: input?.afterSequence ?? 0 }).pipe(
                  Stream.filter((event): event is OrchestrationV2StoredEvent => "event" in event),
                  Stream.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
                ),
            }),
          ),
        ),
      );
    const resumed = yield* subscribe(base.at(-1)!.sequence);
    assert.isFalse(resumed.some((item) => item.kind === "snapshot"));
    const received = resumed.flatMap((item) => (item.kind === "event" ? [item] : []));
    assert.isBelow(received.length, 12);
    for (const { event } of received) client = applyOrchestrationV2ProjectionEvent(client, event)!;

    const page = (yield* subscribe()).find((item) => item.kind === "snapshot");
    if (page?.kind !== "snapshot" || !("projection" in page)) {
      return yield* Effect.die("A fresh page is required");
    }
    const fresh = page.projection;
    // Clients keep messages in arrival order and place them by turn item; the page sorts them.
    const byId = <T extends { readonly id: string }>(entities: ReadonlyArray<T>) =>
      entities.toSorted((left, right) => left.id.localeCompare(right.id));
    assert.deepEqual(
      { ...client, messages: byId(client.messages) },
      { ...fresh, messages: byId(fresh.messages) },
    );
    assert.deepEqual(
      client.visibleTurnItems.map(({ sourceItemId }) => String(sourceItemId)),
      ["item:command", "item:answer", "item:queued", "item:late"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provideMerge(layerStore),
      ),
    ),
  ),
);
