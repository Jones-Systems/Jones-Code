/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, it } from "@effect/vitest";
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
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { OrchestratorProjectionError } from "../../orchestration-v2/Orchestrator.ts";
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

const message = (index: number, text: string, streaming: boolean): RecordedLifecycleEvent => ({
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
): RecordedLifecycleEvent => ({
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
    ordinal: 1,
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

const snapshotRequested = Symbol("snapshot requested");

/** Resumes a client that missed `missed`: the events it receives, or that it was sent a snapshot. */
const resumeAfter = (missed: ReadonlyArray<RecordedLifecycleEvent>) =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const [base] = yield* store.appendAgentEvents({ events: [metadataUpdate("base")] });
    const stored = yield* store.appendAgentEvents({ events: missed });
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
    return { ...result, bodyReads, stored: stored.map(({ sequence }) => sequence) };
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
