import {
  CommandId,
  NodeId,
  NonNegativeInt,
  OrchestratorMcpFailure,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import * as Access from "../../mcp/McpToolAccess.ts";
import { CommandReceiptStoreV2 } from "../../orchestration-v2/CommandReceiptStore.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { makeRemoteSendReceiptStore } from "../orchestration/RemoteSendReceiptStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { evidenceDigest } from "../remoteAdmissionIntegration/LaunchRecovery.ts";
import { enabledForTaskPeer } from "./LaunchCancellation.ts";
import { delegatedPeerOrigin } from "./LaunchFences.ts";
import { makeDelegatedLaunchEvidence } from "./LaunchEvidence.ts";
import {
  makeTaskStopStore,
  ScopedTaskStop,
  TaskStopProofError,
  type TaskStopScope,
} from "./StopScope.ts";

export const DELEGATED_TASK_STOP_VERSION = "jones.delegated-task-stop/v1";

const scopeFields = {
  threadId: ThreadId,
  originalRunId: RunId,
  taskId: NodeId,
  generation: NonNegativeInt,
};

export const StopDelegatedTaskTool = Tool.make("t3_delegated_task_stop", {
  description: "Record a Stop for the original run of one linked task and its owned work.",
  parameters: Schema.Struct({
    ...scopeFields,
    followUp: Schema.optionalKey(
      Schema.Struct({
        clientRequestId: Schema.NonEmptyString,
        requestDigest: Schema.NonEmptyString,
        threadCreatedAt: Schema.NonEmptyString,
      }),
    ),
  }),
  success: Schema.Struct({ ...scopeFields, state: Schema.Literal("accepted") }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext,
    SqlClient.SqlClient,
    CommandReceiptStoreV2,
    EventSinkV2,
    ProjectionStoreV2,
    ThreadManagementService,
  ],
})
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, enabledForTaskPeer);

const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Stop for this task's original run is still unconfirmed.",
  });

export const acceptDelegatedTaskStop = Effect.fn("RemoteDelegation.acceptStop")(function* (
  input: Tool.Parameters<typeof StopDelegatedTaskTool>,
) {
  const scope = yield* McpInvocationContext;
  const origin = delegatedPeerOrigin(scope);
  if (origin === undefined)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "A linked task origin is required to stop its run.",
    });
  const { threadId, originalRunId, taskId, generation, followUp } = input;
  const sql = yield* SqlClient.SqlClient;
  const launch = makeDelegatedLaunchEvidence(
    yield* CommandReceiptStoreV2,
    yield* EventSinkV2,
    yield* ProjectionStoreV2,
  );
  const sends = makeRemoteSendReceiptStore(sql, makeJonesTablePresence(sql));
  const verify: Extract<TaskStopScope, { kind: "linked" }>["verify"] = Effect.fnUntraced(
    function* (projection) {
      if (projection.thread.linkOrigin?.sessionId !== origin.sessionId) return false;
      if (followUp === undefined) {
        const birth = yield* launch(
          CommandId.make(threadId),
          origin,
          projection.thread.projectId,
          projection,
        );
        return birth.state === "started" && birth.runId === originalRunId;
      }
      if (DateTime.formatIso(projection.thread.createdAt) !== followUp.threadCreatedAt)
        return false;
      const receipt = yield* sends.lookup({
        originNamespace: scope.requestNamespace,
        linkSessionId: origin.sessionId,
        threadId,
        clientRequestId: followUp.clientRequestId,
        requestDigest: followUp.requestDigest,
        expectedThreadCreatedAt: followUp.threadCreatedAt,
      });
      if (
        receipt.outcome !== "accepted" ||
        receipt.sent.runId !== originalRunId ||
        receipt.sent.delivery === "steered"
      )
        return false;
      const run = projection.runs.find(({ id }) => id === originalRunId);
      const message = projection.messages.find(
        (message) =>
          message.id === receipt.sent.messageId &&
          message.role === "user" &&
          message.runId === originalRunId &&
          message.linkedSender?.environmentId === origin.environmentId &&
          message.linkedSender.threadId === origin.threadId,
      );
      if (run === undefined || message === undefined) return false;
      if (receipt.sent.delivery !== "restarted") return true;
      const attempt = projection.attempts.find(
        (attempt) => attempt.runId === run.id && attempt.rootNodeId === message.nodeId,
      );
      if (attempt !== undefined) return { startAttemptId: attempt.id };
      // Restart can create a new queued run. No in-place attempt exists in this case.
      return run.userMessageId === message.id && run.activeAttemptId === null;
    },
    Effect.mapError(() => new TaskStopProofError({})),
  );
  const threads = yield* ThreadManagementService;
  const commandId = CommandId.make(`command:linked-task-stop:${evidenceDigest([origin, input])}`);
  yield* threads
    .dispatch({ type: "thread.stop", commandId, threadId })
    .pipe(
      Effect.provideService(ScopedTaskStop, { kind: "linked", originalRunId, verify }),
      Effect.mapError(unavailable),
    );
  // A replay can confirm the same execution once all receiver-owned controls settle.
  // Terminal failures and process-loss cancellation leave the original debt open.
  const confirmed = yield* makeTaskStopStore(sql)
    .confirmed(threadId, commandId)
    .pipe(Effect.mapError(unavailable));
  if (!confirmed) return yield* unavailable();
  return { state: "accepted", threadId, originalRunId, taskId, generation } as const;
});

export const toolkit = Toolkit.make(StopDelegatedTaskTool);
export const handlers = Access.toLayer(toolkit, {
  t3_delegated_task_stop: Access.writesThreads(
    ({ threadId }) => [threadId],
    acceptDelegatedTaskStop,
  ),
});
