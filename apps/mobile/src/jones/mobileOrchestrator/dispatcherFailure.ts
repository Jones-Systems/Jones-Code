import { readT3ToolCall } from "@t3tools/client-runtime/t3ToolSummary";
import {
  ChatAttachment,
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { latestRootProviderFailureItem } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Schema from "effect/Schema";

import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import { readOrchestratorRequest } from "./draft";
import { observedRoutingEvidence } from "./receipts";

const identity = {
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  routingRequestId: Schema.String.check(Schema.isNonEmpty()),
};
const recovery = Schema.Struct({
  ...identity,
  text: Schema.String,
  attachmentIds: Schema.optional(Schema.Array(Schema.String)),
  attachmentNames: Schema.Array(Schema.String),
  // Stored message references are reusable on their owning environment.
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  runId: Schema.optional(RunId),
  failure: Schema.optional(Schema.Struct({ message: Schema.optional(Schema.String) })),
  routingObserved: Schema.optional(Schema.Literal(true)),
  destinations: Schema.optional(
    Schema.Array(Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId })),
  ),
  retry: Schema.optional(Schema.Struct(identity)),
  dismissed: Schema.optional(Schema.Literal(true)),
});
export type DispatcherRecovery = typeof recovery.Type;
const isRecovery = Schema.is(recovery);

export function readDispatcherRecoveries(
  value: unknown,
): readonly DispatcherRecovery[] | undefined {
  return Array.isArray(value) ? value.filter(isRecovery) : undefined;
}

export function dispatcherRecoveryKey(record: Pick<DispatcherRecovery, keyof typeof identity>) {
  return JSON.stringify([
    record.environmentId,
    record.threadId,
    record.messageId,
    record.routingRequestId,
  ]);
}

/** A cold-start outbox can replay an accepted row after this request was dismissed. */
export function dismissDispatcherRecovery(record: DispatcherRecovery): DispatcherRecovery {
  return {
    environmentId: record.environmentId,
    threadId: record.threadId,
    messageId: record.messageId,
    routingRequestId: record.routingRequestId,
    text: "",
    attachmentNames: [],
    dismissed: true,
  };
}

/** Only call after the outbox has a receipt or a matching committed server message. */
export function acceptedDispatcherRequest(message: QueuedThreadMessage): DispatcherRecovery | null {
  if (!message.fromOrchestrator) return null;
  const request = readOrchestratorRequest(message.text);
  return request
    ? {
        environmentId: message.environmentId,
        threadId: message.threadId,
        messageId: message.messageId,
        routingRequestId: request.id,
        text: request.text,
        attachmentIds: message.attachments.map(
          (attachment) => attachment.uploadedAttachmentId ?? attachment.id,
        ),
        attachmentNames: message.attachments.map((attachment) => attachment.name),
      }
    : null;
}

type Projection = Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "turnItems"> & {
  readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "id">;
};
type DynamicToolItem = Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
type ThreadError = { readonly lastError?: string | null; readonly lastErrorSource?: string | null };

export function observeDispatcherRequest(
  record: DispatcherRecovery,
  projection: Projection | undefined,
  threadError?: ThreadError | null,
) {
  if (projection?.thread.id !== record.threadId) return null;
  const message = projection.messages.find(
    (entry) =>
      entry.id === record.messageId &&
      entry.threadId === record.threadId &&
      entry.role === "user" &&
      entry.creationSource === "mobile" &&
      readOrchestratorRequest(entry.text)?.id === record.routingRequestId,
  );
  // Once known, preserve the original run binding through projections that omit the message.
  const run = projection.runs.find(
    (entry) =>
      entry.userMessageId === record.messageId &&
      entry.threadId === record.threadId &&
      (record.runId === undefined || entry.id === record.runId),
  );
  if (!run && !message) return null;
  const items = projection.turnItems.filter((item) => item.threadId === record.threadId);
  const rootFailure = latestRootProviderFailureItem(run ?? null, items);
  const correlatedError =
    run && threadError?.lastErrorSource?.startsWith(`${run.id}@`) ? threadError.lastError : null;
  const failure =
    run?.status === "failed"
      ? { message: rootFailure?.failure.message ?? correlatedError ?? undefined }
      : undefined;
  return {
    message,
    run,
    failure,
    // These codes are emitted by the server when it fails a still-queued run.
    failedBeforeStart:
      run?.startedAt === null &&
      run.workStartedAt === undefined &&
      (rootFailure?.failure.code === "queued_start_failed" ||
        rootFailure?.failure.code === "context_handoff_unsupported"),
  };
}

function dispatcherRunIds(record: DispatcherRecovery, projection: Projection): ReadonlySet<RunId> {
  const scopedRuns = new Set(
    projection.runs
      .filter((run) => run.threadId === record.threadId && run.userMessageId === record.messageId)
      .map((run) => run.id),
  );
  if (record.runId !== undefined) scopedRuns.add(record.runId);
  return scopedRuns;
}

export function dispatcherDeferredWork(
  record: DispatcherRecovery,
  projection: OrchestrationV2ThreadProjection | undefined,
) {
  if (projection?.thread.id !== record.threadId) return [];
  const scopedRuns = dispatcherRunIds(record, projection);
  return projection.visibleTurnItems.flatMap(({ item, sourceItemId, sourceThreadId }) =>
    sourceThreadId === record.threadId &&
    item.runId !== null &&
    scopedRuns.has(item.runId) &&
    item.deferredWork?.cursor
      ? [sourceItemId]
      : [],
  );
}

export function dispatcherRoutingCalls(
  record: DispatcherRecovery,
  projection: Projection | undefined,
) {
  if (projection?.thread.id !== record.threadId) return [];
  const scopedRuns = dispatcherRunIds(record, projection);
  return projection.turnItems.filter((item): item is DynamicToolItem => {
    if (item.type !== "dynamic_tool" || item.threadId !== record.threadId) return false;
    const tool = resolveT3McpToolId(item.toolName);
    if (tool !== "t3_thread_send" && tool !== "t3_thread_launch") return false;
    const { args } = readT3ToolCall(item.input, undefined);
    const operationId = args?.clientRequestId;
    const exact =
      typeof operationId === "string" &&
      (operationId.startsWith(`${record.routingRequestId}:`) ||
        operationId.startsWith(`${record.routingRequestId}-`));
    // A related call with missing/summarized inputs still fences retry.
    return exact || (item.runId !== null && scopedRuns.has(item.runId));
  });
}

export function dispatcherRoutingOutcome(
  record: DispatcherRecovery,
  calls: readonly DynamicToolItem[],
  failedBeforeStart: boolean,
) {
  const destinations = new Map<string, ScopedThreadRef>(
    record.destinations?.map((target) => [
      JSON.stringify([target.environmentId, target.threadId]),
      target,
    ]),
  );
  let held = false;
  let unknown = false;
  for (const item of calls) {
    const evidence = observedRoutingEvidence(record.environmentId, record.routingRequestId, item);
    if (evidence?.kind === "routed") {
      const target = evidence.target;
      destinations.set(JSON.stringify([target.environmentId, target.threadId]), target);
    } else if (evidence?.kind === "held") {
      held = true;
    } else if (!evidence || evidence.kind === "unknown") {
      unknown = true;
    }
  }
  return {
    destinations: [...destinations.values()],
    held,
    unknown,
    canRetry:
      failedBeforeStart && !record.routingObserved && destinations.size === 0 && calls.length === 0,
  };
}
