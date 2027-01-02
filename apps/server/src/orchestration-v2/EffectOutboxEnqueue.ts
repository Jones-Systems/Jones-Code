import * as DeletionWriterFence from "../jones/cleanup/DeletionWriterFence.ts";
import { NativeCreationExecutionReferenceV2 } from "../jones/nativeCreation/NativeCreationExecutionTypes.ts";
import { LegacyOwnedTerminalControl } from "./RecordedTypes.ts";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  NonNegativeInt,
  ProviderSessionId,
  RunAttemptId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import {
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Statement from "effect/sql/Statement";
import * as SqlClient from "effect/sql/SqlClient";

export const OrchestrationEffectRequestV2 = Schema.Union([
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("provider-runtime.continue"),
    sourceRunId: RunId,
    unheldQueuedRunIds: Schema.optional(Schema.Array(RunId)),
    processLossCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    cause: Schema.optional(Schema.Literal("provider_exit")),
    preparedForRestart: Schema.optional(Schema.Boolean),
    continueWithoutPreference: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("provider-session.detach"),
    runtimeStopCommandId: Schema.optional(CommandId),
    providerSessionId: ProviderSessionId,
    detail: Schema.optional(Schema.String),
    /** Set on terminal detaches (thread archive/delete): revoke the thread's MCP credentials. */
    revokeMcpCredential: Schema.optional(Schema.Boolean),
    handoffProviderThread: Schema.optional(Schema.toCodecJson(OrchestrationV2ProviderThread)),
    handoffRunId: Schema.optional(RunId),
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("provider-session.apply-model-selection"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    modelSelection: ModelSelection,
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("provider-session.apply-thread-title"),
    title: Schema.String,
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("provider-turn.start"),
    runId: RunId,
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("provider-turn.interrupt"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    subagent: Schema.optional(Schema.Struct({ id: NodeId, nativeTaskId: Schema.String })),
    keepDelegatedTasks: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("provider-turn.interrupt-owned"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    attemptId: RunAttemptId,
    runId: RunId,
    backgroundTaskId: Schema.optionalKey(Schema.NonEmptyString),
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("provider-turn.steer"),
    noReadReceipt: Schema.optionalKey(Schema.Literal(true)),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    messageId: MessageId,
    modelSelection: Schema.optional(ModelSelection),
    steerFollowUpAfterRunOrdinal: Schema.optional(NonNegativeInt),
    steerFollowUpQueuePosition: Schema.optional(NonNegativeInt),
    steerFollowUpQueuePredecessors: Schema.optional(Schema.Array(MessageId)),
  }),
  // A distinct tag makes older workers fail closed instead of dropping batch members.
  // Drain these effects with a capable worker before downgrading.
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("provider-turn.steer-batch"),
    noReadReceipt: Schema.optionalKey(Schema.Literal(true)),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    messageId: MessageId,
    messageIds: Schema.Array(MessageId).check(Schema.isMinLength(1)),
    steerFollowUpQueuePredecessors: Schema.optional(Schema.Array(Schema.Array(MessageId))),
    modelSelection: Schema.optional(ModelSelection),
    steerFollowUpAfterRunOrdinal: Schema.optional(NonNegativeInt),
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("provider-turn.restart"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    interruptedAttemptId: RunAttemptId,
    runId: RunId,
    sessionTransition: Schema.optional(
      Schema.Union([
        Schema.Struct({
          type: Schema.Literal("replace"),
          replacementProviderSessionId: ProviderSessionId,
        }),
        Schema.Struct({ type: Schema.Literal("detach") }),
      ]),
    ),
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("runtime-request.respond"),
    providerSessionId: ProviderSessionId,
    requestId: RuntimeRequestId,
    decision: Schema.optional(ProviderApprovalDecision),
    feedback: Schema.optional(Schema.String),
    answers: Schema.optional(ProviderUserInputAnswers),
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("provider-thread.rollback"),
    restoreFiles: Schema.optional(Schema.Boolean),
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("checkpoint.capture"),
    runId: RunId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("scheduled-tasks.cleanup"),
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("terminal.cleanup"),
    legacyOwnedControl: Schema.optional(LegacyOwnedTerminalControl),
  }),
  /** Closes a deleted thread's preview sessions, ending their server browser tabs. */
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("preview.cleanup"),
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("attachment.cleanup"),
    attachmentIds: Schema.Array(Schema.String),
    skipReferenced: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("thread-content.purge"),
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("thread-title.generate"),
    kind: Schema.Union([
      Schema.Struct({ type: Schema.Literal("initial"), messageId: MessageId }),
      Schema.Struct({ type: Schema.Literal("regenerate") }),
    ]),
  }),
  /** Follows a Stop: sends `thread.stop` to every delegated task under the stopped thread. */
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("delegated-tasks.stop"),
    reason: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    request: Schema.optional(Schema.Never),
    nativeCreationExecutionReference: Schema.optional(Schema.Never),
    type: Schema.Literal("delegated-tasks.stop-owned"),
    taskIds: Schema.Array(NodeId).check(Schema.isMinLength(1)),
    rootStop: Schema.Struct({ threadId: ThreadId, commandId: CommandId }),
  }),
]);
export type OrchestrationEffectRequestV2 = typeof OrchestrationEffectRequestV2.Type;

export interface PendingOrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly nativeCreationExecutionReference?: NativeCreationExecutionReferenceV2;
  readonly request: OrchestrationEffectRequestV2;
  readonly availableAt?: DateTime.Utc;
}

export class EffectOutboxError extends Schema.TaggedError<EffectOutboxError>()(
  "EffectOutboxError",
  {
    operation: Schema.String,
    effectId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Orchestration effect outbox ${this.operation} failed${this.effectId === undefined ? "" : ` for ${this.effectId}`}.`;
  }
}

export const NativeOrchestrationEffectPayloadV2 = Schema.Struct({
  request: OrchestrationEffectRequestV2,
  nativeCreationExecutionReference: NativeCreationExecutionReferenceV2,
});
const encodeRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));
const encodeNativePayload = Schema.encodeSync(
  Schema.fromJsonString(NativeOrchestrationEffectPayloadV2),
);

/** The caller fences the mutation on the same writer that executes these statements. */
export const prepareEnqueue = Effect.fnUntraced(
  function* (sql: SqlClient.SqlClient, effects: ReadonlyArray<PendingOrchestrationEffectV2>) {
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const statements: Array<Statement.Statement<unknown>> = effects.map(
      (effect) => sql`
            INSERT INTO orchestration_v2_effect_outbox (
              effect_id,
              command_id,
              thread_id,
              effect_type,
              payload_json,
              status,
              attempt_count,
              available_at,
              created_at,
              updated_at
            )
            VALUES (
              ${effect.id},
              ${effect.commandId},
              ${effect.threadId},
              ${effect.request.type},
              ${effect.nativeCreationExecutionReference === undefined ? encodeRequest(effect.request) : encodeNativePayload({ request: effect.request, nativeCreationExecutionReference: effect.nativeCreationExecutionReference })},
              'pending',
              0,
              ${DateTime.formatIso(effect.availableAt ?? now)},
              ${nowIso},
              ${nowIso}
            )
            ON CONFLICT(effect_id) DO NOTHING
          `,
    );
    // A purge runs only after the thread's earlier jobs, so the mark holds until they are done.
    for (const purge of effects) {
      if (purge.request.type !== "thread-content.purge") continue;
      statements.push(sql`
            UPDATE orchestration_v2_effect_outbox
            SET deleted_thread_cleanup = 1
            WHERE thread_id = ${purge.threadId}
              AND status IN ('pending', 'running')
              AND effect_type IN (
                'scheduled-tasks.cleanup', 'terminal.cleanup', 'preview.cleanup',
                'attachment.cleanup', 'thread-content.purge'
              )
          `);
    }
    return statements;
  },
  Effect.mapError((cause) => new EffectOutboxError({ operation: "enqueue", cause })),
);

/** Persist rows through the caller's SQL context; notification belongs after its transaction commits. */
export const enqueue: (
  effects: ReadonlyArray<PendingOrchestrationEffectV2>,
) => Effect.Effect<void, EffectOutboxError, SqlClient.SqlClient> = Effect.fnUntraced(
  function* (effects: ReadonlyArray<PendingOrchestrationEffectV2>) {
    if (effects.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    const deletionWriterFence = yield* DeletionWriterFence.make;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* deletionWriterFence.assertMutation({
          threadIds: effects.map((effect) => effect.threadId),
        });
        yield* sql.batch(yield* prepareEnqueue(sql, effects));
      }),
    );
    // Do not signal here: callers enqueue inside a larger transaction,
    // and workers must only observe availability after that transaction
    // commits. EventSink owns the corresponding post-commit notification.
  },
  Effect.mapError((cause) => new EffectOutboxError({ operation: "enqueue", cause })),
);
