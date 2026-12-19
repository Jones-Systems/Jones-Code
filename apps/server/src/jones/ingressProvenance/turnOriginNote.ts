import {
  isVoiceIngressChannel,
  mobileDispatcherRequestPrefix,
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

export type MessageOriginReader = Pick<IngressProvenanceService["Service"], "readMessageOrigin"> &
  Partial<Pick<IngressProvenanceService["Service"], "readBoundDispatcherThreadId">>;

/**
 * Server-authored routing contract for owner turns in the bound Dispatcher thread. Desktop and
 * voice ingress carry no client preamble, and the general orchestration instructions prefer
 * delegated children, so without this note a Dispatcher runs independent jobs itself or as
 * hidden children instead of routing them to visible threads.
 */
export const DISPATCHER_ROUTING_NOTE = [
  "[Jones Code Dispatcher routing: this thread is the bound Dispatcher. Route the owner's work; do not do it here.",
  "- Give each independent job its own visible standalone thread: send it with t3_thread_send to a suitable existing thread that already owns that work, or start one with t3_thread_launch. For routing, this replaces the general preference for delegate_task; use a delegated child only for a brief read-only check the routing decision needs, or when the owner asks for a subagent.",
  "- Look up routing candidates with t3_routing_index first. Avoid broad thread listings. Verify the selected destination with at most one targeted t3_thread_read and pass its verified createdAt as expectedThreadCreatedAt when sending.",
  "- Put each new or reused thread in its matching Workstream, and apply Always Show when the owner's standing instructions ask for it. Post status and results where those instructions direct; keep replies here to routing receipts and brief answers.",
  "- Answer a quick information question directly. Take no action when the owner says not to, run only tests when only tests are asked for, and send a follow-up about routed work to the thread that owns it.]",
].join("\n");

type MessageOriginPromptMessage = (
  | { readonly messageId: MessageId; readonly id?: unknown }
  | { readonly id: MessageId; readonly messageId?: undefined }
) & {
  readonly text: string;
  readonly threadId?: ThreadId | undefined;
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

/** A message the owner wrote, not one relayed from an agent, another thread or a schedule. */
function isOwnerMessage(message: MessageOriginPromptMessage): boolean {
  return (
    message.createdBy === "user" &&
    message.scheduledTaskId === undefined &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined
  );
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
  if (!isOwnerMessage(message)) return undefined;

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
    message.text.startsWith(mobileDispatcherRequestPrefix)
  ) {
    return formatOriginMarker("mobile_ui", "Mobile");
  }
  return undefined;
}

/**
 * The Dispatcher routing note for an owner message in the bound Dispatcher thread. A mobile
 * routing request carries its own versioned preamble and contract, so it is left to that.
 */
function formatDispatcherRoutingNote(input: {
  readonly message: MessageOriginPromptMessage;
  readonly dispatcherThreadId: ThreadId | null | undefined;
}): string | undefined {
  const { message, dispatcherThreadId } = input;
  if (
    dispatcherThreadId === null ||
    dispatcherThreadId === undefined ||
    message.threadId !== dispatcherThreadId ||
    !isOwnerMessage(message) ||
    message.text.startsWith(mobileDispatcherRequestPrefix)
  ) {
    return undefined;
  }
  return DISPATCHER_ROUTING_NOTE;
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
    const { message, ingressProvenance } = input;
    const messageId = promptMessageId(message);
    const origin =
      ingressProvenance !== undefined
        ? yield* ingressProvenance
            .readMessageOrigin(messageId)
            .pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
    const dispatcherThreadId =
      message.threadId !== undefined &&
      isOwnerMessage(message) &&
      ingressProvenance?.readBoundDispatcherThreadId !== undefined
        ? yield* ingressProvenance.readBoundDispatcherThreadId.pipe(
            Effect.orElseSucceed(() => null),
          )
        : null;
    const notes = [
      formatMessageOriginNote({ message, origin }),
      formatDispatcherRoutingNote({ message, dispatcherThreadId }),
    ].filter((note): note is string => note !== undefined);
    return notes.length === 0 ? undefined : notes.join("\n");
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
