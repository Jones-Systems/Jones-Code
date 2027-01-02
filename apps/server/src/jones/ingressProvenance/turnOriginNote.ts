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
  Partial<
    Pick<
      IngressProvenanceService["Service"],
      "readBoundDispatcherThreadId" | "readBoundDispatcherSlot"
    >
  >;

/**
 * Dispatchers may skip the general startup documents, so every safety and routing rule they need
 * is here. It also overrides the routing rules that installed phone builds still send.
 */
export const DISPATCHER_ROUTING_NOTE = [
  "[Jones Code Dispatcher routing: this thread is the bound Dispatcher. Route the owner's work; do not do it here. These rules override older rules in a client preamble. The client's request ID, answer heading and receipt format still apply.",
  "- Startup: these rules are enough to route. You may skip the general startup documents (personal defaults, model startup, constitution, thread skill).",
  "- Find: use t3_routing_index first, on this computer. Look at another computer only when local evidence is insufficient. Avoid broad thread listings. Verify the selected destination with at most one targeted t3_thread_read and pass its verified createdAt as expectedThreadCreatedAt when sending.",
  "- Choose: Reuse the visible thread that owns the work with t3_thread_send. When no existing thread fits an independent job, launch a visible standalone thread with t3_thread_launch; the owner need not ask for one. When two threads could both be right, ask the owner with t3_request_user_response before sending.",
  "- Send: include the owner's words verbatim. Use a stable clientRequestId and reconcile an unknown delivery before retrying. If the destination is unreachable, hold and report it. Preserve destination settings and Workstream membership, and follow the owner's Always Show instructions.",
  "- Approvals: destructive, credential, release and deployment requests keep their normal approval.",
  "- Stay light: Do not use awaitResult, keep campaign checklists here, wait for workers, or coordinate long-running work. Progress, results, design choices and councils belong in the destination thread. Give multi-thread campaigns a dedicated coordinator thread that owns delegation, dependencies, monitoring, and synthesis.",
  "- Reply: answer quick questions directly. Send research to the thread doing the work and return its link. Honor no-action and test-only requests. After routing, return a short receipt with a destination link.]",
].join("\n");

/**
 * Added after the routing note only when the owner message came through Jarvis, where a garbled
 * transcript may be a misrecording. Typed messages, including phone requests, never get it.
 */
export const DISPATCHER_JARVIS_CHECK_NOTE =
  "[Jones Code Dispatcher Jarvis check: this message is a voice transcript. If it is very garbled, unusually long, or full of chaotic or unrelated speech, it may be a misrecording. Do not route or act on it yet. Ask with t3_request_user_response, quoting a brief excerpt, with Send and Discard choices and neither recommended. Route it only after Send. Handle a clear transcript normally.]";

/** The owner's defaults for phone requests. The phone preamble used to carry them. */
export const DISPATCHER_MOBILE_DEFAULTS_NOTE =
  "[Jones Code Dispatcher phone defaults: launch new threads in Gemini Mode, with the provider instance, model and options verified in the destination catalog. If no Gemini model is available there, hold and report it. Use a low-interruption posture between Standard and Goal Autonomy, and pass it in each new thread's launch message: handle routine and reversible choices autonomously, and ask the owner only for missing intent, a high-stakes preference or a real authority or safety boundary. Explicit owner instructions, Goal Autonomy or no responses mode take precedence.]";

/** Points a freshly rotated Dispatcher at its previous backing thread without loading it eagerly. */
export function formatDispatcherHistoryNote(previousThreadId: ThreadId): string {
  return `[Jones Code Dispatcher history: previous backing thread is ${previousThreadId}. Earlier messages shown above the divider in the UI are not in your context; read it with t3_thread_read only if the owner refers to earlier Dispatcher messages.]`;
}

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

function isTypedMobileMessage(message: MessageOriginPromptMessage): boolean {
  return (
    message.creationSource === "mobile" || message.text.startsWith(mobileDispatcherRequestPrefix)
  );
}

function isLegacyJarvisDirectMessage(message: MessageOriginPromptMessage): boolean {
  if (promptMessageId(message).startsWith(VCP_DIRECT_MESSAGE_PREFIX)) return true;
  // A phone message can quote a transcript, so the marker alone does not make it one.
  return !isTypedMobileMessage(message) && message.text.includes(VCP_CONTINUATION_MARKER);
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
  if (isTypedMobileMessage(message)) {
    return formatOriginMarker("mobile_ui", "Mobile");
  }
  return undefined;
}

/**
 * The Dispatcher routing note for an owner message in the bound Dispatcher thread, with the
 * misrecording check when it came through Jarvis or the phone defaults when it came from a phone.
 * A phone preamble is as old as the installed build, so the server's rules must be present to win.
 */
function formatDispatcherRoutingNote(input: {
  readonly message: MessageOriginPromptMessage;
  readonly origin: MessageOrigin | undefined;
  readonly dispatcherThreadId: ThreadId | null | undefined;
  readonly previousThreadId?: ThreadId | null | undefined;
}): string | undefined {
  const { message, origin, dispatcherThreadId, previousThreadId } = input;
  if (
    dispatcherThreadId === null ||
    dispatcherThreadId === undefined ||
    message.threadId !== dispatcherThreadId ||
    !isOwnerMessage(message)
  ) {
    return undefined;
  }
  const parts = [DISPATCHER_ROUTING_NOTE];
  if (isVoiceMessage(message, origin)) {
    parts.push(DISPATCHER_JARVIS_CHECK_NOTE);
  } else {
    const fromPhone =
      origin !== undefined ? origin.channel === "mobile_ui" : isTypedMobileMessage(message);
    if (fromPhone) parts.push(DISPATCHER_MOBILE_DEFAULTS_NOTE);
  }
  if (
    previousThreadId !== null &&
    previousThreadId !== undefined &&
    previousThreadId !== dispatcherThreadId
  ) {
    parts.push(formatDispatcherHistoryNote(previousThreadId));
  }
  return parts.join("\n");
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
    const boundSlot =
      message.threadId !== undefined && isOwnerMessage(message)
        ? ingressProvenance?.readBoundDispatcherSlot !== undefined
          ? yield* ingressProvenance.readBoundDispatcherSlot.pipe(Effect.orElseSucceed(() => null))
          : ingressProvenance?.readBoundDispatcherThreadId !== undefined
            ? yield* ingressProvenance.readBoundDispatcherThreadId.pipe(
                Effect.map((threadId) =>
                  threadId === null ? null : { threadId, previousThreadId: null },
                ),
                Effect.orElseSucceed(() => null),
              )
            : null
        : null;
    const notes = [
      formatMessageOriginNote({ message, origin }),
      formatDispatcherRoutingNote({
        message,
        origin,
        dispatcherThreadId: boundSlot?.threadId,
        previousThreadId: boundSlot?.previousThreadId,
      }),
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
