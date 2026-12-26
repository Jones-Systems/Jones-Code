import { expect } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Replay from "../../../testkit/ProviderReplayHarness.ts";

/**
 * What reaches the queue first once the first turn has ended: its own run-end reaction, a recovery
 * scan, the delayed reaction to cancelling another waiting turn, or a managed mode change.
 */
export type FirstQueueReaction = "terminal" | "recovery" | "cancellation" | "mode_change";

// Feed the actual start-service notice into the persisted terminal-event reactor.
// No effect worker or provider session runs in this isolated in-memory runtime.
// Without an error the first turn completes.
export const assertTerminalQueueReaction = (
  error: Extract<OrchestrationV2TurnItem, { type: "error" }> | null,
  driver: "codex" | "claudeAgent",
  worktreePath: string | null,
  firstReaction: FirstQueueReaction,
  expected: "hold" | "start",
) => {
  const instanceId = ProviderInstanceId.make(driver);
  const queuedInstanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "synthetic" };
  const firstTurnEnded = Deferred.makeUnsafe<void>();
  const layer = Replay.layerWithRegistry(
    { name: "pre-session-failure-queue" },
    ProviderAdapterRegistry.layerFromAdapters(
      ["codex", "claudeAgent"].map((kind) => ({
        instanceId: ProviderInstanceId.make(kind),
        driver: ProviderDriverKind.make(kind),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("Pre-session queue hold must not open a provider"),
      })),
    ),
    {
      runEffectWorker: false,
      // The queue follows a mode change only where a managed limit exists.
      ...(firstReaction === "mode_change"
        ? {
            managedPolicy: {
              schemaVersion: 1,
              organization: "Example Corp",
              limits: { maxRuntimeMode: "full-access" },
            },
          }
        : {}),
      // Leave the first turn's end committed but its run-end subscriber pending.
      wrapEventSink: (sink) => ({
        ...sink,
        stream: (input) =>
          firstReaction === "terminal" || input?.eventType !== "run.updated"
            ? sink.stream(input)
            : firstReaction === "cancellation"
              ? sink.stream(input).pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "run.updated" && event.payload.status === "cancelled",
                  ),
                  Stream.tap(() => Deferred.await(firstTurnEnded)),
                )
              : Stream.never,
      }),
    },
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("pre-session-queue");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("queue:create"),
      threadId,
      projectId: ProjectId.make("synthetic"),
      title: "Synthetic start failure",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
      createdBy: "user",
      creationSource: "web",
    });
    for (const [id, text] of [
      ["start", "First turn"],
      ["queued-1", "First waiting message"],
      ["queued-2", "Second waiting message"],
      ...(firstReaction === "cancellation"
        ? ([["cancelled", "Withdrawn waiting message"]] as const)
        : []),
    ] as const) {
      // Sent later, so its place among the messages is not a tie.
      if (id === "cancelled") yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`queue:${id}`),
        threadId,
        messageId: MessageId.make(`queue:${id}`),
        text,
        attachments: [],
        modelSelection:
          id === "queued-1" ? { ...modelSelection, instanceId: queuedInstanceId } : modelSelection,
        dispatchMode: { type: id === "start" ? "start_immediately" : "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    }
    const original = yield* orchestrator.getThreadProjection(threadId);
    const [source, first, second] = original.runs;
    expect(original.thread.worktreePath).toBe(worktreePath);
    expect(source).toMatchObject({
      status: "starting",
      startedAt: null,
      providerInstanceId: instanceId,
    });
    expect(first).toMatchObject({ status: "queued", providerInstanceId: queuedInstanceId });
    expect(second?.status).toBe("queued");
    yield* sink.write({
      events: [
        {
          id: EventId.make("queue:existing-hold"),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: { ...second!, queueHeld: true },
        },
      ],
    });
    const withdrawn = original.runs[3];
    if (withdrawn !== undefined) {
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("queue:cancel-other"),
        threadId,
        runId: withdrawn.id,
      });
    }
    const before = yield* orchestrator.getThreadProjection(threadId);
    const startsBefore = (yield* outbox.listByThreadId(threadId)).filter(
      (row) => row.request.type === "provider-turn.start",
    );
    expect(startsBefore).toHaveLength(1);
    const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
    yield* sink.write({
      events: [
        ...(error === null
          ? []
          : [
              {
                id: EventId.make("queue:failure"),
                type: "turn-item.updated" as const,
                threadId,
                occurredAt: now,
                payload: {
                  ...error,
                  id: TurnItemId.make("queue:failure"),
                  threadId,
                  runId: source!.id,
                  nodeId: source!.rootNodeId,
                  providerThreadId: source!.providerThreadId,
                },
              },
            ]),
        {
          id: EventId.make("queue:terminal"),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload:
            error === null
              ? { ...source!, status: "completed", startedAt: now, completedAt: now }
              : { ...source!, status: "failed", completedAt: now },
        },
      ],
    });
    if (firstReaction !== "terminal") {
      const committed = yield* orchestrator.getThreadProjection(threadId);
      expect(committed.runs[0]?.status).toBe(error === null ? "completed" : "failed");
      expect(committed.runs[1]).toEqual(first);
    }
    if (firstReaction === "recovery") {
      expect(yield* orchestrator.resumeQueuedRuns).toBe(1);
    } else if (firstReaction === "mode_change") {
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("queue:mode-change"),
        threadId,
        runtimeMode: "approval-required",
      });
    } else {
      yield* Deferred.succeed(firstTurnEnded, undefined);
      yield* sink.stream({ threadId, afterSequence }).pipe(
        Stream.filter(
          ({ event }) => event.type === "run.updated" && event.payload.id === first!.id,
        ),
        Stream.take(1),
        Stream.runDrain,
      );
    }
    // Read before a recovery scan, which would commit the hold itself.
    const reacted = yield* orchestrator.getThreadProjection(threadId);
    expect(reacted.runs[1]).toMatchObject(
      expected === "start" ? { status: "starting" } : { status: "queued", queueHeld: true },
    );
    expect(yield* orchestrator.resumeQueuedRuns).toBe(0);
    const after = yield* orchestrator.getThreadProjection(threadId);
    expect(after.messages).toEqual(before.messages);
    if (expected === "start") {
      expect(after.runs[1]).toMatchObject({ id: first!.id, status: "starting" });
      expect(after.runs[2]).toEqual(before.runs[2]);
      return;
    }
    expect(after.runs.map((r) => [r.id, r.ordinal, r.status, r.queueHeld === true])).toEqual([
      [source!.id, source!.ordinal, "failed", false],
      [first!.id, first!.ordinal, "queued", true],
      [second!.id, second!.ordinal, "queued", true],
      ...(withdrawn === undefined ? [] : [[withdrawn.id, withdrawn.ordinal, "cancelled", false]]),
    ]);
    expect(after.turnItems.filter((item) => item.type === "user_message")).toEqual(
      before.turnItems.filter((item) => item.type === "user_message"),
    );
    expect(
      after.turnItems.some((item) => item.runId === first!.id || item.runId === second!.id),
    ).toBe(false);
    expect(
      (yield* outbox.listByThreadId(threadId)).filter(
        (row) => row.request.type === "provider-turn.start",
      ),
    ).toEqual(startsBefore);
    yield* orchestrator.dispatch({
      type: "queued-run.start",
      commandId: CommandId.make("queue:explicit-start"),
      threadId,
      runId: first!.id,
    });
    const resumed = yield* orchestrator.getThreadProjection(threadId);
    const successor = resumed.runs.find((run) => run.id === first!.id)!;
    expect(successor).toMatchObject({
      status: "starting",
      providerInstanceId: queuedInstanceId,
    });
    expect(resumed.runs.find((run) => run.id === second!.id)).toMatchObject({
      status: "queued",
      queueHeld: false,
    });
    if (firstReaction === "recovery") {
      yield* sink.write({
        events: [
          {
            id: EventId.make("queue:successor-completed"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...successor, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      expect(yield* orchestrator.resumeQueuedRuns).toBe(1);
      const next = yield* orchestrator.getThreadProjection(threadId);
      expect(next.runs.find((run) => run.id === second!.id)?.status).toBe("starting");
    }
  }).pipe(Effect.scoped, Effect.provide(layer));
};
