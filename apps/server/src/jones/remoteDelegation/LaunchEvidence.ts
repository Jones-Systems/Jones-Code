import { CommandId, MessageId, ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { initialMessageCommandId } from "@t3tools/contracts/jones/deliveryEvidence";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type {
  CommandReceiptV2,
  CommandReceiptStoreV2,
} from "../../orchestration-v2/CommandReceiptStore.ts";
import type { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import type { RecordedStoredEvent } from "../../orchestration-v2/RecordedTypes.ts";
import { readLaunchMessage, recordedLaunchClaim } from "../orchestration/deliveryEvidence.ts";

export interface DelegatedLaunchOrigin {
  readonly sessionId: string;
  readonly environmentId: string;
  readonly threadId: string;
}

const isLaunchPromptEvent = ({ event }: RecordedStoredEvent) =>
  event.type === "run.created" ||
  (event.type === "message.updated" && event.payload.role === "user");

const readPrunedLaunchRun = Effect.fn("RemoteDelegation.readPrunedLaunchRun")(function* (
  receipts: Pick<CommandReceiptStoreV2["Service"], "getByCommandId">,
  events: Pick<EventSinkV2["Service"], "readByCommandId">,
  claim: CommandReceiptV2,
  claimEvents: ReadonlyArray<RecordedStoredEvent>,
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
) {
  const { commandId, threadId } = claim;
  const birth = claimEvents.find(({ event }) => event.type === "thread.created");
  if (birth === undefined || birth.event.type !== "thread.created") return;
  const message = projection.messages.find(
    (candidate) =>
      candidate.id === MessageId.make(commandId) &&
      candidate.threadId === threadId &&
      candidate.role === "user",
  );
  if (message === undefined) return;
  const run = projection.runs.find(
    (candidate) =>
      candidate.id === message.runId && candidate.threadId === threadId && candidate.ordinal === 1,
  );
  const promptTime = DateTime.toEpochMillis(message.createdAt);
  if (
    run === undefined ||
    DateTime.toEpochMillis(run.requestedAt) !== promptTime ||
    DateTime.toEpochMillis(birth.event.payload.createdAt) > promptTime
  )
    return;

  const promptCommandId = initialMessageCommandId(commandId);
  const separate = yield* receipts.getByCommandId(promptCommandId);
  const carrier = Option.getOrElse(separate, () => claim);
  if (Option.isSome(separate)) {
    if (
      carrier.commandId !== promptCommandId ||
      carrier.status !== "accepted" ||
      carrier.commandType !== "message.dispatch" ||
      carrier.threadId !== threadId ||
      carrier.resultSequence <= claim.resultSequence ||
      claimEvents.some(isLaunchPromptEvent)
    )
      return;
  } else if (carrier.resultSequence < birth.sequence + 2) {
    // A combined receipt must have had room for both prompt and run birth.
    return;
  }
  if (promptTime > DateTime.toEpochMillis(carrier.acceptedAt)) return;

  const surviving = Option.isNone(separate)
    ? claimEvents
    : yield* events.readByCommandId({ commandId: promptCommandId }).pipe(Stream.runCollect);
  const promptEvents = surviving.filter(isLaunchPromptEvent);
  // A complete conflicting pair stays conflicting. Any surviving half must agree.
  if (
    promptEvents.length >= 2 ||
    surviving.some(
      (stored) =>
        stored.commandId !== carrier.commandId || stored.sequence > carrier.resultSequence,
    ) ||
    !promptEvents.every(
      ({ event }) =>
        event.threadId === threadId &&
        (event.type === "run.created"
          ? event.payload.id === run.id && event.payload.userMessageId === message.id
          : event.type === "message.updated" &&
            event.payload.id === message.id &&
            event.payload.runId === run.id),
    )
  )
    return;
  return run.id;
});

export function makeDelegatedLaunchEvidence(
  receipts: Pick<CommandReceiptStoreV2["Service"], "getByCommandId">,
  events: Pick<EventSinkV2["Service"], "readByCommandId">,
  projections: Pick<ProjectionStoreV2["Service"], "getThreadShell">,
) {
  return Effect.fn("RemoteDelegation.readLaunchEvidence")(function* (
    commandId: CommandId,
    origin: DelegatedLaunchOrigin,
    projectId: ProjectId,
    // Only Stop can use a pruned projection to verify an already bound execution.
    // Launch reconciliation still requires the original prompt and run journal.
    retained?: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  ) {
    const threadId = ThreadId.make(commandId);
    const receipt = yield* receipts.getByCommandId(commandId);
    if (Option.isNone(receipt) || receipt.value.status === "rejected") {
      const messageReceipt = yield* receipts.getByCommandId(initialMessageCommandId(commandId));
      const shell = yield* projections.getThreadShell(threadId);
      const claimEvent = yield* events.readByCommandId({ commandId }).pipe(Stream.runHead);
      const separateEvent = yield* events
        .readByCommandId({
          commandId: initialMessageCommandId(commandId),
        })
        .pipe(Stream.runHead);
      if (
        shell !== null ||
        Option.isSome(claimEvent) ||
        Option.isSome(separateEvent) ||
        Option.isSome(messageReceipt) ||
        (Option.isSome(receipt) &&
          (receipt.value.threadId !== threadId || receipt.value.commandType !== "thread.create"))
      )
        return { state: "unknown" } as const;
      return Option.isNone(receipt)
        ? ({ state: "absent" } as const)
        : ({ state: "refused" } as const);
    }
    const claimEvents = yield* events.readByCommandId({ commandId }).pipe(Stream.runCollect);
    const input = {
      commandId,
      threadId,
      projectId,
      initialMessage: { messageId: MessageId.make(commandId) },
    };
    const birth = recordedLaunchClaim(
      input,
      receipt.value,
      claimEvents,
      retained === undefined ? undefined : { allowPrunedEvents: true },
    );
    if (
      birth?.linkOrigin?.sessionId !== origin.sessionId ||
      birth.delegatedFrom?.environmentId !== origin.environmentId ||
      birth.delegatedFrom?.threadId !== origin.threadId
    )
      return { state: "unknown" } as const;
    const message = yield* readLaunchMessage(receipts, events, input, receipt.value, claimEvents);
    if (retained !== undefined && (message.status === "absent" || message.status === "conflict")) {
      const runId = yield* readPrunedLaunchRun(
        receipts,
        events,
        receipt.value,
        claimEvents,
        retained,
      );
      if (runId !== undefined) return { state: "started", threadId, runId } as const;
    }
    switch (message.status) {
      case "accepted":
        return { state: "started", threadId, runId: message.run.id } as const;
      case "absent":
      case "rejected":
        return { state: "shell", threadId } as const;
      case "conflict":
        return { state: "unknown", threadId } as const;
    }
  });
}
