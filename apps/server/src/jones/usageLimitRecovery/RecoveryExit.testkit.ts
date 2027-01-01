import { assert } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProviderTurnId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { makeUsageLimitRecoveryStore } from "./Store.ts";

export const openRecoveries = Effect.fnUntraced(function* (threadId: ThreadId) {
  const store = makeUsageLimitRecoveryStore(yield* SqlClient.SqlClient);
  return yield* store.listOpenForThread(threadId);
});

// These recovery fixtures do not run a provider. Publish its completion through the real sink.
export const completeAndSettle = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = run.threadId;
  const { attempts } = yield* orchestrator.getThreadProjection(threadId);
  const attempt = attempts.find((entry) => entry.id === run.activeAttemptId)!;
  const at = yield* DateTime.now;
  const providerTurnId = ProviderTurnId.make(`turn:${run.id}`);
  const event = (name: string) => ({
    id: EventId.make(`${run.id}:exit:${name}`),
    threadId,
    runId: run.id,
    occurredAt: at,
  });
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        ...event("turn"),
        type: "provider-turn.updated",
        payload: {
          id: providerTurnId,
          providerThreadId: run.providerThreadId!,
          nodeId: attempt.rootNodeId,
          runAttemptId: attempt.id,
          nativeTurnRef: {
            driver: ProviderDriverKind.make("codex"),
            nativeId: run.id,
            strength: "strong",
          },
          ordinal: run.ordinal,
          status: "completed",
          startedAt: at,
          completedAt: at,
        },
      },
      {
        ...event("attempt"),
        type: "run-attempt.updated",
        payload: {
          ...attempt,
          providerTurnId,
          status: "completed",
          startedAt: at,
          completedAt: at,
        },
      },
      {
        ...event("run"),
        type: "run.updated",
        payload: { ...run, status: "completed", startedAt: at, completedAt: at },
      },
    ],
  });
  yield* orchestrator.recoverUsageLimitObligations;
  assert.isEmpty(yield* openRecoveries(threadId));
  yield* orchestrator.dispatch({
    type: "thread.auto-settle",
    commandId: CommandId.make(`${threadId}:settle-after-recovery`),
    threadId,
    snapshotAt: (yield* orchestrator.getThreadProjection(threadId)).thread.updatedAt,
  });
  assert.equal(
    (yield* orchestrator.getThreadProjection(threadId)).thread.settledOverride,
    "settled",
  );
});

export const completeNewWorkAndSettle = Effect.fnUntraced(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const messageId = MessageId.make(`${threadId}:new-input`);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`${threadId}:new-input`),
    threadId,
    messageId,
    text: "Check the current result.",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "start_immediately" },
  });
  const next = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
  assert.equal(next.userMessageId, messageId);
  assert.equal(next.status, "starting");
  yield* completeAndSettle(next);
});
