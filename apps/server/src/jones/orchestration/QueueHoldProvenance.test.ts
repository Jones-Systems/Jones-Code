import { it as effectIt } from "@effect/vitest";
import { describe, expect, it } from "vite-plus/test";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { RecordedEventJson } from "../../orchestration-v2/RecordedTypes.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { insertTestEvent } from "../persistence/prunedEventLog.testkit.ts";
import { classifyAutomaticQueueHolds, readAutomaticQueueHolds } from "./QueueHoldProvenance.ts";

const now = DateTime.makeUnsafe(0);
const threadId = ThreadId.make("provenance");
const instanceId = ProviderInstanceId.make("codex");
const thread: OrchestrationV2AppThread = {
  id: threadId,
  projectId: ProjectId.make("project"),
  title: "Synthetic provenance",
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "synthetic" },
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
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  createdBy: "user",
  creationSource: "web",
};
const run = (
  id: string,
  ordinal: number,
  status: OrchestrationV2Run["status"],
): OrchestrationV2Run => ({
  id: RunId.make(id),
  threadId,
  ordinal,
  providerInstanceId: instanceId,
  modelSelection: thread.modelSelection,
  providerThreadId: ProviderThreadId.make("provider"),
  userMessageId: MessageId.make(id),
  rootNodeId: NodeId.make(id),
  activeAttemptId: RunAttemptId.make(id),
  status,
  queuePosition: status === "queued" ? ordinal : null,
  requestedAt: now,
  startedAt: status === "queued" ? null : now,
  completedAt: status === "completed" || status === "failed" ? now : null,
  checkpointId: null,
  contextHandoffId: null,
});
const stored = (
  sequence: number,
  event: OrchestrationV2DomainEvent,
  commandId: CommandId | null = null,
): OrchestrationV2StoredEvent => ({ sequence: sequence * 10, commandId, event });
const update = (
  sequence: number,
  payload: OrchestrationV2Run,
  type: "run.created" | "run.updated" = "run.updated",
  commandId: CommandId | null = null,
) =>
  stored(
    sequence,
    {
      id: EventId.make(`event:${sequence}`),
      type,
      threadId,
      runId: payload.id,
      occurredAt: now,
      payload,
    },
    commandId,
  );
function fixture({
  preparation = false,
  queuedProvider = instanceId,
  beforeStart = false,
  code = "provider_failed",
} = {}) {
  const source = {
    ...run("source", 1, beforeStart ? "starting" : "running"),
    startedAt: beforeStart ? null : now,
    ...(preparation
      ? { workspacePreparation: { type: "worktree" as const, baseRef: "main" } }
      : {}),
  };
  const queued = {
    ...run("queued", 2, "queued"),
    providerInstanceId: queuedProvider,
    modelSelection: { ...thread.modelSelection, instanceId: queuedProvider },
  };
  const held = { ...queued, queueHeld: true };
  const failed = { ...source, status: "failed" as const, completedAt: now };
  const recovery = run("recovery", 3, "completed");
  const queuedCommand = CommandId.make("queue");
  const events = [
    stored(1, {
      id: EventId.make("create"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: thread,
    }),
    update(2, source, "run.created"),
    update(3, queued, "run.created", queuedCommand),
    stored(4, {
      id: EventId.make("error"),
      type: "turn-item.updated",
      threadId,
      runId: source.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("error"),
        type: "error",
        threadId,
        runId: source.id,
        nodeId: source.rootNodeId!,
        providerThreadId: source.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "failed",
        title: "Synthetic failure",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        failure: {
          class: preparation ? "validation_error" : "provider_error",
          message: "Synthetic failure",
          code: preparation ? "workspace_preparation_failed" : code,
          retryable: false,
        },
      },
    }),
    update(5, failed),
    update(6, held),
    update(7, { ...recovery, status: "starting", completedAt: null }, "run.created"),
    update(8, recovery),
  ];
  const receipts = [
    { command_id: queuedCommand, command_type: "message.dispatch", result_sequence: 30 },
  ];
  return { source, failed, queued, held, recovery, events, receipts };
}
const eligible = (
  f: ReturnType<typeof fixture>,
  events = f.events,
  receipts = f.receipts,
  completion = events.at(-1)!,
) => [
  ...classifyAutomaticQueueHolds({
    events,
    receipts,
    candidates: [f.held],
    recovery: { type: "completion", stored: completion, current: f.recovery },
  }),
];

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeEvent = Schema.encodeSync(RecordedEventJson);

/** A turn item of the source run. */
const item = (sequence: number, payload: object, commandId: CommandId | null = null) => {
  const { event } = fixture().events[3]!;
  return stored(
    sequence,
    {
      ...event,
      id: EventId.make(`item:${sequence}`),
      payload: { ...event.payload, id: `item:${sequence}`, ...payload },
    } as OrchestrationV2DomainEvent,
    commandId,
  );
};
/** Stores the history the way the event log and the receipts table keep it. */
const recorded = Effect.fnUntraced(function* (
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
  receipts: ReturnType<typeof fixture>["receipts"],
) {
  const sql = yield* SqlClient.SqlClient;
  for (const { sequence, commandId, event } of events)
    yield* insertTestEvent({
      sequence,
      eventId: event.id,
      streamId: threadId,
      type: event.type,
      commandId,
      payload: encodeEvent(event).payload,
    });
  for (const receipt of receipts)
    yield* sql`INSERT INTO orchestration_command_receipts
      (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status)
      VALUES (${receipt.command_id}, 'thread', ${threadId}, ${receipt.command_type},
        '2026-11-01T00:00:00.000Z', ${receipt.result_sequence}, 'accepted')`;
  return sql;
});

describe("automatic queue hold recorded provenance", () => {
  it("forgets a resumed Stop but carries a later Stop across replacement rewinds", () => {
    const f = fixture();
    const stop = CommandId.make("stop");
    const first = CommandId.make("first-rewind");
    const next = CommandId.make("replacement-rewind");
    const events = [
      ...f.events.slice(0, 3),
      update(4, f.held, "run.updated", stop),
      update(5, { ...f.queued, queueHeld: false }, "run.updated", CommandId.make("resume")),
      update(6, f.held, "run.updated", first),
      update(8, f.held, "run.updated", next),
    ];
    const receipts = [
      { command_id: stop, command_type: "thread.stop", result_sequence: 40 },
      { command_id: first, command_type: "checkpoint.rollback", result_sequence: 60 },
      { command_id: next, command_type: "checkpoint.rollback", result_sequence: 80 },
    ];
    const released = () => [
      ...classifyAutomaticQueueHolds({
        events,
        receipts,
        candidates: [f.held],
        recovery: { type: "rewindEdit", requestId: next },
      }),
    ];
    expect(released()).toEqual([f.held.id]);
    receipts.push({
      command_id: CommandId.make("later-stop"),
      command_type: "thread.stop",
      result_sequence: 70,
    });
    expect(released()).toEqual([]);
  });

  it("an edit releases only the current rewind's holds and never undoes a later Stop", () => {
    const f = fixture();
    const first = CommandId.make("first-rewind");
    const next = CommandId.make("replacement-rewind");
    const events = [
      ...f.events.slice(0, 5),
      update(6, f.held, "run.updated", first),
      update(7, f.held, "run.updated", next),
    ];
    const receipts = [
      ...f.receipts,
      { command_id: first, command_type: "checkpoint.rollback", result_sequence: 60 },
      { command_id: next, command_type: "checkpoint.rollback", result_sequence: 70 },
    ];
    const released = (requestId: CommandId) => [
      ...classifyAutomaticQueueHolds({
        events,
        receipts,
        candidates: [f.held],
        recovery: { type: "rewindEdit", requestId },
      }),
    ];
    expect(released(first)).toEqual([]);
    expect(released(next)).toEqual([f.held.id]);
    receipts.push({
      command_id: CommandId.make("stop"),
      command_type: "thread.stop",
      result_sequence: 80,
    });
    expect(released(next)).toEqual([]);
    receipts.pop();
    events[5] = update(6, f.held);
    expect(released(next)).toEqual([]);
  });

  effectIt.effect.each([
    { toolCalls: 0, stopped: false, released: ["queued"] },
    { toolCalls: 4096, stopped: false, released: ["queued"] },
    { toolCalls: 4096, stopped: true, released: [] },
  ])(
    "reads the proof among $toolCalls other tool calls (stopped: $stopped)",
    ({ toolCalls, stopped, released }) =>
      Effect.gen(function* () {
        const f = fixture();
        const stop = item(4.5, {
          type: "run_interrupt_request",
          status: "completed",
          message: "",
        });
        const sql = yield* recorded(stopped ? [...f.events, stop] : f.events, f.receipts);
        const tool = item(9, { type: "command_execution", status: "completed", input: "ls" });
        yield* sql`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < ${toolCalls})
          INSERT INTO orchestration_events (sequence, event_id, aggregate_kind, stream_id, stream_version,
            event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
          SELECT 1000 + i, 'tool:' || i, 'thread', ${threadId}, 1000 + i, 'turn-item.updated',
            '2026-11-01T00:00:00.000Z', 'provider', ${encodeJson(encodeEvent(tool.event).payload)}, '{}', 2
          FROM n WHERE i <= ${toolCalls}`;
        const proved = yield* readAutomaticQueueHolds(sql, {
          threadId,
          candidates: [f.held],
          recovery: { type: "completion", stored: f.events.at(-1)!, current: f.recovery },
        });
        expect([...proved]).toEqual(released);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
  effectIt.effect("reads the proof that a Stop ended a workspace preparation", () =>
    Effect.gen(function* () {
      const f = fixture({ preparation: true, beforeStart: true });
      const interrupted = { ...f.source, status: "interrupted" as const, completedAt: now };
      const command = CommandId.make("interrupt");
      const sql = yield* recorded(
        [
          ...f.events.slice(0, 3),
          item(4, { type: "run_interrupt_request", status: "completed", message: "" }, command),
          item(
            5,
            { type: "command_execution", status: "interrupted", input: "Preparing workspace" },
            command,
          ),
          update(6, interrupted, "run.updated", command),
          update(7, f.held, "run.updated", command),
        ],
        [
          ...f.receipts,
          { command_id: command, command_type: "run.interrupt", result_sequence: 70 },
        ],
      );
      const proved = yield* readAutomaticQueueHolds(sql, {
        threadId,
        candidates: [f.held],
        recovery: { type: "preparation", current: interrupted },
      });
      expect([...proved]).toEqual([f.queued.id]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
  it("proves automatic recovery with equal timestamps using exact execution and event sequence", () => {
    const f = fixture();
    expect(eligible(f)).toEqual([f.queued.id]);
  });
  it("recognizes a cross-provider hold only for checkout loss before startup", () => {
    const queuedProvider = ProviderInstanceId.make("claudeAgent");
    const code = "checkout_source_unavailable";
    const f = fixture({ queuedProvider, beforeStart: true, code });
    expect(eligible(f)).toEqual([f.queued.id]);
    expect(eligible(fixture({ queuedProvider, code }))).toEqual([]);
    expect(
      eligible(fixture({ queuedProvider, beforeStart: true, code: "workspace_preflight_failed" })),
    ).toEqual([]);
  });
  it("retains a failure-held row acquired by a later accepted Stop without a new hold event", () => {
    const f = fixture();
    expect(
      eligible(f, f.events, [
        ...f.receipts,
        { command_id: CommandId.make("stop"), command_type: "thread.stop", result_sequence: 60 },
      ]),
    ).toEqual([]);
  });
  it("a repeated automatic true write cannot replace an earlier Stop origin", () => {
    const f = fixture();
    const events = f.events.map((event) =>
      event.sequence === 60 ? { ...event, commandId: CommandId.make("stop") } : event,
    );
    events.splice(6, 0, update(6.5, f.held));
    expect(
      eligible(f, events, [
        ...f.receipts,
        { command_id: CommandId.make("stop"), command_type: "thread.stop", result_sequence: 60 },
      ]),
    ).toEqual([]);
  });
  it("retains unexplained holds even when a later failure repeats true", () => {
    const f = fixture();
    const events = f.events.map((event) =>
      event.sequence === 30 ? update(3, f.held, "run.created", CommandId.make("queue")) : event,
    );
    expect(eligible(f, events)).toEqual([]);
  });
  it("releases only the reserved result queued behind a limit, and never past Stop", () => {
    const f = fixture();
    const commandId = CommandId.make("deliver");
    const events = [
      ...f.events.slice(0, 2),
      item(4, { failure: { class: "usage_limit", message: "Limited" } }),
      update(5, f.failed),
      update(5.5, {
        ...f.failed,
        delegatedCompletion: {
          disposition: "open",
          nextGeneration: 2,
          delivery: {
            generation: 1,
            messageId: f.held.userMessageId,
            taskIds: [NodeId.make("task")],
          },
        },
      }),
      update(6, f.held, "run.created", commandId),
      ...f.events.slice(6),
    ];
    const receipts = [
      { command_id: commandId, command_type: "message.dispatch", result_sequence: 60 },
    ];
    expect(eligible(f, events, receipts)).toEqual([f.held.id]);
    expect(
      eligible(
        f,
        events.filter((event) => event.sequence !== 55),
        receipts,
      ),
    ).toEqual([]);
    expect(eligible(f, events, [])).toEqual([]);
    expect(
      eligible(f, events, [
        ...receipts,
        { command_id: CommandId.make("stop"), command_type: "thread.stop", result_sequence: 65 },
      ]),
    ).toEqual([]);
  });
  it("a commandless hold and nearby failure without the matching root error prove nothing", () => {
    const f = fixture();
    expect(
      eligible(
        f,
        f.events.filter((event) => event.sequence !== 40),
      ),
    ).toEqual([]);
  });
  it("refuses a stale completion identity even when its timestamp and payload match", () => {
    const f = fixture();
    const completion = f.events.at(-1)!;
    expect(
      eligible(f, f.events, f.receipts, {
        ...completion,
        event: { ...completion.event, id: EventId.make("stale") },
      }),
    ).toEqual([]);
    expect(eligible(f, f.events, f.receipts, { ...completion, sequence: 9 })).toEqual([]);
  });
  it("proves recovery from the completion repeated when its checkpoint capture commits", () => {
    const f = fixture();
    const first = f.events.at(-1)!;
    const captured = update(9, { ...f.recovery, checkpointId: null });
    const events = [...f.events, captured];
    expect(eligible(f, events, f.receipts, captured)).toEqual([f.queued.id]);
    // The first completion is no longer the current one once the capture repeated it.
    expect(eligible(f, events, f.receipts, first)).toEqual([]);
    // A repeat for a different attempt is not the same execution's completion.
    const replaced = update(9, {
      ...f.recovery,
      activeAttemptId: RunAttemptId.make("replacement"),
    });
    expect(
      eligible(
        { ...f, recovery: { ...f.recovery, activeAttemptId: RunAttemptId.make("replacement") } },
        [...f.events, replaced],
        f.receipts,
        replaced,
      ),
    ).toEqual([]);
  });
  it("later bookkeeping on an earlier execution cannot demonstrate recovery", () => {
    const f = fixture();
    const earlier = run("recovery", 1, "completed");
    const events = [
      f.events[0]!,
      update(1.5, earlier, "run.created"),
      ...f.events.slice(1).filter((event) => event.sequence !== 70),
    ];
    expect(eligible({ ...f, recovery: earlier }, events)).toEqual([]);
  });
  it("retains a hold after its source attempt or current queued identity changes", () => {
    const f = fixture();
    const events = [
      ...f.events.slice(0, 6),
      update(6.5, { ...f.failed, activeAttemptId: RunAttemptId.make("replacement") }),
      ...f.events.slice(6),
    ];
    expect(eligible(f, events)).toEqual([]);
    expect([
      ...classifyAutomaticQueueHolds({
        events: f.events,
        receipts: f.receipts,
        candidates: [{ ...f.held, activeAttemptId: RunAttemptId.make("replacement") }],
        recovery: { type: "completion", stored: f.events.at(-1)!, current: f.recovery },
      }),
    ]).toEqual([]);
  });
  it("explicit preparation retry recovers only its proved cohort alongside older unknown holds", () => {
    const f = fixture({ preparation: true });
    const old = { ...run("older", 1, "queued"), queueHeld: true };
    const events = [f.events[0]!, update(1.5, old, "run.created"), ...f.events.slice(1, 6)];
    expect([
      ...classifyAutomaticQueueHolds({
        events,
        receipts: f.receipts,
        candidates: [old, f.held],
        recovery: { type: "preparation", current: f.failed },
      }),
    ]).toEqual([f.held.id]);
    expect([
      ...classifyAutomaticQueueHolds({
        events,
        receipts: [
          ...f.receipts,
          {
            command_id: CommandId.make("stop"),
            command_type: "run.interrupt",
            result_sequence: 60,
          },
        ],
        candidates: [old, f.held],
        recovery: { type: "preparation", current: f.failed },
      }),
    ]).toEqual([]);
  });
  it("retains holds when history is pruned the way the upstream pruner does", () => {
    const f = fixture();
    const head = f.events.at(-1)!;
    // Upstream keeps thread.created, running run.updated and each stream's newest event.
    const pruned = f.events.filter(
      ({ event }, index) =>
        event.type === "thread.created" ||
        (event.type === "run.updated" && event.payload.status === "running") ||
        index === f.events.length - 1,
    );
    expect(pruned.length).toBeLessThan(f.events.length);
    expect(eligible(f)).toEqual([f.queued.id]);
    expect(eligible(f, pruned, f.receipts, head)).toEqual([]);
  });
  it("retains holds with truncated history or ambiguous zero-sequence Stop receipts", () => {
    const f = fixture();
    expect(eligible(f, f.events.slice(1))).toEqual([]);
    expect(
      eligible(f, f.events, [
        ...f.receipts,
        {
          command_id: CommandId.make("unknown-stop"),
          command_type: "thread.stop",
          result_sequence: 0,
        },
      ]),
    ).toEqual([]);
  });
});
