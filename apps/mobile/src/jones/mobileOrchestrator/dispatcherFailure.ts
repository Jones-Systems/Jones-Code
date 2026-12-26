import {
  deriveDispatcherFailureRecovery,
  dispatcherSlotFailure,
} from "@t3tools/client-runtime/jones/dispatcher";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  DispatcherRecoveredRequest,
  DispatcherSlotState,
} from "@t3tools/contracts/jones/dispatcher";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";

import { DispatcherRerouteOrigin, type QueuedThreadMessage } from "../../state/thread-outbox-model";
import {
  AnswerReplySchema,
  classifyOrchestratorPreamble,
  readOrchestratorRequest,
  recoverOrchestratorAnswerReply,
} from "./draft";
import {
  EMPTY_DEFERRED_WORK,
  EMPTY_ROUTING_CALLS,
  getProjectionDispatcherIndex,
  mergeIndexedRoutingCalls,
  type DynamicToolItem,
  type IndexedDispatcherProjection,
} from "./projectionIndex";
import {
  blockedPreflightFromIndex,
  observedRoutingEvidence,
  routingReceiptEntries,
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

type Projection = IndexedDispatcherProjection;
type ThreadError = { readonly lastError?: string | null; readonly lastErrorSource?: string | null };

export function observeDispatcherRequest(
  record: DispatcherRecovery,
  projection: Projection | undefined,
  threadError?: ThreadError | null,
) {
  if (projection?.thread.id !== record.threadId) return null;
  const index = getProjectionDispatcherIndex(projection);
  const indexedMessage = index.firstMobileRequestByMessageId.get(record.messageId);
  const message =
    indexedMessage?.request.id === record.routingRequestId ? indexedMessage.message : undefined;
  const original = index.runsByUserMessageId.get(record.messageId);
  // The message assignment survives a queue-to-steer move. The old run still names
  // this message as its input, even after cancellation.
  const runId = message?.runId ?? record.runId ?? original?.id;
  const run = runId !== undefined ? index.runsById.get(runId) : undefined;
  if (!run && !message) return null;
  const rootFailure =
    run?.status === "failed" ? (index.rootFailureByRunId.get(run.id) ?? null) : null;
  const correlatedError =
    run && threadError?.lastErrorSource?.startsWith(`${run.id}@`) ? threadError.lastError : null;
  const reason = rootFailure?.failure.message.trim() || correlatedError?.trim() || undefined;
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

export function dispatcherDeferredWork(
  record: DispatcherRecovery,
  projection: OrchestrationV2ThreadProjection | undefined,
) {
  if (projection?.thread.id !== record.threadId) return EMPTY_DEFERRED_WORK;
  const observation = observeDispatcherRequest(record, projection);
  if (observation?.runId === undefined) return EMPTY_DEFERRED_WORK;
  return (
    getProjectionDispatcherIndex(projection).deferredWorkByRunId.get(observation.runId) ??
    EMPTY_DEFERRED_WORK
  );
}

export function dispatcherRoutingCalls(
  record: DispatcherRecovery,
  projection: Projection | undefined,
) {
  if (projection?.thread.id !== record.threadId) return EMPTY_ROUTING_CALLS;
  const index = getProjectionDispatcherIndex(projection);
  const observation = observeDispatcherRequest(record, projection);
  const runId = observation?.runId;
  // A related call with missing/summarized inputs still fences retry.
  return mergeIndexedRoutingCalls([
    runId !== undefined ? index.routingCallsByRunId.get(runId) : undefined,
    index.routingCallsByColonPrefix.get(record.routingRequestId),
    index.routingCallsByDashPrefix.get(record.routingRequestId),
  ]);
}

/**
 * Returns true when a finished local record has nothing left to display, wake, or persist
 * against the active projection (either out-of-window with no later-run routing calls, or
 * confirmed completed in-window with no failure, pending input, later-run calls, or unsaved
 * routing/attachment evidence).
 */
export function isFinishedRecordIdleInProjection(
  record: DispatcherRecovery,
  projection: Projection | undefined,
): boolean {
  if (projection === undefined || projection.thread.id !== record.threadId) return false;
  const index = getProjectionDispatcherIndex(projection);
  const observation = observeDispatcherRequest(record, projection);
  const calls = dispatcherRoutingCalls(record, projection);
  if (observation === null) return calls.length === 0;
  if (
    observation.run === undefined ||
    observation.run.id !== record.runId ||
    observation.run.status !== "completed" ||
    observation.failure !== undefined
  ) {
    return false;
  }
  if (observation.message !== undefined && record.attachments === undefined) return false;
  if (record.runId !== undefined && index.pendingRuntimeRequestRunIds.has(record.runId)) {
    return false;
  }
  // A later-run call matching this request (e.g. destination_unreachable or remote_admission_pending)
  // must wake the card so the refusal is shown and persisted.
  if (calls.some((call) => call.runId !== record.runId)) return false;
  const deferredWork =
    record.runId !== undefined
      ? (index.deferredWorkByRunId.get(record.runId) ?? EMPTY_DEFERRED_WORK)
      : EMPTY_DEFERRED_WORK;
  if (deferredWork.length > 0 && !record.destinations?.length) return false;
  if (calls.length === 0) {
    return (
      observation.message === undefined ||
      blockedPreflightFromIndex(
        record.environmentId,
        index,
        observation.message,
        observation.run,
      ) === null
    );
  }
  if (!record.routingObserved) return false;
  const entries = routingReceiptEntries(record.environmentId, record.routingRequestId, calls);
  if (entries.length === 0) return true;
  const savedDestinations = new Set(
    record.destinations?.map((target) => JSON.stringify([target.environmentId, target.threadId])),
  );
  return entries.every(
    (entry) =>
      !entry.fetch &&
      entry.evidence?.kind === "routed" &&
      savedDestinations.has(
        JSON.stringify([entry.evidence.target.environmentId, entry.evidence.target.threadId]),
      ),
  );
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
