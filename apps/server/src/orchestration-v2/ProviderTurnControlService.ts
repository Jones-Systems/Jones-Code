import {
  GoalNotificationNotDelivered,
  GoalNotificationDeliveryUnknown,
  isGoalNotificationNotDelivered,
} from "../jones/goals/GoalNotificationDelivery.ts";
import {
  planQueuedSteerBatch,
  type QueuedSteerBatchMessage,
} from "@t3tools/shared/jones/queuedSteerBatch";
import { IngressProvenanceService } from "../jones/ingressProvenance/IngressProvenanceService.ts";
import {
  resolveMessageOriginNote,
  withMessageOriginNote,
} from "../jones/ingressProvenance/turnOriginNote.ts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { Quiescence } from "@t3tools/shared/Quiescence";
import {
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  type RunId,
  ThreadId,
  type NodeId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { withMessageSenderNote } from "@t3tools/contracts/orchestrationV2";
import type * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderControlDeadline } from "@t3tools/provider-core/server/jones/providerControlOutcome";
import * as EventSink from "./EventSink.ts";
import { isLaunchCompletion, withMessageReferences } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { capturedTurnEnded } from "../jones/remoteDelegation/StopScope.ts";
import { awaitRestartTerminal } from "../jones/orchestration/RestartPreparation.ts";
import { findSteerFailure } from "../jones/orchestration/LateSteer.ts";
import { STOP_CHILD_BUDGET_MS, STOP_RECOVERY_BUDGET_MS } from "../jones/provider/stopBudgets.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";

export class ProviderTurnControlError extends Schema.TaggedError<ProviderTurnControlError>()(
  "ProviderTurnControlError",
  {
    threadId: ThreadId,
    operation: Schema.Literals(["interrupt", "restart", "steer"]),
    providerTurnId: ProviderTurnId,
    turnCompleted: Schema.optional(Schema.Boolean),
    steerDeclined: Schema.optional(Schema.Boolean),
    /** An ambiguous offer. Providers without read receipts already show it as completed. */
    steerUncertain: Schema.optional(Schema.Literals(["unconfirmed", "unreported"])),
    /** The provider never confirmed the stop; Force stop is the way out. */
    unresponsive: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isProviderTurnControlError = Schema.is(ProviderTurnControlError);

export interface ProviderTurnControlServiceV2Shape {
  readonly interrupt: (input: {
    /** The outbox verified the accepted Stop receipt for this exact effect. */
    readonly committedStop?: true;
    readonly owned?: {
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
      readonly backgroundTaskId?: string;
    };
    readonly subagent?: {
      readonly id: NodeId;
      readonly nativeTaskId: string;
      readonly requestedAt?: DateTime.Utc;
    };
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
  }) => Effect.Effect<
    void | ProviderAdapter.ProviderAdapterSubagentOutcome,
    ProviderTurnControlError
  >;
  readonly steer: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly messageId: MessageId;
    readonly modelSelection?: ModelSelection;
    readonly messageIds?: ReadonlyArray<MessageId>;
    /** Set when an earlier claim may already have offered this steer. */
    readonly retry?: boolean;
    readonly onRefused?: ProviderAdapter.ProviderAdapterSteerInput["onRefused"];
    readonly onUnconfirmed?: ProviderAdapter.ProviderAdapterSteerInput["onUnconfirmed"];
    readonly onNativeSteerOutcome?: ProviderAdapter.ProviderAdapterSteerOutcomeCallback;
  }) => Effect.Effect<void | ProviderAdapter.ProviderAdapterSteerResult, ProviderTurnControlError>;
  /** Best effort: a turn that ended or moved sessions picks the selection up when it next starts. */
  readonly applyModelSelection: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<
    void,
    | ProjectionStore.ProjectionStoreV2Error
    | ProviderSessionManager.ProviderSessionManagerV2Error
    | ProviderAdapter.ProviderAdapterError
  >;
  /** Best effort: a provider thread that is no longer live picks the title up when its next turn starts. */
  readonly applyThreadTitle: (input: {
    readonly threadId: ThreadId;
    readonly title: string;
  }) => Effect.Effect<
    void,
    | ProjectionStore.ProjectionStoreV2Error
    | ProviderSessionManager.ProviderSessionManagerV2Error
    | ProviderAdapter.ProviderAdapterError
  >;
  readonly interruptAndAwaitTerminal: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly replacementProviderSessionId?: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly interruptedAttemptId: RunAttemptId;
  }) => Effect.Effect<void, ProviderTurnControlError>;
}

export class ProviderTurnControlServiceV2 extends Context.Service<
  ProviderTurnControlServiceV2,
  ProviderTurnControlServiceV2Shape
>()("t3/orchestration-v2/ProviderTurnControlService/ProviderTurnControlServiceV2") {}

export const layer: Layer.Layer<
  ProviderTurnControlServiceV2,
  never,
  | EventSink.EventSinkV2
  | McpAppModelContext.McpAppModelContext
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
> = Layer.effect(
  ProviderTurnControlServiceV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const mcpAppModelContext = yield* McpAppModelContext.McpAppModelContext;
    const ingressProvenance = yield* Effect.serviceOption(IngressProvenanceService);

    const load = Effect.fn("ProviderTurnControlService.load")(function* (input: {
      readonly threadId: ThreadId;
      readonly providerSessionId: ProviderSessionId;
      readonly replacementProviderSessionId?: ProviderSessionId;
      readonly providerThreadId: ProviderThreadId;
      readonly providerTurnId: ProviderTurnId;
      readonly operation: "interrupt" | "restart" | "steer";
      readonly attemptId?: RunAttemptId;
      readonly messageId?: MessageId;
    }) {
      const context = yield* projections.getProviderControlContext(input.threadId, input);
      const { providerThread, providerTurn } = context;
      const targetsRecordedSession = providerThread?.providerSessionId === input.providerSessionId;
      const targetsCommittedReplacement =
        input.operation === "restart" &&
        input.replacementProviderSessionId !== undefined &&
        providerThread?.providerSessionId === input.replacementProviderSessionId;
      if (
        providerThread === undefined ||
        providerTurn === undefined ||
        (!targetsRecordedSession && !targetsCommittedReplacement) ||
        providerTurn.providerThreadId !== providerThread.id
      ) {
        return yield* new ProviderTurnControlError({
          threadId: input.threadId,
          operation: input.operation,
          providerTurnId: input.providerTurnId,
          cause:
            context.message?.notification === undefined
              ? "The recorded provider execution target is no longer valid."
              : new GoalNotificationNotDelivered(),
        });
      }
      // A restart-session command commits the replacement binding before its
      // process-bound effect runs. The old live runtime must still receive
      // the interrupt, but only when the projection matches the exact
      // replacement captured by that same durable effect.
      const interruptProviderThread = targetsRecordedSession
        ? providerThread
        : { ...providerThread, providerSessionId: input.providerSessionId };
      const continuingRun =
        input.operation === "steer" &&
        context.run?.status === "running" &&
        context.run.activeAttemptId === providerTurn.runAttemptId;
      if (providerTurn.status !== "running" && !continuingRun) {
        if (input.operation === "steer") {
          return yield* new ProviderTurnControlError({
            threadId: input.threadId,
            operation: "steer",
            providerTurnId: input.providerTurnId,
            turnCompleted:
              providerTurn.status === "completed" || context.message?.notification !== undefined,
            ...(context.message?.delegatedCompletion === undefined ? {} : { steerDeclined: true }),
            cause: "The provider turn ended before the steering message was delivered.",
          });
        }
        return {
          context,
          providerThread: interruptProviderThread,
          providerTurn,
          session: Option.none(),
        };
      }
      const session = yield* sessions.get(input.providerSessionId);
      if (Option.isNone(session)) {
        // Interrupt/restart against a already-released session must not fail
        // the durable effect (and retry 5x). The turn may still look running
        // in projection until recovery/finalization; there is no live adapter
        // to interrupt.
        if (input.operation === "interrupt" || input.operation === "restart") {
          yield* Effect.logWarning(
            "Provider interrupt/restart found no live session; treating as already stopped",
            {
              threadId: input.threadId,
              operation: input.operation,
              providerSessionId: input.providerSessionId,
              providerTurnId: input.providerTurnId,
              providerTurnStatus: providerTurn.status,
            },
          );
          return {
            context,
            providerThread: interruptProviderThread,
            providerTurn,
            session: Option.none(),
          };
        }
        return yield* new ProviderTurnControlError({
          threadId: input.threadId,
          operation: input.operation,
          providerTurnId: input.providerTurnId,
          cause:
            context.message?.notification === undefined
              ? `Provider session ${input.providerSessionId} is not active.`
              : new GoalNotificationNotDelivered(),
        });
      }
      return {
        context,
        // A committed replacement may run on another instance; the old runtime keeps its own.
        providerThread: targetsRecordedSession
          ? providerThread
          : { ...interruptProviderThread, providerInstanceId: session.value.instanceId },
        providerTurn,
        session,
      };
    });

    const quiescence = yield* Quiescence;

    const ended = (
      threadId: ThreadId,
      turn: ProjectionStore.ProjectionProviderControlContext["providerTurn"],
      attempt: ProjectionStore.ProjectionProviderControlContext["attempt"],
    ) => {
      if (capturedTurnEnded(turn, attempt)) return Effect.succeed(true);
      if (!turn?.promptDropped || !attempt) return Effect.succeed(false);
      return eventSink.wasNeverOffered?.(threadId, turn, attempt) ?? Effect.succeed(false);
    };
    const awaitSettled = Effect.fn("ProviderTurnControlService.awaitSettled")(function* (
      threadId: ThreadId,
      target: ProjectionStore.ProjectionProviderControlTarget,
      requireCapturedRecords = false,
    ) {
      const isSettled = projections
        .getProviderControlContext(threadId, target)
        .pipe(
          Effect.flatMap(({ providerTurn, attempt }) =>
            requireCapturedRecords
              ? ended(threadId, providerTurn, attempt)
              : Effect.succeed(providerTurn?.status !== "running" && attempt?.status !== "running"),
          ),
        );
      const afterSequence = yield* eventSink.latestSequence({ threadId });
      if (yield* isSettled) return true;
      const settled = yield* quiescence.waiting(
        eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" || event.type === "run-attempt.updated",
          ),
          Stream.mapEffect(() => isSettled),
          Stream.filter((settled) => settled),
          Stream.runHead,
        ),
      );
      return Option.isSome(settled);
    });

    return ProviderTurnControlServiceV2.of({
      applyModelSelection: Effect.fn("ProviderTurnControlService.applyModelSelection")(
        function* (input) {
          const { providerThread, providerTurn } = yield* projections.getRunningTurnContext(
            input.threadId,
          );
          if (
            providerThread?.id !== input.providerThreadId ||
            providerThread.providerSessionId !== input.providerSessionId ||
            providerTurn === undefined
          ) {
            return;
          }
          const session = yield* sessions.get(input.providerSessionId);
          if (Option.isNone(session) || session.value.applyModelSelection === undefined) return;
          yield* session.value.applyModelSelection({
            providerThread,
            modelSelection: input.modelSelection,
          });
        },
      ),
      applyThreadTitle: Effect.fn("ProviderTurnControlService.applyThreadTitle")(function* (input) {
        const { thread, providerThreads } = yield* projections.getThreadRecords(input.threadId, [
          "providerThreads",
        ]);
        const providerThread = providerThreads.find(
          (candidate) => candidate.id === thread.activeProviderThreadId,
        );
        if (!providerThread?.providerSessionId) return;
        const session = yield* sessions.get(providerThread.providerSessionId);
        if (Option.isNone(session) || session.value.applyThreadTitle === undefined) return;
        yield* session.value.applyThreadTitle({ providerThread, title: input.title });
      }),
      interrupt: Effect.fn("ProviderTurnControlService.interrupt")(
        function* (input) {
          // One Stop budget covers the child fleet; adapters inherit it as their control deadline.
          const interruptDeadline = (yield* Clock.currentTimeMillis) + STOP_CHILD_BUDGET_MS;
          const owned = input.owned;
          const loaded = yield* load({
            ...input,
            operation: "interrupt",
            ...(owned === undefined ? {} : { attemptId: owned.attemptId }),
          });
          if (owned !== undefined) {
            const stale = () =>
              new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                cause: "The task-owned provider execution is no longer current.",
              });
            if (
              loaded.providerTurn.runAttemptId !== owned.attemptId ||
              loaded.context.attempt?.runId !== owned.runId
            )
              return yield* stale();
            const background = loaded.providerThread.pendingBackgroundTasks ?? [];
            if (owned.backgroundTaskId === undefined) {
              if (yield* ended(input.threadId, loaded.providerTurn, loaded.context.attempt)) return;
              // The dropped turn event can arrive one transaction ahead of the
              // attempt and its proof. Wait for that write within this Stop budget.
              if (
                loaded.providerThread.driver === "claudeAgent" &&
                loaded.providerTurn.status === "interrupted" &&
                loaded.providerTurn.promptDropped &&
                loaded.context.attempt.status === "running"
              ) {
                const proof = yield* awaitSettled(
                  input.threadId,
                  {
                    providerThreadId: input.providerThreadId,
                    providerTurnId: input.providerTurnId,
                    attemptId: owned.attemptId,
                  },
                  true,
                ).pipe(
                  Effect.timeoutOption(
                    Math.max(0, interruptDeadline - (yield* Clock.currentTimeMillis)),
                  ),
                );
                if (Option.getOrElse(proof, () => false)) return;
              }
              if (
                loaded.providerTurn.status !== "pending" &&
                loaded.providerTurn.status !== "running"
              )
                return yield* new ProviderTurnControlError({
                  threadId: input.threadId,
                  operation: "interrupt",
                  providerTurnId: input.providerTurnId,
                  cause: "The captured turn ended locally without exact provider evidence.",
                });
              const { runs } = yield* projections.getThreadRecords(input.threadId, ["runs"], {
                runStatuses: ["preparing", "starting", "running", "waiting"],
              });
              // Cursor's exact interrupt cancels the captured run handle without retiring its agent.
              if (
                (loaded.providerThread.driver !== "cursor" &&
                  background.some(
                    (task) =>
                      task.runId !== owned.runId ||
                      (task.attemptId !== undefined && task.attemptId !== owned.attemptId),
                  )) ||
                runs.some(
                  (run) =>
                    run.providerThreadId === input.providerThreadId &&
                    (run.id !== owned.runId || run.activeAttemptId !== owned.attemptId),
                )
              )
                return yield* stale();
            } else {
              const matches = background.filter((task) => task.taskId === owned.backgroundTaskId);
              if (
                matches.length > 1 ||
                (matches[0] !== undefined &&
                  (matches[0].runId !== owned.runId ||
                    (matches[0].attemptId !== undefined &&
                      matches[0].attemptId !== owned.attemptId)))
              )
                return yield* stale();
            }
          }
          const session = Option.isSome(loaded.session)
            ? loaded.session
            : yield* sessions.get(input.providerSessionId);
          if (Option.isNone(session)) {
            if (owned !== undefined) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                cause: "No live provider session can confirm the task-owned Stop.",
              });
            }
            if (input.subagent !== undefined) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                cause: "No live provider session can confirm this subagent's outcome.",
              });
            }
            return;
          }
          if (owned?.backgroundTaskId !== undefined) {
            const task = {
              providerThread: loaded.providerThread,
              runId: owned.runId,
              attemptId: owned.attemptId,
              taskId: owned.backgroundTaskId,
            };
            const remaining = Math.max(0, interruptDeadline - (yield* Clock.currentTimeMillis));
            if (session.value.stopTaskAndConfirm === undefined) {
              if (
                loaded.providerThread.pendingBackgroundTasks?.some(
                  ({ taskId }) => taskId === task.taskId,
                )
              )
                yield* (session.value.stopTask?.(task) ?? Effect.void).pipe(
                  Effect.timeoutOption(remaining),
                );
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                cause: "The provider cannot confirm this background task's individual Stop.",
              });
            }
            const confirmed = yield* session.value
              .stopTaskAndConfirm(task)
              .pipe(Effect.timeoutOption(remaining));
            if (Option.isNone(confirmed))
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                unresponsive: true,
                cause: "The provider did not confirm that the captured background task ended.",
              });
            return;
          }
          if (input.subagent !== undefined) {
            if (session.value.stopSubagent === undefined) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                cause: "The provider does not support stopping a native subagent.",
              });
            }
            return yield* session.value.stopSubagent({
              providerThread: loaded.providerThread,
              nativeTaskId: input.subagent.nativeTaskId,
              ...(input.subagent.requestedAt === undefined
                ? {}
                : { requestedAt: input.subagent.requestedAt }),
            });
          }
          const { runAttemptId } = loaded.providerTurn;
          // Settled turns still reach adapters, which alone know whether background work remains.
          yield* session.value
            .interruptTurn({
              providerThread: loaded.providerThread,
              providerTurnId: loaded.providerTurn.id,
              ...(owned === undefined
                ? { requestRuntimeRestart: true }
                : { requireExactActiveTurn: true, retainStopAfterCallerTimeout: true }),
              ...(input.committedStop === true &&
              loaded.providerTurn.status === "running" &&
              runAttemptId !== null
                ? { committedQueuedStopAttemptId: runAttemptId }
                : {}),
            })
            .pipe(
              Effect.provideService(ProviderControlDeadline, interruptDeadline),
              Effect.catchTags({
                ProviderAdapterInterruptTimeoutError: (cause) =>
                  Effect.fail(
                    new ProviderTurnControlError({
                      threadId: input.threadId,
                      operation: "interrupt",
                      providerTurnId: input.providerTurnId,
                      unresponsive: true,
                      cause,
                    }),
                  ),
              }),
            );
          if (loaded.providerTurn.status === "running" || owned !== undefined) {
            // Scoped Stop requires terminal evidence for the captured turn.
            // Public Stop leaves at most two seconds for native terminal ingestion.
            const remaining = Math.max(0, interruptDeadline - (yield* Clock.currentTimeMillis));
            const terminal = yield* awaitSettled(
              input.threadId,
              {
                providerThreadId: input.providerThreadId,
                providerTurnId: input.providerTurnId,
                ...(runAttemptId === null ? {} : { attemptId: runAttemptId }),
              },
              owned !== undefined,
            ).pipe(
              Effect.timeoutOption(owned === undefined ? Math.min(remaining, 2_000) : remaining),
            );
            if (owned !== undefined && !Option.getOrElse(terminal, () => false))
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                unresponsive: true,
                cause: "The provider did not confirm that the captured turn ended.",
              });
          }
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "interrupt",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      interruptAndAwaitTerminal: Effect.fn("ProviderTurnControlService.interruptAndAwaitTerminal")(
        function* (input) {
          const loaded = yield* load({ ...input, operation: "restart" });
          if (Option.isNone(loaded.session)) {
            // Without a live adapter, no terminal event can arrive; proceed to detach/start without polling.
            if (loaded.providerTurn.status === "running") {
              yield* Effect.logWarning(
                "Provider restart interrupt skipped; no live session for a still-projected running turn",
                {
                  threadId: input.threadId,
                  providerSessionId: input.providerSessionId,
                  providerTurnId: input.providerTurnId,
                },
              );
            }
            return;
          }

          // A restart keeps the native goal, and fails before the session manager's interrupt
          // timeout when the provider never answers; a timeout is never treated as stopped.
          yield* loaded.session.value
            .interruptTurn({
              providerThread: loaded.providerThread,
              providerTurnId: loaded.providerTurn.id,
              preserveGoal: true,
            })
            .pipe(Effect.timeout(STOP_RECOVERY_BUDGET_MS));

          // Only persisted terminal evidence for the captured turn and attempt releases the restart.
          yield* awaitRestartTerminal({
            target: input,
            projections,
            sink: eventSink,
          });
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "restart",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      steer: Effect.fn("ProviderTurnControlService.steer")(
        function* (input) {
          const context = yield* projections.getProviderControlContext(input.threadId, input);
          if (context.message?.notification !== undefined && context.run !== undefined) {
            const stopped = yield* projections.getThreadRecords(input.threadId, ["turnItems"], {
              turnItemTypes: ["run_interrupt_request"],
              turnItemRunIds: [context.run.id],
            });
            if (stopped.turnItems.length > 0)
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "steer",
                providerTurnId: input.providerTurnId,
                cause: new GoalNotificationNotDelivered(),
              });
          }
          const ownership = context.message?.delegatedCompletion;
          if (ownership !== undefined) {
            const projection = yield* projections.getThreadRecords(input.threadId, ["runs"], {
              runIds: [ownership.parentRunId],
            });
            const cohort = projection.runs.find(
              (run) => run.id === ownership.parentRunId,
            )?.delegatedCompletion;
            if (
              cohort?.disposition !== "open" ||
              cohort.delivery?.messageId !== input.messageId ||
              cohort.delivery.generation !== ownership.generation ||
              cohort.delivery.taskIds.length === 0
            )
              return "obsolete" as const;
          }
          const loaded = yield* load({ ...input, operation: "steer" });
          if (Option.isNone(loaded.session)) return;
          const { message: storedMessage, run } = loaded.context;
          if (storedMessage === undefined || run === undefined) {
            return yield* new ProviderTurnControlError({
              threadId: input.threadId,
              operation: "steer",
              providerTurnId: input.providerTurnId,
              cause: "The persisted steering message or target run is missing.",
            });
          }
          // Jones: these providers report a read. One that raced an earlier claim must not be repeated.
          if (
            input.retry === true &&
            input.messageIds === undefined &&
            loaded.session.value.reportsSteerAcceptance === true &&
            storedMessage.notification === undefined &&
            ownership === undefined
          ) {
            const { turnItems } = yield* projections.getThreadRecords(
              input.threadId,
              ["turnItems"],
              {
                turnItemTypes: ["user_message"],
                turnItemStatuses: ["completed"],
                turnItemRunIds: [run.id],
              },
            );
            if (
              turnItems.some(
                (item) => item.type === "user_message" && item.messageId === input.messageId,
              )
            )
              return;
          }
          const message = withMessageReferences(storedMessage, loaded.session.value, false);
          let batchPayload: { text: string; attachments: typeof message.attachments } | undefined;
          // Persistence checks compare the stored rows; provider text uses message references.
          let capturedMessages: ReadonlyArray<typeof storedMessage> = [storedMessage];
          if (input.messageIds !== undefined) {
            const records = yield* projections.getThreadRecords(input.threadId, ["messages"], {
              messageIds: input.messageIds,
            });
            const messages = input.messageIds.map((id) =>
              records.messages.find((row) => row.id === id),
            );
            if (
              messages.length === 0 ||
              input.messageIds[0] !== input.messageId ||
              new Set(input.messageIds).size !== input.messageIds.length ||
              messages.some(
                (row) =>
                  row === undefined || row.runId !== run.id || row.threadId !== input.threadId,
              )
            )
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "steer",
                providerTurnId: input.providerTurnId,
                cause: "The persisted batch membership changed.",
              });
            const batchCandidates: Array<{
              readonly message: QueuedSteerBatchMessage;
              readonly eligible: boolean;
            }> = [];
            for (const row of messages) {
              const originNote = yield* resolveMessageOriginNote({
                message: row!,
                ingressProvenance: Option.getOrUndefined(ingressProvenance),
              });
              batchCandidates.push({
                message: withMessageReferences(
                  originNote === undefined ? row! : { ...row!, originNote },
                  loaded.session.value,
                  false,
                ),
                eligible: true,
              });
            }
            const plan = planQueuedSteerBatch(batchCandidates);
            if (plan.count !== messages.length)
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "steer",
                providerTurnId: input.providerTurnId,
                cause: "The persisted batch exceeds the steering budget.",
              });
            batchPayload = plan;
            capturedMessages = messages.map((row) => row!);
          }
          const appContext = yield* McpAppModelContext.forProvider(
            mcpAppModelContext,
            input.threadId,
          );
          const fresh = yield* projections.getProviderControlContext(input.threadId, input);
          const live = yield* sessions.get(input.providerSessionId, { touchActivity: false });
          const stopped =
            message.notification === undefined
              ? undefined
              : yield* projections.getThreadRecords(input.threadId, ["turnItems"], {
                  turnItemTypes: ["run_interrupt_request"],
                  turnItemRunIds: [run.id],
                });
          const persisted = yield* projections.getThreadRecords(input.threadId, ["messages"], {
            messageIds: capturedMessages.map((row) => row.id),
          });
          if (
            (message.notification !== undefined &&
              (message.createdBy !== "agent" ||
                message.creationSource !== "server" ||
                (!(
                  message.notification.source.kind === "delegated_task" &&
                  message.notification.outcome === "updated"
                ) &&
                  // Jones: a launch completion steers without a goal. The orchestrator steers one
                  // only into a session whose steer receipts prove the model read it.
                  !isLaunchCompletion(message) &&
                  fresh.providerThread?.goal?.status !== "active") ||
                (stopped?.turnItems.length ?? 0) > 0)) ||
            fresh.run?.id !== run.id ||
            fresh.run.activeAttemptId !== run.activeAttemptId ||
            fresh.run.status !== "running" ||
            !Schema.toEquivalence(ModelSelection)(fresh.run.modelSelection, run.modelSelection) ||
            fresh.providerTurn?.id !== loaded.providerTurn.id ||
            fresh.providerThread?.providerSessionId !== loaded.providerThread.providerSessionId ||
            fresh.providerThread?.runtimeIdentity?.runtimeGeneration !==
              loaded.providerThread.runtimeIdentity?.runtimeGeneration ||
            fresh.providerThread?.runtimeIdentity?.evidenceRevision !==
              loaded.providerThread.runtimeIdentity?.evidenceRevision ||
            fresh.providerThread?.nativeThreadRef?.nativeId !==
              loaded.providerThread.nativeThreadRef?.nativeId ||
            Option.isNone(live) ||
            live.value !== loaded.session.value ||
            capturedMessages.some(
              (row) =>
                JSON.stringify(persisted.messages.find((next) => next.id === row.id)) !==
                JSON.stringify(row),
            )
          )
            return yield* new ProviderTurnControlError({
              threadId: input.threadId,
              operation: "steer",
              providerTurnId: input.providerTurnId,
              cause:
                message.notification === undefined
                  ? "The captured steering target or persisted batch changed before dispatch."
                  : new GoalNotificationNotDelivered(),
            });
          if (yield* eventSink.hasAttributedRuntimeStop(input.threadId, run.id)) {
            return yield* new ProviderTurnControlError({
              threadId: input.threadId,
              operation: "steer",
              providerTurnId: input.providerTurnId,
              cause: "Captured runtime Stop reached this turn before native steer dispatch.",
            });
          }
          const steerText =
            batchPayload?.text ??
            (yield* withMessageOriginNote({
              message,
              text: withMessageSenderNote(
                message,
                projectComposerContextForProvider({
                  text: message.text,
                  records: message.context?.records ?? [],
                }),
              ),
              ingressProvenance: Option.getOrUndefined(ingressProvenance),
            }));
          const reportsReads = loaded.session.value.reportsSteerAcceptance === true;
          let preparationFailed = false;
          return yield* loaded.session.value
            .steerTurn({
              onPreparationFailure: () => {
                preparationFailed = true;
              },
              threadId: input.threadId,
              runId: run.id,
              providerThread: loaded.providerThread,
              providerTurnId: loaded.providerTurn.id,
              ...(input.modelSelection === undefined
                ? {}
                : { modelSelection: input.modelSelection }),
              ...(appContext.length === 0 ? {} : { appContext }),
              ...(ownership !== undefined && input.onNativeSteerOutcome !== undefined
                ? { onNativeSteerOutcome: input.onNativeSteerOutcome }
                : {}),
              ...(isLaunchCompletion(storedMessage) ? { requeuedIfUnread: true } : {}),
              ...(input.retry === true ? { retry: true } : {}),
              // Wakes and notifications have their own redelivery.
              ...(input.onRefused === undefined ||
              storedMessage.notification !== undefined ||
              storedMessage.delegatedCompletion !== undefined
                ? {}
                : {
                    onRefused: input.onRefused,
                    ...(input.onUnconfirmed === undefined
                      ? {}
                      : { onUnconfirmed: input.onUnconfirmed }),
                  }),
              message: {
                messageId: message.id,
                text: steerText,
                attachments: batchPayload?.attachments ?? message.attachments,
                createdBy: message.createdBy,
                creationSource: message.creationSource,
                ...(message.delegatedCompletion === undefined
                  ? {}
                  : { delegatedCompletion: message.delegatedCompletion }),
                ...(message.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: message.scheduledTaskId }),
                ...(message.senderThreadId === undefined
                  ? {}
                  : { senderThreadId: message.senderThreadId }),
              },
            })
            .pipe(
              Effect.catchTags({
                ProviderAdapterSteerDeclinedError: (cause) =>
                  Effect.fail(
                    new ProviderTurnControlError({
                      threadId: input.threadId,
                      operation: "steer",
                      providerTurnId: input.providerTurnId,
                      steerDeclined: true,
                      cause,
                    }),
                  ),
              }),
              Effect.catch((cause) =>
                Effect.gen(function* () {
                  if (isProviderTurnControlError(cause)) return yield* cause;
                  if (
                    preparationFailed &&
                    message.notification === undefined &&
                    ownership === undefined
                  )
                    return yield* new ProviderTurnControlError({
                      threadId: input.threadId,
                      operation: "steer",
                      providerTurnId: input.providerTurnId,
                      steerDeclined: true,
                      cause,
                    });
                  // A provider can accept a steer and lose its reply. Only an explicit
                  // decline or a typed pre-dispatch failure proves it was never sent.
                  const steerFailure = findSteerFailure(cause);
                  const explicitlyNotDelivered = isGoalNotificationNotDelivered(cause);
                  // A completed turn cannot prove that it missed a user's steer. Only
                  // notifications have a separate delivery protocol for this race.
                  const rejectedByCompletedTurn =
                    message.notification !== undefined &&
                    ownership === undefined &&
                    !explicitlyNotDelivered &&
                    steerFailure === undefined &&
                    (yield* projections.getProviderControlContext(input.threadId, input).pipe(
                      Effect.map(({ providerTurn }) => providerTurn?.status === "completed"),
                      Effect.orElseSucceed(() => false),
                    ));
                  // Jones: a launch completion's steer receipt reports whether it was read, and
                  // an unread one is requeued, so its failed steer is not an unknown delivery.
                  if (
                    message.notification !== undefined &&
                    !isLaunchCompletion(message) &&
                    !explicitlyNotDelivered &&
                    !rejectedByCompletedTurn
                  ) {
                    return yield* new ProviderTurnControlError({
                      threadId: input.threadId,
                      operation: "steer",
                      providerTurnId: input.providerTurnId,
                      cause: new GoalNotificationDeliveryUnknown({ cause }),
                    });
                  }
                  return yield* new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "steer",
                    providerTurnId: input.providerTurnId,
                    turnCompleted: explicitlyNotDelivered || rejectedByCompletedTurn,
                    ...(explicitlyNotDelivered || steerFailure !== undefined
                      ? {}
                      : {
                          steerUncertain: reportsReads
                            ? ("unconfirmed" as const)
                            : ("unreported" as const),
                        }),
                    cause,
                  });
                }),
              ),
            );
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "steer",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);
