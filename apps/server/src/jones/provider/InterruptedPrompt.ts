import type { RunId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { UNCONFIRMED_PROMPT_TITLE } from "@t3tools/contracts/jones/interruptedPrompt";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import type * as Outbox from "../../orchestration-v2/EffectOutbox.ts";
import type * as Sink from "../../orchestration-v2/EventSink.ts";
import type {
  ProjectionRuntimeRecoveryState,
  ProjectionStoreV2Shape,
} from "../../orchestration-v2/ProjectionStore.ts";
import { isHandoffResume } from "../orchestration/WorkspaceInterrupt.ts";

/** Recovery already told the user that this cut start is not confirmed. */
export const isUnconfirmedPrompt = (item: OrchestrationV2TurnItem) =>
  item.status === "cancelled" && item.title === UNCONFIRMED_PROMPT_TITLE;

/** A prompt somebody wrote. Notifications, results and the server's own messages stay hidden. */
const isWrittenPrompt = (message: OrchestrationV2ConversationMessage) =>
  message.createdBy !== "system" &&
  message.creationSource !== "server" &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined;

/**
 * Proves that no worker ever took the steering restart that gave `run` its current prompt. The
 * cancelled outbox row keeps its claim count, and its command must have created the run's active
 * attempt and carried this message. Any doubt leaves the prompt unconfirmed.
 */
export const makeUnclaimedRestartProof =
  (ports: {
    readonly outbox: Pick<Outbox.EffectOutboxV2Shape, "listByThreadId">;
    readonly receipts: Pick<Receipts.CommandReceiptStoreV2Shape, "getByCommandId">;
    readonly sink: Pick<Sink.EventSinkV2Shape, "readByCommandId">;
  }) =>
  (run: OrchestrationV2Run, message: OrchestrationV2ConversationMessage) =>
    Effect.gen(function* () {
      if (
        run.activeAttemptId === null ||
        message.id !== run.userMessageId ||
        message.runId !== run.id ||
        !isWrittenPrompt(message)
      )
        return false;
      const starts = (yield* ports.outbox.listByThreadId(run.threadId)).filter(
        ({ request }) =>
          (request.type === "provider-turn.start" || request.type === "provider-turn.restart") &&
          request.runId === run.id,
      );
      const read = Effect.fnUntraced(function* (row: (typeof starts)[number]) {
        const receipt = Option.getOrUndefined(yield* ports.receipts.getByCommandId(row.commandId));
        const events = yield* ports.sink
          .readByCommandId({ commandId: row.commandId })
          .pipe(Stream.runCollect);
        return { receipt, events };
      });
      let proved = false;
      for (const row of starts) {
        if (row.request.type !== "provider-turn.restart") continue;
        const { receipt, events } = yield* read(row);
        const createdAttempt = events.some(
          ({ event }) =>
            event.type === "run-attempt.created" &&
            event.payload.id === run.activeAttemptId &&
            event.payload.runId === run.id &&
            event.payload.reason === "steering_restart",
        );
        if (!createdAttempt) continue;
        if (
          proved ||
          row.status !== "cancelled" ||
          row.attemptCount !== 0 ||
          row.leaseOwner !== null ||
          row.completedAt === null ||
          row.nativeCreationExecutionReference !== undefined ||
          receipt?.status !== "accepted" ||
          receipt.threadId !== run.threadId ||
          receipt.resultSequence !== events.at(-1)?.sequence ||
          !events.some(
            ({ event }) =>
              event.type === "message.updated" &&
              event.payload.id === message.id &&
              event.payload.runId === run.id,
          )
        )
          return false;
        // Another start that is not clearly older would be a second chance to send it.
        if (starts.some((other) => other.id !== row.id && other.createdAt >= row.createdAt))
          return false;
        proved = true;
      }
      return proved;
    }).pipe(Effect.catchCause(() => Effect.succeed(false)));

/** A workspace continuation the queue promoted, whose start recovery can still prove unsent. */
export const promotedHandoffResume = (
  startCandidates: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) =>
  startCandidates.find(
    (run) =>
      run.status === "starting" &&
      messages.some((message) => message.id === run.userMessageId && isHandoffResume(message)),
  );

/** Back to the front of the queue, where the committed handoff starts it again. */
export const requeuedHandoffResume = (run: OrchestrationV2Run): OrchestrationV2Run => {
  const { queueHeld: _held, steerWhenReadyRunId: _steer, ...resume } = run;
  return { ...resume, status: "queued", queuePosition: 1 };
};

export interface InterruptedPrompts {
  readonly items: ReadonlyArray<Extract<OrchestrationV2TurnItem, { type: "user_message" }>>;
  readonly itemIds: ReadonlySet<TurnItemId>;
  /** Runs whose prompt may or may not have reached the provider. */
  readonly unconfirmedRunIds: ReadonlySet<RunId>;
}

/**
 * What recovery writes on the prompts of the starts it is about to cancel. An unclaimed steering
 * restart waits again as an unread steer, which the startup requeue holds for the user. Any other
 * cut start stays in the conversation as not confirmed, and nothing sends it again.
 */
export const recoverInterruptedPrompts = Effect.fn("InterruptedPrompt.recover")(function* <
  E,
  R,
>(input: {
  readonly projection: Pick<
    ProjectionRuntimeRecoveryState,
    "thread" | "attempts" | "nodes" | "providerTurns" | "runtimeRequests"
  >;
  readonly cutRuns: ReadonlyArray<OrchestrationV2Run>;
  readonly projections: Pick<ProjectionStoreV2Shape, "getMessagesById" | "getThreadRecords">;
  readonly stopRequested: (run: OrchestrationV2Run) => Effect.Effect<boolean, E, R>;
  readonly provesUnclaimedRestart: ReturnType<typeof makeUnclaimedRestartProof> | undefined;
  readonly now: DateTime.Utc;
}) {
  const { projection, projections, now } = input;
  const items: Array<InterruptedPrompts["items"][number]> = [];
  const unconfirmedRunIds = new Set<RunId>();
  // A question or approval from the turn proves that the provider has the prompt.
  const askingNodeIds = new Set(projection.runtimeRequests.map(({ nodeId }) => nodeId));
  // A continuation the server sent itself has its own recovery and is no prompt to copy.
  const cut = input.cutRuns.filter(
    (run) =>
      run.status === "starting" &&
      run.restartContinuationOfRunId === undefined &&
      run.usageLimitContinuationOfRunId === undefined &&
      run.manualContinuationOfRunId === undefined &&
      !projection.providerTurns.some((turn) => turn.runAttemptId === run.activeAttemptId) &&
      !projection.nodes.some((node) => node.runId === run.id && askingNodeIds.has(node.id)),
  );
  if (cut.length > 0) {
    const messages = yield* projections.getMessagesById(
      projection.thread.id,
      cut.map((run) => run.userMessageId),
    );
    const { turnItems } = yield* projections.getThreadRecords(projection.thread.id, ["turnItems"], {
      turnItemTypes: ["user_message"],
      turnItemRunIds: cut.map((run) => run.id),
    });
    for (const run of cut) {
      const message = messages.get(run.userMessageId);
      const item = turnItems.find(
        (candidate) =>
          candidate.type === "user_message" &&
          candidate.runId === run.id &&
          candidate.messageId === run.userMessageId,
      );
      if (
        message === undefined ||
        item?.type !== "user_message" ||
        !isWrittenPrompt(message) ||
        (yield* input.stopRequested(run))
      )
        continue;
      const restarted =
        projection.attempts.find(({ id }) => id === run.activeAttemptId)?.reason ===
        "steering_restart";
      if (
        restarted &&
        (yield* input.provesUnclaimedRestart?.(run, message) ?? Effect.succeed(false))
      ) {
        items.push({ ...item, status: "pending", completedAt: null, updatedAt: now });
        continue;
      }
      unconfirmedRunIds.add(run.id);
      items.push({
        ...item,
        // Clients and search hide a queued turn that never started.
        inputIntent: item.inputIntent === "queued_turn" ? "turn_start" : item.inputIntent,
        status: "cancelled",
        title: UNCONFIRMED_PROMPT_TITLE,
        completedAt: now,
        updatedAt: now,
      });
    }
  }
  return {
    items,
    itemIds: new Set(items.map(({ id }) => id)),
    unconfirmedRunIds,
  } satisfies InterruptedPrompts;
});

export const unconfirmedPromptNotice = (trigger: "startup" | "shutdown") => ({
  title: UNCONFIRMED_PROMPT_TITLE,
  message: `Interrupted before confirmation, not confirmed sent. The server ${
    trigger === "startup" ? "restarted" : "shut down"
  } while this message was starting. The agent may not have received it. Copy the message to send it again.`,
});
