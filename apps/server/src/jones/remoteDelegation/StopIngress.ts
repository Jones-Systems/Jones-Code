import { CommandId, NodeId, NonNegativeInt, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { RemoteTaskSendProof } from "@t3tools/contracts/jones/remoteTaskObservation";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import * as Access from "../../mcp/McpToolAccess.ts";
import { CommandReceiptStoreV2 } from "../../orchestration-v2/CommandReceiptStore.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { evidenceDigest } from "../remoteAdmissionIntegration/LaunchRecovery.ts";
import { attributedTaskSend, readTaskSendReceipt } from "./SendProof.ts";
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
    followUp: Schema.optionalKey(RemoteTaskSendProof),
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
      const receipt = yield* readTaskSendReceipt(
        sql,
        scope,
        projection.thread,
        originalRunId,
        followUp,
      );
      if (receipt === undefined) return false;
      const sent = attributedTaskSend(origin, projection, originalRunId, receipt.messageId);
      if (sent === undefined) return false;
      // A provider that cannot take a message while it works restarts the turn for a steer too.
      if (sent.attempt?.reason === "steering_restart") return { startAttemptId: sent.attempt.id };
      if (receipt.delivery !== "restarted") return true;
      // Restart can create a new queued run. No in-place attempt exists in this case.
      return (
        sent.run.userMessageId === sent.message.id &&
        (sent.attempt?.attemptOrdinal === 1 || sent.run.activeAttemptId === null)
      );
    },
    // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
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
