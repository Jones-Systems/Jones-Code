/* oxlint-disable t3code/no-mock-soup-in-tests -- one thread service stands in for the snapshot and live tail around a real event store */
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { OrchestratorProjectionError } from "../../orchestration-v2/Orchestrator.ts";
import type { RecordedLifecycleEvent } from "../../orchestration-v2/RecordedTypes.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { THREAD_RESUME_MAX_REPLAY_EVENTS } from "../../orchestration-v2/ThreadStream.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { subscribeOrchestrationV2Thread } from "../../ws.ts";

const now = DateTime.makeUnsafe("2026-12-24T00:00:00.000Z");
const threadId = ThreadId.make("thread:resume-replay");
const runId = RunId.make("run:resume-replay");
const instanceId = ProviderInstanceId.make("codex");

const thread: RecordedLifecycleEvent = {
  id: EventId.make("resume-replay:base"),
  type: "thread.metadata-updated",
  threadId,
  occurredAt: now,
  payload: {
    id: threadId,
    projectId: ProjectId.make("project:resume-replay"),
    title: "Resume",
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
  },
};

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

const layerStore = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const snapshotRequested = Symbol("snapshot requested");

/** Resumes a client that missed `missed`: the events it receives, or that it was sent a snapshot. */
const resumeAfter = (missed: ReadonlyArray<RecordedLifecycleEvent>) =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const [base] = yield* store.appendAgentEvents({ events: [thread] });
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
