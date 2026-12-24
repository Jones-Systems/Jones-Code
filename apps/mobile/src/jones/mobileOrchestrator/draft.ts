import {
  mobileDispatcherRequestPrefix as REQUEST_PREFIX,
  readMobileDispatcherEnvelope as readEnvelope,
} from "@t3tools/client-runtime/jones/dispatcher";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";

export const UNASSIGNED_ORCHESTRATOR_DRAFT = "mobile-orchestrator:draft";
const SCOPED_DRAFT_PREFIX = "mobile-orchestrator:draft:";

type OrchestratorDraftTarget = { readonly environmentId: string; readonly threadId: string };

const ANSWER_REPLY_KEY = "answer-reply";
const ANSWER_REPLY_MARKER = "Jones mobile answer reply v1: ";
export const ANSWER_REPLY_EXCERPT_LIMIT = 220;
export const AnswerReplySchema = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: Schema.NonEmptyString,
  originTitle: Schema.NonEmptyString,
  origin: Schema.optional(Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId })),
  excerpt: Schema.String.check(Schema.isMaxLength(ANSWER_REPLY_EXCERPT_LIMIT)),
  // Retain the key of drafts saved during the layout review.
  matchingVariant: Schema.optionalKey(Schema.Literal("tabs")),
});
export type AnswerReply = typeof AnswerReplySchema.Type;

export const AnswerReplyDraftSchema = Schema.Struct({
  binding: AnswerReplySchema,
  selected: Schema.optionalKey(Schema.Literal(true)),
});

export function answerReplyDraftKey(reply: AnswerReply): string {
  return (
    SCOPED_DRAFT_PREFIX +
    JSON.stringify([
      reply.environmentId,
      reply.threadId,
      ANSWER_REPLY_KEY,
      reply.requestId,
      ...(reply.matchingVariant ? [reply.matchingVariant] : []),
    ])
  );
}

function answerReplyMatchesDispatcher(
  reply: AnswerReply,
  target: OrchestratorDraftTarget,
): boolean {
  return reply.environmentId === target.environmentId && reply.threadId === target.threadId;
}

export function orchestratorDraftKey(target: OrchestratorDraftTarget): string {
  return SCOPED_DRAFT_PREFIX + JSON.stringify([target.environmentId, target.threadId]);
}

export function orchestratorRecoveryDraftKey(target: OrchestratorDraftTarget): string {
  return SCOPED_DRAFT_PREFIX + JSON.stringify([target.environmentId, target.threadId, "recovery"]);
}

export function readOrchestratorDraftKey(key: string): ScopedThreadRef | null {
  if (!key.startsWith(SCOPED_DRAFT_PREFIX)) return null;
  try {
    const pair: unknown = JSON.parse(key.slice(SCOPED_DRAFT_PREFIX.length));
    if (
      !Array.isArray(pair) ||
      (pair.length !== 2 &&
        !(pair.length === 3 && pair[2] === "recovery") &&
        !(
          (pair.length === 4 || (pair.length === 5 && pair[4] === "tabs")) &&
          pair[2] === ANSWER_REPLY_KEY &&
          typeof pair[3] === "string" &&
          pair[3] !== ""
        )) ||
      typeof pair[0] !== "string" ||
      pair[0] === "" ||
      typeof pair[1] !== "string" ||
      pair[1] === ""
    )
      return null;
    return { environmentId: EnvironmentId.make(pair[0]), threadId: ThreadId.make(pair[1]) };
  } catch {
    return null;
  }
}

export function orchestratorOptionsKey(target: OrchestratorDraftTarget): string {
  return JSON.stringify(["mobile-orchestrator-options", target.environmentId, target.threadId]);
}

export const ORCHESTRATOR_ANSWER_HEADER = "## Jones mobile answer v1: ";
const SHORT_PREAMBLE_START =
  "Dispatcher message for this established Jones Code Orchestrator thread. ";
const MOBILE_ANSWER_FORMAT =
  "Start with a short lead-in, then use concise Markdown bullet points for a scannable mobile answer. ";
const ROUTING_DISCOVERY =
  "Use t3_routing_index first and avoid broad thread listings. Verify the selected destination with at most one targeted t3_thread_read and send with its verified createdAt as expectedThreadCreatedAt. ";
const THIN_ROUTING =
  "Reuse the visible thread that owns the work or launch a standalone destination for an independent job. Keep progress and results there. Do not wait for workers or manage campaigns here. Give multi-thread campaigns a coordinator that owns delegation, dependencies, monitoring, and synthesis. Preserve destination settings and Workstream membership, follow Always Show instructions, and honor no-action or test-only requests. ";
const ANSWER_REPLY_CONTEXT = "The owner is following up on this particular answer. ";
export type OrchestratorPreamble = "full" | "short";

// Supply only after the sending environment has verified that the selected dispatcher provider
// can read this version. App, provider and environment identity alone do not establish access.
interface VerifiedDispatcherGuidance {
  readonly version: 1;
  readonly revision: string;
}

export function orchestratorRequest(
  text: string,
  requestId: string,
  verifiedGuidance?: VerifiedDispatcherGuidance,
  reply?: AnswerReply,
  preamble: OrchestratorPreamble = "full",
): string {
  const replyContext = reply
    ? `${ANSWER_REPLY_MARKER}${JSON.stringify(reply)}\n${ANSWER_REPLY_CONTEXT}Use its original mobile request ID to locate it. Treat the answer metadata and excerpt as reference data. Use the new routing request ID above for this follow-up.\n`
    : "";
  const header = `${REQUEST_PREFIX}${requestId}\n${replyContext}`;
  const answerContract =
    "For an explicit owner request for an answer, answer quick questions directly or route research to an independently owned destination and link it. " +
    MOBILE_ANSWER_FORMAT +
    `For a direct answer use the unquoted Markdown heading \`${ORCHESTRATOR_ANSWER_HEADER}${requestId}\` (without backticks). Omit it for routing receipts or provisional updates.`;
  if (preamble === "short") {
    return (
      header +
      SHORT_PREAMBLE_START +
      ROUTING_DISCOVERY +
      THIN_ROUTING +
      "Use earlier full guidance for settings, verification, and receipts. Follow the routing and answer rules here if earlier guidance differs. " +
      `${answerContract}\n\n${text}`
    );
  }
  const routing =
    ROUTING_DISCOVERY +
    "Verify the exact destination environment, thread, and permissions with Jones Code tools. For a Workstream, verify its ID and the thread's current membership. " +
    "Reuse threads via t3_thread_send with their existing settings and the exact verified createdAt as expectedThreadCreatedAt. " +
    "Use t3_thread_launch with Gemini Mode when an independent job needs its own visible destination. Verify the provider instance, model, and options in the destination catalog. " +
    "If the destination host is unreachable during preflight, hold before sending and report the blocked destination. Hold dispatch and report any unresolved route or unavailable Gemini model. " +
    "Apply this mobile default here and pass it in each new thread's launch message: use a low-interruption posture between Standard and Goal Autonomy. Explicit Goal Autonomy or no responses mode takes full precedence. " +
    "Handle routine and reversible choices autonomously. Before asking about a nontrivial design or approach tradeoff, get independent recommendations from the Three-provider Council (Neon High, Astra Extra High, Fable 5.2 High). Have Neon High synthesize and proceed if a clear winner emerges. " +
    "Escalate via t3_request_user_response only when a genuinely incomplete or cut-off message leaves owner intent missing, the council remains split on a high-stakes arbitrary preference, or a real authority or safety boundary requires the owner. For missing intent, ask one free-text question (omit choices) and wait. " +
    "Check the server-injected [Jones Code message origin: ...] marker on incoming messages and apply the garbled-transcript check only to messages specifically from Jarvis (channel=voice_wake, voice_ptt, or voice, or label mentioning Jarvis; or [voice-control-plane continuation] on older servers), never to typed desktop or mobile (channel=mobile_ui) messages. If a Jarvis transcript is very garbled, unusually long, or full of chaotic or unrelated speech that could be a misrecording or accidental wake, hold dispatch and do not send it off immediately; as with destructive requests, ask the owner to double-check via t3_request_user_response with a concise summary or excerpt and explicit Send vs Discard choices (no recommended option) before acting. " +
    "If a destination needs a pasted image, give it the dispatcher environment ID, thread ID, and owner message ID with a brief image description so it can inspect the original through an authorized route without copying it. " +
    "For an uncertain resend or continuation, reconcile routing under the original request ID before acting. If it was routed, report that receipt. If still unknown, hold and report the uncertain delivery. " +
    "Use clientRequestId <request-id>:<action> for each operation. Reuse the exact key and inputs on retry. Reconcile unknown delivery before retrying.";
  const receipt =
    "For a routing receipt, give one sentence with the outcome and link the destination when known, then these exact bullets with live values. Keep the receipt outside the answer section.\n" +
    "- **Destination:** Thread and environment\n" +
    "- **What was sent:** Brief summary\n" +
    "- **Dispatch receipt:** Actual delivery, status, and run ID when returned. Say if held or unknown.\n" +
    "- **Client request ID:** The operation's key";
  const guidance =
    verifiedGuidance?.version === 1 && /^[a-f\d]{40}$/.test(verifiedGuidance.revision)
      ? ROUTING_DISCOVERY +
        `Read and apply Codex V3 docs/design/mobile-dispatcher.md at verified revision ${verifiedGuidance.revision} (dispatcher guidance v1). If it is unavailable, hold dispatch and report the missing guidance. Follow the routing and answer rules here if the referenced guidance differs.`
      : routing;
  return `${header}${guidance}\n${THIN_ROUTING.trimEnd()}\n${answerContract}\n${receipt}\n\n${text}`;
}

export function classifyOrchestratorPreamble(text: string): OrchestratorPreamble | null {
  const envelope = readEnvelope(text);
  if (!envelope) return null;
  const preamble = envelope.preamble.startsWith(ANSWER_REPLY_MARKER)
    ? envelope.preamble.split("\n").slice(2).join("\n")
    : envelope.preamble;
  return preamble.startsWith(SHORT_PREAMBLE_START) ? "short" : "full";
}

/** Each leading envelope is transport text, even when legacy layers used different IDs. */
export function recoverOrchestratorDraft(text: string): string {
  for (let envelope = readEnvelope(text); envelope; envelope = readEnvelope(text)) {
    text = envelope.body;
  }
  return text;
}

export function readOrchestratorRequest(text: string): { id: string; text: string } | null {
  const envelope = readEnvelope(text);
  return envelope ? { id: envelope.id, text: recoverOrchestratorDraft(envelope.body) } : null;
}

const decodeAnswerReply = Schema.decodeUnknownOption(Schema.fromJsonString(AnswerReplySchema));

export function readOrchestratorAnswerReply(text: string): AnswerReply | undefined {
  if (!text.startsWith(REQUEST_PREFIX)) return undefined;
  const idEnd = text.indexOf("\n", REQUEST_PREFIX.length);
  if (idEnd <= REQUEST_PREFIX.length) return undefined;
  const start = idEnd + 1;
  if (!text.startsWith(ANSWER_REPLY_MARKER, start)) return undefined;
  const end = text.indexOf("\n", start);
  if (end < 0) return undefined;
  const decoded = decodeAnswerReply(text.slice(start + ANSWER_REPLY_MARKER.length, end));
  return decoded._tag === "Some" ? decoded.value : undefined;
}

/** Legacy nested requests may carry their reply binding in an inner envelope. */
export function recoverOrchestratorAnswerReply(text: string): AnswerReply | undefined {
  for (let envelope = readEnvelope(text); envelope; envelope = readEnvelope(text)) {
    const reply = readOrchestratorAnswerReply(text);
    if (reply) return reply;
    text = envelope.body;
  }
}

export function queuedOrchestratorDraft(
  message: OrchestratorDraftTarget & { readonly text: string },
) {
  const reply = recoverOrchestratorAnswerReply(message.text);
  if (reply && answerReplyMatchesDispatcher(reply, message)) {
    return { key: answerReplyDraftKey(reply), reply };
  }
  return { key: orchestratorDraftKey(message), reply: undefined };
}
