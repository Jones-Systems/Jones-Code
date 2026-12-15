import { MOBILE_UI_INGRESS_PROVENANCE } from "@t3tools/client-runtime/jones/message-origins";
import {
  deriveThreadTitleSeed,
  type StartThreadTurnInput,
} from "@t3tools/client-runtime/operations";

import type { PreparedTurnAttachments } from "../../lib/attachmentUpload";
import {
  serializeComposerMessageForServer,
  uploadedComposerContext,
} from "../../lib/composerContext";
import type { QueuedThreadMessage, ThreadSettingsSnapshot } from "../../state/thread-outbox-model";
import { outboxSelectionCommandFields } from "./outboxSelection";

export function buildQueuedFollowUpStartTurnInput(input: {
  readonly message: QueuedThreadMessage;
  readonly settings: ThreadSettingsSnapshot;
  readonly attachments: PreparedTurnAttachments["attachments"];
  readonly inlineMessageContext: boolean;
}): StartThreadTurnInput {
  const { message, settings } = input;
  return {
    commandId: message.commandId,
    creationSource: "mobile",
    ingressProvenance: MOBILE_UI_INGRESS_PROVENANCE,
    threadId: message.threadId,
    message: {
      messageId: message.messageId,
      role: "user",
      ...serializeComposerMessageForServer(
        message.text,
        uploadedComposerContext(message.context, message.attachments, input.attachments),
        input.inlineMessageContext,
      ),
      attachments: input.attachments,
    },
    modelSelection: settings.modelSelection,
    ...outboxSelectionCommandFields(message),
    titleSeed: deriveThreadTitleSeed({ text: message.text, attachments: message.attachments }),
    runtimeMode: settings.runtimeMode,
    interactionMode: settings.interactionMode,
    createdAt: message.createdAt,
    dispatchMode: message.dispatchMode ?? "start",
    ...(message.freshContext ? { freshContext: true } : {}),
  };
}
