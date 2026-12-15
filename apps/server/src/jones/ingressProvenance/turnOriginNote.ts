import {
  isVoiceIngressChannel,
  type MessageId,
  type MessageOrigin,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2LinkedSender,
  type ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { IngressProvenanceService } from "./IngressProvenanceService.ts";

const LEADING_COMMAND = /^\s*(?:\/|\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z])/u;
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const MAX_LABEL_LENGTH = 64;
const VCP_DIRECT_MESSAGE_PREFIX = "vcp-message-";
const VCP_CONTINUATION_MARKER = "\n\n[voice-control-plane continuation]\n";
const MOBILE_DISPATCHER_REQUEST_PREFIX =
  "Handle the following owner request as the Jones Code Orchestrator. \nJones mobile routing request v1: ";

export type MessageOriginReader = Pick<IngressProvenanceService["Service"], "readMessageOrigin">;

type MessageOriginPromptMessage = (
  | { readonly messageId: MessageId; readonly id?: unknown }
  | { readonly id: MessageId; readonly messageId?: undefined }
) & {
  readonly text: string;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly senderThreadId?: ThreadId | undefined;
  readonly linkedSender?: OrchestrationV2LinkedSender | undefined;
};

function promptMessageId(message: MessageOriginPromptMessage): MessageId {
  return message.messageId !== undefined ? message.messageId : message.id;
}

function sanitizeOriginLabel(label: string): string {
  const cleaned = label.replaceAll(LINE_BREAKING, " ").replaceAll(/\s+/g, " ").trim();
  if (cleaned.length === 0) return "unknown";
  return cleaned.length > MAX_LABEL_LENGTH ? `${cleaned.slice(0, MAX_LABEL_LENGTH - 1)}…` : cleaned;
}

function formatOriginMarker(channel: string, label: string): string {
  const encoded = JSON.stringify(sanitizeOriginLabel(label));
  return `[Jones Code message origin: channel=${channel}, label=${encoded}]`;
}

function isLegacyJarvisDirectMessage(message: MessageOriginPromptMessage): boolean {
  if (promptMessageId(message).startsWith(VCP_DIRECT_MESSAGE_PREFIX)) return true;
  return message.text.includes(VCP_CONTINUATION_MARKER);
}

/**
 * Formats a compact server-authored origin marker for non-desktop user messages (Jarvis/voice,
 * mobile, queue) so agents can key channel-specific behavior (such as Jarvis garbled-transcript
 * confirmation) off verified origin metadata instead of guessing from free text. Ordinary typed
 * desktop/web messages, agent messages, and scheduled prompts return `undefined`.
 */
export function formatMessageOriginNote(input: {
  readonly message: MessageOriginPromptMessage;
  readonly origin?: MessageOrigin | undefined;
}): string | undefined {
  const { message, origin } = input;
  if (
    message.createdBy !== "user" ||
    message.scheduledTaskId !== undefined ||
    message.senderThreadId !== undefined ||
    message.linkedSender !== undefined
  ) {
    return undefined;
  }

  if (origin !== undefined) {
    if (origin.channel === "interactive_ui") return undefined;
    if (isVoiceIngressChannel(origin.channel)) {
      return formatOriginMarker(origin.channel, origin.originLabel);
    }
    if (origin.channel === "mobile_ui") {
      return formatOriginMarker("mobile_ui", origin.originLabel);
    }
    if (origin.channel === "queue_cli") {
      return formatOriginMarker("queue_cli", origin.originLabel);
    }
    return undefined;
  }

  if (isLegacyJarvisDirectMessage(message)) {
    return formatOriginMarker("voice", "Jarvis");
  }
  if (
    message.creationSource === "mobile" ||
    message.text.startsWith(MOBILE_DISPATCHER_REQUEST_PREFIX)
  ) {
    return formatOriginMarker("mobile_ui", "Mobile");
  }
  return undefined;
}

export function applyMessageOriginNote(note: string | undefined, text: string): string {
  if (note === undefined || text === "" || LEADING_COMMAND.test(text)) return text;
  return `${note}\n\n${text}`;
}

export const resolveMessageOriginNote = Effect.fn("IngressProvenance.resolveMessageOriginNote")(
  function* (input: {
    readonly message: MessageOriginPromptMessage;
    readonly ingressProvenance?: MessageOriginReader | undefined;
  }) {
    const messageId = promptMessageId(input.message);
    const origin =
      input.ingressProvenance !== undefined
        ? yield* input.ingressProvenance
            .readMessageOrigin(messageId)
            .pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
    return formatMessageOriginNote({ message: input.message, origin });
  },
);

export const withMessageOriginNote = Effect.fn("IngressProvenance.withMessageOriginNote")(
  function* (input: {
    readonly message: MessageOriginPromptMessage;
    readonly text: string;
    readonly ingressProvenance?: MessageOriginReader | undefined;
  }) {
    const note = yield* resolveMessageOriginNote({
      message: input.message,
      ingressProvenance: input.ingressProvenance,
    });
    return applyMessageOriginNote(note, input.text);
  },
);
