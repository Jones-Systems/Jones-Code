import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2Run,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";

import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import type { EffectOutboxV2 } from "./EffectOutbox.ts";
import type { EventSinkV2 } from "./EventSink.ts";
import type { CommandReceiptStoreV2 } from "./CommandReceiptStore.ts";
import {
  makeSteerDeliveryReader,
  restartSteerMembers,
} from "../jones/orchestration/SteerRecovery.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isProviderCommand } from "./runOutput.ts";
import {
  withMessageOriginNote,
  type MessageOriginReader,
} from "../jones/ingressProvenance/turnOriginNote.ts";

type PromptPart = Parameters<typeof withMessageSenderNote>[0] &
  Parameters<typeof withMessageOriginNote>[0]["message"] &
  Pick<OrchestrationV2ConversationMessage, "text" | "context" | "createdBy">;

const promptPartText = Effect.fn("ProviderTurnStartService.promptPartText")(function* (
  part: PromptPart,
  previousCreatedBy: PromptPart["createdBy"] | undefined,
  ingressProvenance?: MessageOriginReader | undefined,
) {
  const withSender = withMessageSenderNote(
    part,
    projectComposerContextForProvider({
      text: part.text,
      records: part.context?.records ?? [],
    }),
  );
  const text = yield* withMessageOriginNote({
    message: part,
    text: withSender,
    ingressProvenance,
  });
  return part.createdBy === "user" && previousCreatedBy === "agent"
    ? `User message:\n${text}`
    : text;
});

export const restartSteerPrompt = Effect.fn("ProviderTurnStartService.restartSteerPrompt")(
  function* (input: {
    readonly outbox: Pick<
      EffectOutboxV2["Service"],
      "listSteersByMessageIds" | "listSteerDiscards" | "pendingSteerRefusals"
    >;
    readonly run: OrchestrationV2Run;
    readonly eventSink: EventSinkV2["Service"];
    readonly commandReceipts: CommandReceiptStoreV2["Service"];
    readonly attempt: OrchestrationV2RunAttempt;
    readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    readonly manualResume: boolean;
    readonly session: ProviderAdapterSessionRuntime;
    readonly ingressProvenance?: MessageOriginReader | undefined;
  }) {
    const { attempt, providerMessage } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    // Read after the interrupt settles so late receipts from the previous turn are visible.
    const previous = input.attempts.find(
      (previous) =>
        previous.runId === attempt.runId &&
        previous.attemptOrdinal === attempt.attemptOrdinal - 1 &&
        previous.providerInstanceId === attempt.providerInstanceId &&
        previous.providerThreadId === attempt.providerThreadId,
    );
    const candidates =
      attempt.reason === "steering_restart" &&
      input.session.supportsRestartSteerReceipts?.() === true &&
      !input.manualResume &&
      !isSlashCommandMessage(providerMessage) &&
      !isProviderCommand(providerMessage) &&
      previous !== undefined
        ? (yield* store.getThreadRecords(providerMessage.threadId, ["turnItems"], {
            turnItemTypes: ["user_message"],
            turnItemStatuses: ["pending", "completed"],
            turnItemRunIds: [attempt.runId],
          })).turnItems
            .flatMap((item) =>
              item.type === "user_message" &&
              item.providerThreadId === attempt.providerThreadId &&
              item.messageId !== providerMessage.id &&
              !item.textOmitted &&
              !isSlashCommandMessage({ role: "user", text: item.text }) &&
              (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
                ? [item]
                : [],
            )
            .toSorted((a, b) => a.ordinal - b.ordinal)
        : [];
    const pending = new Set(
      candidates.filter((item) => item.status === "pending").map((item) => item.messageId),
    );
    let carried: typeof candidates = [];
    if (previous !== undefined && pending.size > 0) {
      const threadId = providerMessage.threadId;
      const effects = yield* input.outbox.listSteersByMessageIds(
        threadId,
        candidates.map((item) => item.messageId),
      );
      const discarded = yield* input.outbox.listSteerDiscards(threadId, pending);
      const { providerTurns } = yield* store.getThreadRecords(threadId, ["providerTurns"], {
        providerTurnAttemptIds: [previous.id],
      });
      carried = yield* restartSteerMembers({
        items: candidates,
        effects,
        previous,
        run: input.run,
        turns: providerTurns,
        offerId: (effect) =>
          discarded.get(effect.id) ?? input.outbox.pendingSteerRefusals?.get(effect),
        resolveDelivery: makeSteerDeliveryReader(input.commandReceipts, input.eventSink)
          .resolveDelivery,
      });
    }
    const carriedSteers = carried.map((item) => withMessageReferences(item, input.session, false));
    const promptMessages = [...carriedSteers, providerMessage];
    const promptParts: Array<string> = [];
    for (let index = 0; index < promptMessages.length; index += 1) {
      promptParts.push(
        yield* promptPartText(
          promptMessages[index]!,
          promptMessages[index - 1]?.createdBy,
          input.ingressProvenance,
        ),
      );
    }
    const promptText = promptParts.join("\n\n");
    const promptAttachments = promptMessages.flatMap((part) => part.attachments);
    return {
      promptText,
      promptAttachments,
      carriedSteerMessageIds: carriedSteers.map((steer) => steer.messageId),
    };
  },
);
