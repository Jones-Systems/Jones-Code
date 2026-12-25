import type { MessageId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { mobileDispatcherRequestPrefix } from "@t3tools/contracts/jones/dispatcher";
import {
  isVoiceIngressChannel,
  type MessageOrigin,
} from "@t3tools/contracts/jones/ingressProvenance";
import type {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2LinkedSender,
} from "@t3tools/contracts/orchestrationV2";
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
  "- Look up routing candidates with t3_routing_index first. Avoid broad thread listings. Verify the selected destination with at most one targeted t3_thread_read and pass its verified createdAt as expectedThreadCreatedAt when sending.",
  "- Reuse the visible thread that owns the work with t3_thread_send. Launch a visible standalone thread with t3_thread_launch when an independent job needs its own destination.",
  "- Keep this thread for routing. Do not use awaitResult, keep campaign checklists here, wait for workers, or coordinate long-running work. Progress and results belong in the destination thread.",
  "- Give multi-thread campaigns a dedicated coordinator thread that owns delegation, dependencies, monitoring, and synthesis.",
  "- Preserve destination settings and Workstream membership, and follow the owner's Always Show instructions. Return a short routing receipt with a destination link.",
  "- Answer quick informational questions directly. Honor no-action and test-only requests. Route follow-ups to the thread that owns the work.]",
].join("\n");

/**
 * Added after the routing note only when the owner message came through Jarvis, where a garbled
 * transcript may be a misrecording. The mobile routing preamble carries its own copy of this rule.
 */
export const DISPATCHER_JARVIS_CHECK_NOTE =
  "[Jones Code Dispatcher Jarvis check: this message is a voice transcript. If it is very garbled, unusually long, or full of chaotic or unrelated speech, it may be a misrecording. Do not route or act on it yet. Ask with t3_request_user_response, quoting a brief excerpt, with Send and Discard choices and neither recommended. Route it only after Send. Handle a clear transcript normally.]";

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

/** Recorded provenance decides; the legacy Jarvis forms count only when none was recorded. */
function isVoiceMessage(
  message: MessageOriginPromptMessage,
  origin: MessageOrigin | undefined,
): boolean {
  return origin !== undefined
    ? isVoiceIngressChannel(origin.channel)
    : isLegacyJarvisDirectMessage(message);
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
 * The Dispatcher routing note for an owner message in the bound Dispatcher thread, with the
 * misrecording check when it came through Jarvis. A mobile routing request carries its own
 * versioned preamble and contract, so it is left to that.
 */
function formatDispatcherRoutingNote(input: {
  readonly message: MessageOriginPromptMessage;
  readonly origin: MessageOrigin | undefined;
  readonly dispatcherThreadId: ThreadId | null | undefined;
}): string | undefined {
  const { message, origin, dispatcherThreadId } = input;
  if (
    dispatcherThreadId === null ||
    dispatcherThreadId === undefined ||
    message.threadId !== dispatcherThreadId ||
    !isOwnerMessage(message) ||
    message.text.startsWith(mobileDispatcherRequestPrefix)
  ) {
    return undefined;
  }
  return isVoiceMessage(message, origin)
    ? `${DISPATCHER_ROUTING_NOTE}\n${DISPATCHER_JARVIS_CHECK_NOTE}`
    : DISPATCHER_ROUTING_NOTE;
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
      formatDispatcherRoutingNote({ message, origin, dispatcherThreadId }),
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
