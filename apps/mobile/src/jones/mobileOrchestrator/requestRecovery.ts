import {
  derivePendingThreadRequests,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { MessageId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import { queuedThreadDeliveryStatus } from "../threadConfiguration/outboxDelivery";
import { readOrchestratorRequest } from "./draft";

export function isUnknownOrchestratorDelivery(message: QueuedThreadMessage): boolean {
  return (
    message.fromOrchestrator === true &&
    message.issuance?.state !== "unissued" &&
    queuedThreadDeliveryStatus(message) === "unknown"
  );
}

type RecoveryProjection = Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "turnItems"> & {
  readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "id">;
  readonly messages: ReadonlyArray<
    Pick<
      OrchestrationV2ThreadProjection["messages"][number],
      "id" | "threadId" | "role" | "creationSource" | "text"
    > &
      Partial<Pick<OrchestrationV2ThreadProjection["messages"][number], "runId">>
  >;
  readonly runs: ReadonlyArray<
    Pick<OrchestrationV2ThreadProjection["runs"][number], "id" | "userMessageId">
  >;
};

export interface DispatcherClarification {
  readonly messageId: MessageId;
  readonly routingRequestId: string;
  readonly requestId: RuntimeRequestId;
  readonly questionId: string | null;
  readonly questions: ThreadPendingUserInput["questions"];
  readonly responseCapability: ThreadPendingUserInput["responseCapability"];
  readonly text: string;
}

/** Pending questions can outlive their run and may belong to an older submission. */
export function dispatcherClarifications(
  projection: RecoveryProjection | undefined,
): ReadonlyArray<DispatcherClarification> {
  if (!projection) return [];
  const messages = new Map(projection.messages.map((message) => [message.id, message]));
  const runs = new Map(projection.runs.map((run) => [run.id, run]));
  const items = new Map(
    projection.turnItems.flatMap((item) =>
      item.type === "user_input_request" ? [[item.requestId, item] as const] : [],
    ),
  );
  const requests = new Map(projection.runtimeRequests.map((request) => [request.id, request]));
  return derivePendingThreadRequests(projection).userInputs.flatMap((input) => {
    const item = items.get(input.requestId);
    if (item?.threadId !== projection.thread.id) return [];
    const capability = requests.get(input.requestId)?.responseCapability;
    const checkoutMessageId =
      capability?.type === "message" && input.questions.some(({ id }) => id === "checkout-recovery")
        ? capability.checkoutRecovery?.messageId
        : undefined;
    const run = item.runId ? runs.get(item.runId) : undefined;
    const messageId =
      checkoutMessageId ?? (run ? matchRunMessage(item, run, projection) : undefined);
    const message = messageId ? messages.get(messageId) : undefined;
    if (
      message?.threadId !== projection.thread.id ||
      message.role !== "user" ||
      message.creationSource !== "mobile"
    ) {
      return [];
    }
    const request = readOrchestratorRequest(message.text);
    if (!request) return [];
    return [
      {
        messageId: message.id,
        routingRequestId: request.id,
        requestId: input.requestId,
        questionId: dispatcherFreeTextQuestionId(input),
        questions: input.questions,
        responseCapability: input.responseCapability,
        text: request.text,
      },
    ];
  });
}

function matchRunMessage(
  item: Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>,
  run: RecoveryProjection["runs"][number],
  projection: RecoveryProjection,
): MessageId | undefined {
  const linkedItems = projection.turnItems.filter(
    (entry): entry is Extract<OrchestrationV2TurnItem, { type: "user_message" }> =>
      entry.type === "user_message" &&
      entry.threadId === projection.thread.id &&
      entry.runId === run.id,
  );
  const parent = linkedItems.find((entry) => entry.id === item.parentItemId);
  const candidates = new Set([
    run.userMessageId,
    ...linkedItems.map((entry) => entry.messageId),
    ...projection.messages
      .filter(
        (entry) =>
          entry.threadId === projection.thread.id &&
          entry.role === "user" &&
          entry.runId === run.id,
      )
      .map((entry) => entry.id),
  ]);
  // A provider turn can consume several steers. Match it only if every
  // candidate has a turn binding and that turn has exactly one input.
  const sameTurn =
    item.providerTurnId === null
      ? []
      : linkedItems.filter((entry) => entry.providerTurnId === item.providerTurnId);
  const uniquelyBound =
    sameTurn.length === 1 &&
    [...candidates].every((candidate) =>
      linkedItems.some((entry) => entry.messageId === candidate && entry.providerTurnId !== null),
    )
      ? sameTurn[0]?.messageId
      : undefined;
  return (
    parent?.messageId ?? uniquelyBound ?? (candidates.size === 1 ? run.userMessageId : undefined)
  );
}

function dispatcherFreeTextQuestionId(input: ThreadPendingUserInput): string | null {
  const question = input.questions.length === 1 ? input.questions[0] : undefined;
  return input.responseCapability !== "not_resumable" &&
    question !== undefined &&
    question.allowCustomAnswer !== false &&
    !question.multiSelect &&
    question.options.length === 0
    ? question.id
    : null;
}

export function clarificationDraftKey(
  target: ScopedThreadRef,
  requestId: RuntimeRequestId,
): string {
  return `${target.environmentId}:orchestrator-clarification:${JSON.stringify([target.threadId, requestId])}`;
}

export function dispatcherContinuation(
  clarification: Pick<DispatcherClarification, "routingRequestId" | "messageId" | "requestId">,
  text: string,
): string {
  return (
    `Continuation of mobile routing request ${clarification.routingRequestId} (original message ${clarification.messageId}, clarification ${clarification.requestId}). ` +
    "Read the original owner message together with their reply below. Reconcile routing under the original request ID before acting. If it was already routed, report that receipt. If delivery is still unknown, hold.\n\n" +
    text
  );
}
