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
import { type StopReason, unconfirmedStop } from "./StopDebt.ts";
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

const unconfirmed = (reason: StopReason) =>
  unconfirmedStop("Stop for this task's original run is still unconfirmed.", reason);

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
  // The writer reports any refusal as a dispatch error, so its cause is kept here.
  let refusal: StopReason = "stop_not_recorded";
  const verifyRun: Extract<TaskStopScope, { kind: "linked" }>["verify"] = Effect.fnUntraced(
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
      if (receipt.delivery !== "restarted") return true;
      if (sent.attempt?.reason === "steering_restart") return { startAttemptId: sent.attempt.id };
      // Restart can create a new queued run. No in-place attempt exists in this case.
      return (
        sent.run.userMessageId === sent.message.id &&
        (sent.attempt?.attemptOrdinal === 1 || sent.run.activeAttemptId === null)
      );
    },
    // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
    Effect.mapError(() => new TaskStopProofError({})),
  );
  const verify: typeof verifyRun = (projection) =>
    verifyRun(projection).pipe(
      Effect.tap((proof) =>
        Effect.sync(() => {
          refusal =
            proof !== false
              ? "stop_not_recorded"
              : followUp === undefined
                ? "birth_verification_failed"
                : "missing_send_proof";
        }),
      ),
      Effect.tapError(() =>
        Effect.sync(() => {
          refusal = "read_unavailable";
        }),
      ),
    );
  const threads = yield* ThreadManagementService;
  const commandId = CommandId.make(`command:linked-task-stop:${evidenceDigest([origin, input])}`);
  yield* threads.dispatch({ type: "thread.stop", commandId, threadId }).pipe(
    Effect.provideService(ScopedTaskStop, { kind: "linked", originalRunId, verify }),
    Effect.mapError(() => unconfirmed(refusal)),
  );
  // A replay can confirm the same execution once all receiver-owned controls settle.
  // Terminal failures and process-loss cancellation leave the original debt open.
  const proof = yield* makeTaskStopStore(sql)
    .proof(threadId, commandId)
    .pipe(Effect.mapError(() => unconfirmed("read_unavailable")));
  if (proof !== "confirmed") return yield* unconfirmed(proof);
  return { state: "accepted", threadId, originalRunId, taskId, generation } as const;
});

export const toolkit = Toolkit.make(StopDelegatedTaskTool);
export const handlers = Access.toLayer(toolkit, {
  t3_delegated_task_stop: Access.writesThreads(
    ({ threadId }) => [threadId],
    acceptDelegatedTaskStop,
  ),
});
