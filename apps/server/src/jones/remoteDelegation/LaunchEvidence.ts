import { CommandId, MessageId, ThreadId, type ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { CommandReceiptStoreV2 } from "../../orchestration-v2/CommandReceiptStore.ts";
import type { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { initialMessageCommandId } from "@t3tools/contracts/jones/deliveryEvidence";
import { readLaunchMessage, recordedLaunchClaim } from "../orchestration/deliveryEvidence.ts";

export interface DelegatedLaunchOrigin {
  readonly sessionId: string;
  readonly environmentId: string;
  readonly threadId: string;
}

export function makeDelegatedLaunchEvidence(
  receipts: Pick<CommandReceiptStoreV2["Service"], "getByCommandId">,
  events: Pick<EventSinkV2["Service"], "readByCommandId">,
  projections: Pick<ProjectionStoreV2["Service"], "getThreadShell">,
) {
  return Effect.fn("RemoteDelegation.readLaunchEvidence")(function* (
    commandId: CommandId,
    origin: DelegatedLaunchOrigin,
    projectId: ProjectId,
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
    const birth = recordedLaunchClaim(input, receipt.value, claimEvents);
    if (
      birth?.linkOrigin?.sessionId !== origin.sessionId ||
      birth.delegatedFrom?.environmentId !== origin.environmentId ||
      birth.delegatedFrom?.threadId !== origin.threadId
    )
      return { state: "unknown" } as const;
    const message = yield* readLaunchMessage(receipts, events, input, receipt.value, claimEvents);
    switch (message.status) {
      case "accepted":
        return { state: "started", threadId, runId: message.run.id } as const;
      case "absent":
        return { state: "shell", threadId, messageRefused: false } as const;
      case "rejected":
        return { state: "shell", threadId, messageRefused: true } as const;
      case "conflict":
        return { state: "unknown" } as const;
    }
  });
}
