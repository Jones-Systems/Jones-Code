import { mobileDispatcherRequestPrefix } from "@t3tools/client-runtime/jones/dispatcher";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { mSource, msg, type M } from "gt-react-native";

import type { DispatcherRecovery } from "./dispatcherFailure";
import { readOrchestratorRequest } from "./draft";

type RequestScope = {
  readonly environmentId: string;
  readonly threadId: string;
  readonly requestId: string;
};

export function requestIdentityKey(scope: RequestScope): string {
  return JSON.stringify([scope.environmentId, scope.threadId, scope.requestId]);
}

type AttachmentMetadata = Pick<ChatAttachment, "name"> &
  Partial<Pick<ChatAttachment, "id" | "type" | "mimeType" | "sizeBytes">>;
type RequestBody = { readonly text: string; readonly attachments: readonly AttachmentMetadata[] };
type RequestCandidate = RequestBody & { readonly messageId: string };

type OriginalRequest =
  | ({ readonly availability: "resolved" | "attachments_only" } & RequestBody)
  | { readonly availability: "unavailable" };

export type RequestIdentity = OriginalRequest & {
  readonly key: string;
  readonly shortTitle: string;
  readonly token: string;
  readonly accent: string;
};

type Message = Pick<
  OrchestrationV2ThreadProjection["messages"][number],
  "id" | "threadId" | "role" | "createdBy" | "creationSource" | "text" | "attachments"
>;

type RequestEvidence = {
  readonly environmentId: string;
  readonly threadId: string;
  readonly messages?: readonly Message[] | undefined;
  readonly recoveries?: readonly DispatcherRecovery[] | undefined;
};

// The same palette works against light and dark grouped card backgrounds.
const accents = ["#5985C8", "#258D78", "#AD6E42", "#9A70BA", "#B36082", "#67853C"] as const;

function hash(value: string): number {
  let result = 2166136261;
  for (let index = 0; index < value.length; index++) {
    result = Math.imul(result ^ value.charCodeAt(index), 16777619);
  }
  return result >>> 0;
}

const unavailable = { availability: "unavailable" } as const;

function resolveOriginal(
  scope: RequestScope & { readonly sourceMessageId?: string | undefined },
  evidence: RequestEvidence | undefined,
): OriginalRequest {
  if (evidence?.environmentId !== scope.environmentId || evidence.threadId !== scope.threadId) {
    return unavailable;
  }

  const { sourceMessageId } = scope;
  const projected: RequestCandidate[] = [];
  for (const message of evidence.messages ?? []) {
    const ownerRequest =
      message.threadId === scope.threadId &&
      message.role === "user" &&
      message.createdBy === "user" &&
      message.creationSource === "mobile"
        ? readOrchestratorRequest(message.text)
        : null;
    if (ownerRequest?.id !== scope.requestId) {
      if (message.id === sourceMessageId) return unavailable;
      continue;
    }
    projected.push({
      messageId: message.id,
      text: ownerRequest.text,
      attachments: message.attachments,
    });
  }

  const retained: RequestCandidate[] = [];
  const relatedIds = new Set<string>();
  for (const row of evidence.recoveries ?? []) {
    if (
      row.dismissed ||
      row.environmentId !== scope.environmentId ||
      row.threadId !== scope.threadId ||
      row.routingRequestId !== scope.requestId
    ) {
      continue;
    }
    const retry = row.retry;
    if (
      retry &&
      retry.environmentId === scope.environmentId &&
      retry.threadId === scope.threadId &&
      retry.routingRequestId === scope.requestId
    ) {
      if (row.messageId === sourceMessageId) relatedIds.add(retry.messageId);
      if (retry.messageId === sourceMessageId) relatedIds.add(row.messageId);
    }
    retained.push({
      messageId: row.messageId,
      text: row.text,
      attachments:
        row.attachments ??
        row.attachmentNames.map((name, index) => {
          const id = row.attachmentIds?.[index];
          return id ? { name, id } : { name };
        }),
    });
  }

  const candidates = [...projected, ...retained];
  // Without the persisted message in the window, require its exact retained record or retry lineage.
  const source = sourceMessageId
    ? (candidates.find((candidate) => candidate.messageId === sourceMessageId) ??
      candidates.find((candidate) => relatedIds.has(candidate.messageId)))
    : representative(projected.length > 0 ? projected : retained);
  if (!source || (!source.text && source.attachments.length === 0)) return unavailable;
  const lead = source.text.trimStart();
  if (
    lead.startsWith(mobileDispatcherRequestPrefix) ||
    lead.startsWith("Jones mobile routing request v1:")
  ) {
    return unavailable;
  }
  for (const candidate of candidates) {
    if (
      candidate.text !== source.text ||
      candidate.attachments.length !== source.attachments.length ||
      candidate.attachments.some(({ name }, index) => name !== source.attachments[index]?.name)
    ) {
      return unavailable;
    }
  }
  const { text, attachments } = source;
  return { text, attachments, availability: text ? "resolved" : "attachments_only" };
}

// Legacy notices have no message ID. Pick a stable metadata source after scoping, with
// equivalence of every candidate still required by the caller before exposing its body.
function representative(candidates: readonly RequestCandidate[]) {
  let source: RequestCandidate | undefined;
  for (const candidate of candidates) {
    if (!source || candidate.messageId < source.messageId) source = candidate;
  }
  return source;
}

export function resolveRequestIdentity(
  scope: RequestScope & { readonly sourceMessageId?: string | undefined },
  evidence?: RequestEvidence,
  resolve: M = mSource,
): RequestIdentity {
  return requestCardIdentity(scope, resolveOriginal(scope, evidence), resolve);
}

export function requestCardIdentity(
  scope: RequestScope,
  original: OriginalRequest,
  resolve: M,
): RequestIdentity {
  const key = requestIdentityKey(scope);
  const firstLine =
    original.availability === "resolved"
      ? original.text
          .split(/\r?\n/)
          .map((line) => line.trim().replace(/^(?:#{1,6}|>|[-+*]|\d+[.)])\s+/, ""))
          .find((line) => line && !/^[-=_#*~`]+$/.test(line))
      : undefined;
  const title = firstLine?.replace(/\s+/g, " ");
  const titleCharacters = [...(title ?? "")];
  const shortTitle =
    titleCharacters.length > 58 ? `${titleCharacters.slice(0, 57).join("").trimEnd()}…` : title;
  return {
    ...original,
    key,
    shortTitle:
      shortTitle ??
      (original.availability === "attachments_only"
        ? resolve(msg("Attachments"))
        : resolve(msg("Original request"))),
    token: `#${hash(scope.requestId).toString(16).padStart(8, "0").slice(0, 4).toUpperCase()}`,
    accent: accents[hash(key) % accents.length]!,
  };
}

export function originalRequestText(original: RequestIdentity, resolve: M = mSource): string {
  switch (original.availability) {
    case "resolved":
      return original.text;
    case "attachments_only":
      return resolve(msg("Attachments without a message."));
    case "unavailable":
      return resolve(msg("Original request unavailable."));
  }
}
