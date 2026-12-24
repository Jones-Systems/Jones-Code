import { type MessageId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import type * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import type * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { isCurrentReplayOwner } from "../orchestration/DelegatedWakeDelivery.ts";

type ReplayCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "thread.create" | "message.dispatch" | "delegated_task.request" }
>;

const invalidReplay = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The recorded command outcome cannot be reconstructed. Retry the same key unchanged.",
  });

/** Keep new batch IDs within the Preview and peer limits while replaying prior oversized IDs. */
export const batchThreadId = Effect.fn("jones.mcp.batchThreadId")(function* (
  digest: Digest.Digest["Service"],
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getCommandReceipt">,
  commandId: ReplayCommand["commandId"],
  previousId: ThreadId,
) {
  if (previousId.length < 128) return previousId;
  const receipt = yield* threads.getCommandReceipt(commandId).pipe(Effect.mapError(invalidReplay));
  if (Option.isSome(receipt) && receipt.value.threadId === previousId) return previousId;
  const key = yield* digest
    .digest(Digest.sha256, new TextEncoder().encode(commandId))
    .pipe(Effect.orDie);
  return ThreadId.make(`thread:mcp:sha256:${Hex.encode(key)}`);
});

/** Read errors and rejected receipts never authorize a fresh admission. */
const hasAcceptedReceipt = Effect.fn("jones.mcp.hasAcceptedReceipt")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getCommandReceipt">,
  commandId: ReplayCommand["commandId"],
  commandType: ReplayCommand["type"],
  threadId: ThreadId,
) {
  const receipt = yield* threads.getCommandReceipt(commandId).pipe(Effect.mapError(invalidReplay));
  if (Option.isNone(receipt)) return false;
  if (
    receipt.value.commandId !== commandId ||
    receipt.value.commandType !== commandType ||
    receipt.value.threadId !== threadId
  )
    return yield* invalidReplay();
  if (receipt.value.status !== "accepted")
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "This command key has an authoritative rejection and cannot start revised work.",
    });
  return true;
});

export const acceptedReplay = Effect.fn("jones.mcp.acceptedReplay")(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getCommandReceipt" | "dispatch"
  >,
  command: Exclude<ReplayCommand, { type: "delegated_task.request" }>,
) {
  if (!(yield* hasAcceptedReceipt(threads, command.commandId, command.type, command.threadId)))
    return undefined;
  return yield* replayAccepted(threads, command);
});

const replayAccepted = Effect.fn("jones.mcp.replayAccepted")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "dispatch">,
  command: ReplayCommand,
) {
  // Accepted receipts are immutable. Reusing that exact ID/aggregate reads its
  // events through the orchestrator's receipt path, before any current catalog work.
  // This is command-key replay, not a whole-payload equality guarantee.
  const result = yield* threads.dispatch(command).pipe(Effect.mapError(invalidReplay));
  if (
    result.storedEvents.length === 0 ||
    result.storedEvents.some((stored) => stored.commandId !== command.commandId)
  ) {
    return yield* invalidReplay();
  }
  return result;
});

export const recordedCreation = Effect.fn("jones.mcp.recordedCreation")(function* (
  result: Orchestrator.OrchestratorV2DispatchResult,
  threadId: ThreadId,
) {
  const event = result.storedEvents.find(
    (stored) => stored.event.type === "thread.created" && stored.event.threadId === threadId,
  )?.event;
  if (event?.type !== "thread.created" || event.payload.id !== threadId)
    return yield* invalidReplay();
  return event.payload;
});

export const canObserveReplay = Effect.fn("jones.mcp.canObserveReplay")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadShell">,
  parentThreadId: ThreadId,
  ownerRunId: RunId,
) {
  const shell = yield* threads.getThreadShell(parentThreadId).pipe(Effect.mapError(invalidReplay));
  return isCurrentReplayOwner(shell, ownerRunId);
});

/** The task's provider identifies the child. Only the owning run proves the caller's identity. */
export const recordedDelegation = Effect.fn("jones.mcp.recordedDelegation")(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getCommandReceipt" | "dispatch" | "getThreadRecords"
  >,
  commandId: ReplayCommand["commandId"],
  caller: { readonly threadId: ThreadId; readonly providerInstanceId: ProviderInstanceId },
  loadVisibleChild: (
    id: ThreadId,
  ) => Effect.Effect<Pick<OrchestrationV2ThreadProjection, "thread">, OrchestratorMcpFailure>,
) {
  const parentThreadId = caller.threadId;
  if (!(yield* hasAcceptedReceipt(threads, commandId, "delegated_task.request", parentThreadId)))
    return undefined;
  const id = derive.delegatedTaskNode({ commandId });
  const { subagents, thread } = yield* threads
    .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [id] })
    .pipe(Effect.mapError(invalidReplay));
  const current = subagents.find((task) => task.id === id);
  if (
    !current ||
    current.origin !== "app_owned" ||
    current.threadId !== parentThreadId ||
    current.runId === null ||
    current.childThreadId !== derive.delegatedTaskThread({ commandId }) ||
    thread.deletedAt !== null
  )
    return yield* invalidReplay();
  const { runs } = yield* threads
    .getThreadRecords(parentThreadId, ["runs"], { runIds: [current.runId] })
    .pipe(Effect.mapError(invalidReplay));
  const owner = runs.find((run) => run.id === current.runId);
  if (!owner || owner.threadId !== parentThreadId || owner.rootNodeId !== current.parentNodeId)
    return yield* invalidReplay();
  if (owner.providerInstanceId !== caller.providerInstanceId)
    return yield* new OrchestratorMcpFailure({
      code: "parent_not_active",
      message: "The calling provider does not own the recorded parent run.",
    });
  const { thread: visible } = yield* loadVisibleChild(current.childThreadId);
  if (
    visible.id !== current.childThreadId ||
    visible.deletedAt !== null ||
    visible.lineage.parentThreadId !== parentThreadId ||
    visible.lineage.relationshipToParent !== "subagent" ||
    visible.forkedFrom?.type !== "node" ||
    visible.forkedFrom.nodeId !== id
  )
    return yield* invalidReplay();
  const result = yield* replayAccepted(threads, {
    type: "delegated_task.request",
    commandId,
    parentThreadId,
    parentRunId: owner.id,
    parentNodeId: current.parentNodeId,
    task: current.prompt,
    modelSelection: current.modelSelection ?? visible.modelSelection,
    runtimeMode: visible.runtimeMode,
    interactionMode: visible.interactionMode,
    createdBy: "agent",
    creationSource: "mcp",
  });
  const event = result.storedEvents.find(
    (stored) =>
      stored.event.type === "subagent.updated" &&
      stored.event.threadId === parentThreadId &&
      stored.event.payload.origin === "app_owned",
  )?.event;
  if (
    event?.type !== "subagent.updated" ||
    event.payload.threadId !== parentThreadId ||
    result.replayed !== true ||
    event.nodeId !== id ||
    event.runId !== owner.id ||
    event.payload.id !== id ||
    event.payload.runId !== owner.id ||
    event.payload.parentNodeId !== current.parentNodeId ||
    event.payload.childThreadId !== current.childThreadId
  ) {
    return yield* invalidReplay();
  }
  const task = event.payload;
  const child = yield* recordedCreation(result, task.childThreadId!);
  if (
    child.lineage.parentThreadId !== parentThreadId ||
    child.forkedFrom?.type !== "node" ||
    child.forkedFrom.nodeId !== task.id ||
    child.lineage.relationshipToParent !== "subagent" ||
    child.modelSelection.instanceId !== task.providerInstanceId ||
    child.modelSelection.model !== task.model
  ) {
    return yield* invalidReplay();
  }
  return { task, owner };
});

export const recordedMessage = Effect.fn("jones.mcp.recordedMessage")(function* (
  result: Orchestrator.OrchestratorV2DispatchResult,
  threadId: ThreadId,
  messageId: MessageId,
  senderThreadId: ThreadId,
) {
  if (
    !result.storedEvents.some(
      (stored) =>
        stored.event.type === "message.updated" &&
        stored.event.threadId === threadId &&
        stored.event.payload.id === messageId &&
        stored.event.payload.senderThreadId === senderThreadId,
    )
  )
    return yield* invalidReplay();
});
