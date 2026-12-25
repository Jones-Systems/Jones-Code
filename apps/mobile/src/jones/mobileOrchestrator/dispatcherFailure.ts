import {
  deriveDispatcherFailureRecovery,
  dispatcherSlotFailure,
} from "@t3tools/client-runtime/jones/dispatcher";
import { readT3ToolCall } from "@t3tools/client-runtime/t3ToolSummary";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  DispatcherRecoveredRequest,
  DispatcherSlotState,
} from "@t3tools/contracts/jones/dispatcher";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Schema from "effect/Schema";

import { DispatcherRerouteOrigin, type QueuedThreadMessage } from "../../state/thread-outbox-model";
import {
  AnswerReplySchema,
  classifyOrchestratorPreamble,
  readOrchestratorRequest,
  recoverOrchestratorAnswerReply,
} from "./draft";
import {
  dispatcherProviderFailure,
  dispatcherRunBinding,
  observedRoutingEvidence,
} from "./receipts";

const identity = {
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  routingRequestId: Schema.String.check(Schema.isNonEmpty()),
};
const envelopeMetadata = {
  preamble: Schema.optionalKey(Schema.Literals(["full", "short"])),
  answerReply: Schema.optionalKey(AnswerReplySchema),
};
const RetainedDispatcherAttention = Schema.Literals([
  "needs-input",
  "unconfirmed",
  "destination_unreachable",
  "held",
  "declined",
  "unknown",
  "attach-required",
]);
const recovery = Schema.Struct({
  ...identity,
  ...envelopeMetadata,
  text: Schema.String,
  reroutedFrom: Schema.optionalKey(DispatcherRerouteOrigin),
  attachmentIds: Schema.optional(Schema.Array(Schema.String)),
  attachmentNames: Schema.Array(Schema.String),
  // Stored message references are reusable on their owning environment.
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  runId: Schema.optional(RunId),
  terminalStatus: Schema.optional(
    Schema.Literals(["completed", "cancelled", "interrupted", "rolled_back"]),
  ),
  attention: Schema.optional(RetainedDispatcherAttention),
  failure: Schema.optional(Schema.Struct({ message: Schema.optional(Schema.String) })),
  routingObserved: Schema.optional(Schema.Literal(true)),
  destinations: Schema.optional(
    Schema.Array(Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId })),
  ),
  retry: Schema.optional(Schema.Struct({ ...identity, ...envelopeMetadata })),
  /** The owner sent this failed request again. Its receipt stays beside the new attempt's. */
  sentAgain: Schema.optional(Schema.Literal(true)),
  dismissed: Schema.optional(Schema.Literal(true)),
});
export type DispatcherRecovery = typeof recovery.Type;
const isRecovery = Schema.is(recovery);

export function dispatcherEnvelopeMetadata(text: string) {
  const preamble = classifyOrchestratorPreamble(text);
  const answerReply = recoverOrchestratorAnswerReply(text);
  return {
    ...(preamble ? { preamble } : {}),
    ...(answerReply ? { answerReply } : {}),
  };
}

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

/** A second attempt replaces a prompt that never started, but keeps one that reached the agent. */
export function settleDispatcherRetry(
  record: DispatcherRecovery,
  retry: DispatcherRecovery,
): readonly DispatcherRecovery[] {
  return [
    record.sentAgain ? { ...record, retry: undefined } : dismissDispatcherRecovery(record),
    retry,
  ];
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
        ...(message.reroutedFrom ? { reroutedFrom: message.reroutedFrom } : {}),
        ...dispatcherEnvelopeMetadata(message.text),
        attachmentIds: message.attachments.map(
          (attachment) => attachment.uploadedAttachmentId ?? attachment.id,
        ),
        attachmentNames: message.attachments.map((attachment) => attachment.name),
      }
    : null;
}

/**
 * Points this phone's requests at the Dispatcher that received them after the first one failed, so
 * the old failure stops asking for a retry. Returns the same array when nothing moved.
 */
export function followRecoveredRequests(
  records: readonly DispatcherRecovery[],
  environmentId: EnvironmentId,
  recovered: readonly DispatcherRecoveredRequest[],
): readonly DispatcherRecovery[] {
  let moved = false;
  const next = records.map((record) => {
    const target =
      record.environmentId === environmentId &&
      recovered.find(
        ({ fromThreadId, fromMessageId }) =>
          fromThreadId === record.threadId && fromMessageId === record.messageId,
      );
    if (!target) return record;
    moved = true;
    // What the failed run recorded says nothing about the run that replaced it.
    const {
      runId: _runId,
      terminalStatus: _terminalStatus,
      attention: _attention,
      failure: _failure,
      retry: _retry,
      sentAgain: _sentAgain,
      ...request
    } = record;
    return { ...request, threadId: target.threadId, messageId: target.messageId };
  });
  return moved ? next : records;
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
  const { run, runId } = dispatcherRunBinding(
    projection.runs,
    record.threadId,
    record.messageId,
    message?.runId,
    record.runId,
  );
  if (!run && !message) return null;
  const { item: rootFailure, reason } = dispatcherProviderFailure(
    run,
    projection.turnItems.filter((item) => item.threadId === record.threadId),
    threadError,
  );
  const failure = run?.status === "failed" ? { message: reason } : undefined;
  return {
    message,
    run,
    runId,
    failure,
    // These codes are emitted by the server when it fails a still-queued run.
    failedBeforeStart:
      run?.startedAt === null &&
      run.userMessageId === record.messageId &&
      run.workStartedAt === undefined &&
      (rootFailure?.failure.code === "queued_start_failed" ||
        rootFailure?.failure.code === "context_handoff_unsupported"),
  };
}

function dispatcherRunIds(record: DispatcherRecovery, projection: Projection): ReadonlySet<RunId> {
  const observation = observeDispatcherRequest(record, projection);
  const scopedRuns = new Set<RunId>();
  if (observation?.runId !== undefined) scopedRuns.add(observation.runId);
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

export interface DispatcherRecoveryTarget extends ScopedThreadRef {
  readonly slot: DispatcherSlotState | undefined;
  readonly canOperate: boolean;
  readonly label?: string | undefined;
}

interface RecoveryHost {
  readonly environmentId: EnvironmentId;
  readonly slot?: DispatcherSlotState | undefined;
  readonly reachable: boolean;
}

/** Each host's bound Dispatcher, and every replaced one that still holds a failed request. */
export function dispatcherRecoveryTargets(
  hosts: readonly RecoveryHost[],
  label: (environmentId: EnvironmentId) => string,
): DispatcherRecoveryTarget[] {
  return hosts.flatMap(({ environmentId, slot, reachable }) => {
    if (!slot?.binding) return [];
    const shared = { environmentId, label: label(environmentId) };
    const bound = slot.binding.threadId;
    const held = new Set(slot.heldRequests?.map(({ threadId }) => threadId));
    held.delete(bound);
    return [
      { ...shared, threadId: bound, slot, canOperate: reachable },
      // Without a slot the card offers no reset, which would replace the working Dispatcher.
      ...[...held].map((threadId) => ({
        ...shared,
        threadId,
        slot: undefined,
        canOperate: reachable,
      })),
    ];
  });
}

export function deriveMobileDispatcherFailure(
  target: DispatcherRecoveryTarget,
  projection: Parameters<typeof deriveDispatcherFailureRecovery>[0]["projection"],
  live: boolean,
  threadError?: ThreadError | null,
) {
  return deriveDispatcherFailureRecovery({
    ref: target,
    projection,
    live,
    slotFailure: dispatcherSlotFailure(target.slot),
    threadError,
  });
}
