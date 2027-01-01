import * as StartRefusals from "../jones/startRefusal/Store.ts";
import { CommandId, type MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import type { CommandReceiptV2 } from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { EventSinkStreamError } from "./EventSink.ts";
import { LiveStreamBufferError } from "./LiveStreamBudget.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { delegatedCompletionText, isSettledMailboxSteer } from "./NotificationMailbox.ts";
import {
  wakeSteerRedeliveryId,
  wakeSteerSettlementId,
  wakeSteerUnconfirmedId,
} from "../jones/orchestration/DelegatedWakeDelivery.ts";
import { makeClaudeWakeRead } from "../jones/orchestration/ClaudeWakeRead.ts";
import { forkParked } from "../serverActivation.ts";

const CONTINUATION_MESSAGE_TEXT = "Background task completed.";

export function isAcceptedQueuedCancellation(
  receipt: Option.Option<CommandReceiptV2>,
  threadId: ThreadId,
  commandId: CommandId,
  eventSequence: number,
): boolean {
  return (
    Option.isSome(receipt) &&
    receipt.value.commandId === commandId &&
    (receipt.value.commandType === "queued-run.cancel" ||
      receipt.value.commandType === "thread.stop" ||
      receipt.value.commandType === "run.interrupt") &&
    receipt.value.status === "accepted" &&
    receipt.value.threadId === threadId &&
    receipt.value.resultSequence >= eventSequence
  );
}

const isSinkStreamError = Schema.is(EventSinkStreamError);
const isBufferOverflow = Schema.is(LiveStreamBufferError);

export const readContinuationTerminal = Effect.fn(
  "ProviderContinuationService.readContinuationTerminal",
)(function* (
  streamEvents: ThreadManagementService.ThreadManagementService["Service"]["streamStoredEventsFrom"],
  created: OrchestrationV2Run,
  creationSequence: number,
) {
  let afterSequence = creationSequence;
  let continuouslyQueued = created.status === "queued" && created.startedAt === null;
  const ended = yield* Effect.suspend(() =>
    streamEvents({ threadId: created.threadId, afterSequence, eventType: "run.updated" }).pipe(
      Stream.dropWhile(({ event, sequence }) => {
        afterSequence = sequence;
        if (
          event.type !== "run.updated" ||
          event.threadId !== created.threadId ||
          event.payload.id !== created.id
        )
          return true;
        if (ThreadManagementService.isTerminalRunStatus(event.payload.status)) return false;
        continuouslyQueued &&=
          event.payload.status === "queued" &&
          event.payload.startedAt === null &&
          event.payload.activeAttemptId === created.activeAttemptId &&
          event.payload.userMessageId === created.userMessageId;
        return true;
      }),
      Stream.runHead,
    ),
  ).pipe(
    // oxlint-disable-next-line t3code/no-unbounded-retry -- legacy Jones retry is bounded by its caller's lifetime
    Effect.retry({
      schedule: Schedule.spaced("100 millis"),
      while: (error) =>
        error._tag === "OrchestratorDomainEventStreamError" &&
        isSinkStreamError(error.cause) &&
        isBufferOverflow(error.cause.cause),
    }),
  );
  return { ended, continuouslyQueued };
});

// The provider already has a buffered wake's text, so the stored copy can be cut to fit a message.
function bufferedWakeText(text: string): string {
  const expanded = expandAssistantCitationsForProvider(text);
  if (expanded.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS) return text;
  const note = `\n\n[Shortened from ${expanded.length.toLocaleString("en-US")} characters. The agent received the full text.]`;
  return `${graphemePrefix(expanded, PROVIDER_SEND_TURN_MAX_INPUT_CHARS - note.length)}${note}`;
}
function currentDelegatedCompletionDelivery(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "providerTurns">,
  completion: NonNullable<
    ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
  >,
) {
  const sourceRun = projection.runs.find((candidate) => candidate.id === completion.parentRunId);
  const delivery = sourceRun?.delegatedCompletion?.delivery;
  const alreadyDispatched = projection.messages.some(
    (message) => message.id === completion.messageId,
  );
  if (
    sourceRun?.delegatedCompletion?.disposition !== "open" ||
    delivery === null ||
    delivery === undefined ||
    delivery.generation !== completion.generation ||
    delivery.messageId !== completion.messageId ||
    (alreadyDispatched &&
      (completion.steerRecovery === undefined ||
        !isSettledMailboxSteer(projection, completion.messageId)))
  ) {
    return undefined;
  }
  return delivery;
}

function delegatedCompletionRetryKey(
  request: ProviderContinuationRequests.ProviderContinuationRequest,
  completion: NonNullable<
    ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
  >,
): string {
  return `${request.threadId}:${completion.parentRunId}:${completion.generation}:${completion.messageId}`;
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const refusalProof = yield* Effect.serviceOption(StartRefusals.StartRefusals);
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    // The attempts of a delivery are shared by every request for it.
    const retryAttempts = new Map<string, number>();
    const delayedRetryKeys = new Set<string>();
    const readWake = yield* makeClaudeWakeRead();
    const continuations = yield* KeyedLock.makeRunner<ThreadId>();

    const nextRetryDelay = (key: string) => {
      const attempt = retryAttempts.get(key) ?? 0;
      retryAttempts.set(key, attempt + 1);
      return Math.min(100 * 2 ** Math.min(attempt, 6), 5_000);
    };

    // Without its own clear, a request releases the adapter's wake latch with an empty dispatch.
    const clearWake = (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
      Effect.asVoid(
        request.clearIfCurrent?.() ?? request.dispatchIfCurrent?.(Effect.void) ?? Effect.void,
      );

    // Cancelling or stopping a queued continuation ends it unstarted; only the request can release the adapter's wake latch.
    const releaseIfNeverStarted = Effect.fn("ProviderContinuationService.releaseIfNeverStarted")(
      function* (
        request: ProviderContinuationRequests.ProviderContinuationRequest,
        messageId: MessageId,
        dispatched: Orchestrator.OrchestratorV2DispatchResult,
      ) {
        const onRunEndedWithoutStarting = request.onRunEndedWithoutStarting;
        if (onRunEndedWithoutStarting === undefined) return;
        const [creation] = dispatched.storedEvents.flatMap(({ event, commandId, sequence }) =>
          event.type === "run.created" &&
          event.threadId === request.threadId &&
          commandId === `provider-continuation:${messageId}` &&
          event.payload.userMessageId === messageId
            ? [{ run: event.payload, sequence }]
            : [],
        );
        if (creation === undefined) return;
        const created = creation.run;
        yield* readContinuationTerminal(
          threads.streamStoredEventsFrom,
          created,
          creation.sequence,
        ).pipe(
          Effect.flatMap(({ ended, continuouslyQueued }) =>
            Effect.gen(function* () {
              if (
                Option.isNone(ended) ||
                ended.value.event.type !== "run.updated" ||
                ended.value.event.payload.activeAttemptId === null
              )
                return;
              const terminal = ended.value.event.payload;
              const { commandId, sequence } = ended.value;
              if (terminal.status === "cancelled") {
                // Stop can also cancel buffered notifications. Prove the original attempt stayed queued through the receipt.
                if (
                  !continuouslyQueued ||
                  terminal.startedAt !== null ||
                  terminal.userMessageId !== messageId ||
                  terminal.activeAttemptId !== created.activeAttemptId ||
                  commandId === null
                )
                  return;
                const receipt = yield* threads.getCommandReceipt(commandId);
                if (isAcceptedQueuedCancellation(receipt, request.threadId, commandId, sequence))
                  yield* onRunEndedWithoutStarting();
                return;
              }
              if (Option.isNone(refusalProof)) return;
              const proof = yield* refusalProof.value.readPrefix({
                threadId: request.threadId,
                runId: terminal.id,
                attemptId: terminal.activeAttemptId!,
              });
              if (proof.state === "refused") yield* onRunEndedWithoutStarting();
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.provider-continuation.run-watch-failed", {
              threadId: request.threadId,
              providerThreadId: request.providerThreadId,
              cause,
            }),
          ),
          Effect.forkScoped,
        );
      },
    );

    // While a queued continuation is on its way, a waiting tool can go on in it.
    const trackQueuedRun = Effect.fn("ProviderContinuationService.trackQueuedRun")(function* (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
      messageId: MessageId,
      dispatched: Orchestrator.OrchestratorV2DispatchResult,
    ) {
      const created = dispatched.storedEvents.flatMap(({ event }) =>
        event.type === "run.created" && event.payload.userMessageId === messageId
          ? [event.payload]
          : [],
      )[0];
      if (created === undefined) return;
      // It queues when the run before it has not closed yet. A held run waits for the user.
      const isOnItsWay = (run: OrchestrationV2Run) =>
        run.status === "queued" && run.queueHeld !== true;
      let latest = created;
      const track = () => (isOnItsWay(latest) ? requests.track?.(request.threadId) : undefined);
      let settle = track();
      if (settle === undefined && request.onRunEndedWithoutStarting === undefined) return;
      yield* threads
        .streamStoredEventsFrom({
          threadId: request.threadId,
          afterSequence: dispatched.sequence,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filterMap(({ event }) =>
            event.type === "run.updated" ? Result.succeed(event.payload) : Result.failVoid,
          ),
          Stream.map((run) => {
            if (run.id === created.id) latest = run;
            // A run queued before it can start first, and a waiting tool can go on in that one.
            const changed = settle;
            settle = track();
            changed?.();
            return latest;
          }),
          Stream.filter((run) =>
            request.onRunEndedWithoutStarting === undefined
              ? !isOnItsWay(run)
              : ThreadManagementService.isTerminalRunStatus(run.status),
          ),
          Stream.runHead,
          Effect.ensuring(Effect.sync(() => settle?.())),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.provider-continuation.run-track-failed", {
              threadId: request.threadId,
              providerThreadId: request.providerThreadId,
              cause,
            }),
          ),
          Effect.forkScoped,
        );
    });

    const followRun = (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
      messageId: MessageId,
      dispatched: Orchestrator.OrchestratorV2DispatchResult,
    ) =>
      trackQueuedRun(request, messageId, dispatched).pipe(
        Effect.andThen(releaseIfNeverStarted(request, messageId, dispatched)),
      );

    const readContinuation = Effect.fn("ProviderContinuationService.readContinuation")(function* (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) {
      const completion = request.delegatedCompletion;
      return yield* threads.getThreadRecords(
        request.threadId,
        ["messages", "runs", "providerTurns"],
        completion === undefined
          ? { messageIds: [], runIds: [], providerTurnIds: [] }
          : {
              messageIds: [completion.messageId],
              mailboxDelivery: completion,
            },
      );
    });

    const dispatchContinuation = Effect.fn("ProviderContinuationService.dispatchContinuation")(
      function* (request: ProviderContinuationRequests.ProviderContinuationRequest) {
        // The interrupted turn is already cancelled, so a result sent now would start in its place.
        if (request.delegatedCompletion !== undefined) {
          yield* outbox.awaitRestartContinuations(request.threadId);
        }
        const projection = yield* readWake(request, readContinuation(request));
        if (projection === undefined) return;
        if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
          yield* Effect.logInfo("orchestration-v2.provider-continuation.thread-archived", {
            threadId: request.threadId,
            providerThreadId: request.providerThreadId,
          });
          if (request.delegatedCompletion !== undefined) {
            retryAttempts.delete(delegatedCompletionRetryKey(request, request.delegatedCompletion));
          }
          return yield* clearWake(request);
        }
        if (request.delegatedCompletion !== undefined) {
          const completion = request.delegatedCompletion;
          const retryKey = delegatedCompletionRetryKey(request, completion);
          const delivery = currentDelegatedCompletionDelivery(projection, completion);
          if (delivery === undefined) {
            retryAttempts.delete(retryKey);
            return;
          }
          if (delayedRetryKeys.has(retryKey)) return;
          const delayMs = request.delayMs;
          if (delayMs !== undefined && delayMs > 0) {
            delayedRetryKeys.add(retryKey);
            const { delayMs: _delay, ...readyRequest } = request;
            // dispatchContinuation re-checks the delivery when the request comes back.
            yield* Effect.sleep(`${delayMs} millis`).pipe(
              Effect.ensuring(Effect.sync(() => delayedRetryKeys.delete(retryKey))),
              Effect.andThen(requests.offer(readyRequest)),
              Effect.forkScoped,
            );
            return;
          }
          const recovery = request.delegatedCompletion.steerRecovery;
          if (recovery !== undefined && recovery.type !== "redeliver") {
            yield* threads.dispatch({
              type: "notification.delivery.record",
              commandId:
                recovery.type === "accepted"
                  ? wakeSteerSettlementId(recovery.effectId)
                  : wakeSteerUnconfirmedId(
                      request.delegatedCompletion.parentRunId,
                      delivery.generation,
                      recovery.stopped,
                    ),
              threadId: request.threadId,
              messageId: delivery.messageId,
              ...(recovery.type === "accepted"
                ? { steerEffectId: recovery.effectId }
                : { unconfirmed: true as const }),
            });
            retryAttempts.delete(retryKey);
            return;
          }
          const commandId =
            recovery?.type === "redeliver"
              ? wakeSteerRedeliveryId(recovery.effectId)
              : yield* ids.allocate.command({
                  fixtureName: "delegated-completion",
                  commandName: "dispatch",
                });
          const restoreSource =
            recovery?.type === "redeliver"
              ? projection.messages.find((message) => message.id === delivery.messageId)?.runId
              : undefined;
          yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId,
              threadId: request.threadId,
              messageId: delivery.messageId,
              ...(restoreSource == null ? {} : { steerFollowUpOfRunId: restoreSource }),
              text: delegatedCompletionText(delivery.taskIds),
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: {
                parentRunId: request.delegatedCompletion.parentRunId,
                generation: delivery.generation,
                taskIds: delivery.taskIds,
              },
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementProviderInstanceDisabledError: (error) =>
                  Effect.logInfo(
                    "orchestration-v2.provider-continuation.delegated-completion-disabled",
                    {
                      threadId: request.threadId,
                      projectId: error.projectId,
                      instanceId: error.instanceId,
                    },
                  ).pipe(
                    Effect.andThen(
                      Effect.forEach(
                        delivery.taskIds,
                        (taskId) =>
                          ids.allocate
                            .command({
                              fixtureName: "delegated-completion",
                              commandName: "dispose-disabled",
                            })
                            .pipe(
                              Effect.flatMap((disposeCommandId) =>
                                threads.dispatch({
                                  type: "delegated_task.completion-delivery.dispose",
                                  commandId: disposeCommandId,
                                  parentThreadId: request.threadId,
                                  taskId,
                                }),
                              ),
                            ),
                        { discard: true },
                      ),
                    ),
                    Effect.andThen(clearWake(request)),
                  ),
              }),
            );
          retryAttempts.delete(retryKey);
          return;
        }
        const messageId =
          request.messageId ??
          (yield* ids.allocate.message({
            threadId: request.threadId,
            ordinal: projection.messages.length + 1,
          }));
        const commandId = CommandId.make(`provider-continuation:${messageId}`);
        const detail = request.detail ?? CONTINUATION_MESSAGE_TEXT;
        const dispatch = threads
          .dispatch({
            type: "message.dispatch",
            commandId,
            threadId: request.threadId,
            messageId,
            text: request.delivery === "message_text" ? detail : bufferedWakeText(detail),
            notification: request.notification ?? {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Background activity updated",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            // Only buffered wakes use creationSource "provider"; Claude would drain an empty buffer instead of prompting message_text.
            creationSource: request.delivery === "message_text" ? "server" : "provider",
          })
          .pipe(Effect.tap((dispatched) => followRun(request, messageId, dispatched)));
        yield* (request.dispatchIfCurrent ?? Effect.asSome)(dispatch).pipe(
          // Catch after dispatchIfCurrent so adapters see raw failures first; clearIfCurrent is idempotent and covers others.
          Effect.catchTags({
            ThreadManagementProviderInstanceDisabledError: (error) =>
              Effect.logInfo("orchestration-v2.provider-continuation.instance-disabled", {
                threadId: request.threadId,
                providerThreadId: request.providerThreadId,
                projectId: error.projectId,
                instanceId: error.instanceId,
              }).pipe(Effect.andThen(request.clearIfCurrent?.() ?? Effect.void)),
          }),
        );
      },
    );

    yield* requests.take.pipe(
      Effect.flatMap(({ request, release, settle }) =>
        dispatchContinuation(request).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("orchestration-v2.provider-continuation.dispatch-failed", {
                threadId: request.threadId,
                providerThreadId: request.providerThreadId,
                cause,
              });
              if (request.delegatedCompletion !== undefined) {
                const completion = request.delegatedCompletion;
                const retryKey = delegatedCompletionRetryKey(request, completion);
                const retryDelay = nextRetryDelay(retryKey);
                yield* Effect.gen(function* () {
                  yield* Effect.sleep(`${retryDelay} millis`);
                  const projection = yield* readContinuation(request);
                  if (currentDelegatedCompletionDelivery(projection, completion) !== undefined) {
                    yield* requests.offer(request);
                  } else {
                    retryAttempts.delete(retryKey);
                  }
                }).pipe(
                  Effect.catchCause((retryCause) =>
                    Effect.logWarning("orchestration-v2.provider-continuation.retry-check-failed", {
                      threadId: request.threadId,
                      providerThreadId: request.providerThreadId,
                      cause: retryCause,
                    }).pipe(Effect.andThen(requests.offer(request))),
                  ),
                  Effect.forkScoped,
                );
              } else if (request.clearIfCurrent !== undefined) {
                yield* request.clearIfCurrent();
              }
            }),
          ),
          // A dispatch can wait on its parent's lock, so only its own thread's later requests queue behind it.
          (handled) =>
            continuations
              // It only starts here; the run exists once this effect ends.
              .run(request.threadId, handled.pipe(Effect.ensuring(Effect.sync(settle))))
              .pipe(Effect.ensuring(Effect.sync(release))),
        ),
      ),
      Effect.forever,
      // Startup recovery ends by cancelling every unsettled provider start, including a wake's.
      forkParked,
    );
  }),
);
