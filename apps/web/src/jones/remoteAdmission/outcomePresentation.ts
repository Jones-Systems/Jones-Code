import {
  isLaunchResultItem,
  type Item,
} from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import type { RemoteAdmissionLaunchDiagnosis } from "@t3tools/contracts/jones/remoteAdmissionReview";
import { msg } from "gt-react";
import { type MessageResolver } from "../../i18n/messages";
import { m } from "../i18n/messages";
import { admissionStatus } from "./presentation";

function launchOutcomeLabel(item: Item) {
  const result = item.launchResult;
  const outcome = result?.outcome ?? item.outcome;
  switch (outcome) {
    case "created": {
      if (result && result.stages.creation !== "confirmed")
        return "Outcome unknown · do not resend";
      const availability = result?.stages.availability ?? item.availability;
      return availability === "available"
        ? "Created"
        : availability === "deleted"
          ? "Created then deleted"
          : "Creation confirmed · availability unknown";
    }
    case "not_created":
      return "Not created";
    case "refused":
    case "failed":
      return "Creation failed";
    case "unknown":
      return "Outcome unknown · do not resend";
    case "awaiting":
      return "Awaiting confirmation";
    default:
      return item.record.envelope.operation === "t3_thread_launch" &&
        item.record.status === "dispatched"
        ? "Dispatch recorded · creation unconfirmed"
        : admissionStatus(item.record);
  }
}

// An older receiver reports no dispatch result: a dispatched send then stays "recorded", never
// "delivered". The classified outcome, not the record status, decides what the owner reads.
function operationOutcomeLabel(item: Item, resolve: MessageResolver) {
  const send = item.record.envelope.operation === "t3_thread_send";
  const dispatched = item.dispatchResult?.outcome;
  switch (
    item.outcome ??
    (dispatched === "success" ? "succeeded" : dispatched === "failure" ? "failed" : dispatched)
  ) {
    case "succeeded":
      return send ? resolve(msg("Message delivered")) : resolve(msg("Completed"));
    case "failed":
      return send ? resolve(msg("Message not delivered")) : resolve(msg("Request failed"));
    case "unknown":
      return send
        ? resolve(msg("Delivery unknown · do not resend"))
        : resolve(msg("Outcome unknown · do not resend"));
    case "awaiting":
      return resolve(msg("Awaiting confirmation"));
    default:
      return send && item.record.status === "dispatched"
        ? resolve(msg("Dispatch recorded · delivery unconfirmed"))
        : admissionStatus(item.record);
  }
}

/**
 * The historical outcome of this exact request. A launch reports creation; any other operation
 * reports its own dispatch result. It never describes the target thread's live state.
 */
export const requestOutcomeLabel = (item: Item, resolve: MessageResolver = m) =>
  isLaunchResultItem(item) ? launchOutcomeLabel(item) : operationOutcomeLabel(item, resolve);

export const requestOutcomeReason = (item: Item) =>
  item.launchResult?.reasonCode ??
  item.dispatchResult?.message ??
  item.dispatchResult?.reasonCode ??
  item.reason ??
  item.record.reason;

/** The reason as the owner reads it: stored codes spaced out, receiver messages as written. */
export function requestOutcomeReasonText(item: Item) {
  const reason = requestOutcomeReason(item);
  if (!reason) return null;
  const isCode =
    Boolean(item.launchResult) || (Boolean(item.dispatchResult) && !item.dispatchResult?.message);
  return isCode ? reason.replaceAll("_", " ") : reason;
}

const notificationReasonLabels: Readonly<Record<string, string>> = {
  creation_rejected: msg("Creation rejected"),
  abandoned_claim_no_thread: msg("Launch ended before thread creation"),
  claim_live: msg("Launch still in progress"),
  read_deferred: msg("Could not read creation records"),
  evidence_incomplete: msg("Outcome unconfirmed · do not resend"),
  unkeyed: msg("Outcome unconfirmed · do not resend"),
  contradictory_evidence: msg("Conflicting creation records"),
  receipt_unavailable: msg("Creation receipt unavailable"),
  receipt_read_incomplete: msg("Could not finish reading creation receipt"),
  dispatch_outcome_unknown: msg("Outcome unconfirmed · do not resend"),
  interrupted: msg("Launch interrupted"),
};

function formatOutcomeReason(raw: string, resolve: MessageResolver): string {
  const mapped = Object.hasOwn(notificationReasonLabels, raw)
    ? notificationReasonLabels[raw]
    : undefined;
  if (mapped !== undefined) return resolve(mapped);
  if (!raw.includes(" ") && raw.includes("_")) {
    const spaced = raw.replaceAll("_", " ");
    return spaced.charAt(0).toUpperCase() + spaced.slice(1);
  }
  return raw;
}

// A creation receipt confirms the thread exists. It says nothing about delivery of its first message.
export function notificationResultDetail(item: Item, resolve: MessageResolver = m): string | null {
  if (item.outcome === "created") {
    if (item.availability === "available") {
      const firstMessage = item.launchResult?.stages.initialMessage;
      if (firstMessage === "refused") return resolve(msg("The first message was refused"));
      if (firstMessage === "unconfirmed")
        return resolve(msg("First message unconfirmed · do not resend"));
      return null;
    }
    if (item.availability === "deleted") return resolve(msg("Thread was deleted after creation"));
    return resolve(msg("Availability could not be confirmed"));
  }
  const raw = item.reason?.trim() || item.launchResult?.reasonCode?.trim() || null;
  if (!raw) {
    return item.outcome === "unknown" ? resolve(msg("Outcome unconfirmed · do not resend")) : null;
  }
  return formatOutcomeReason(raw, resolve);
}

/**
 * Supplementary post-decision detail for a resolved notification row. Uses only outcome evidence
 * so a prior hold reason (such as evaluator unavailability) is never mistaken for a dispatch failure.
 */
export function resolvedOutcomeDetail(item: Item, resolve: MessageResolver = m): string | null {
  if (
    item.record.status === "held" ||
    item.record.status === "denied" ||
    item.record.status === "cancelled"
  ) {
    return null;
  }
  const unconfirmedFallback = resolve(msg("Outcome unconfirmed · do not resend"));
  if (isLaunchResultItem(item)) {
    if (!item.outcome || item.outcome === "awaiting") return null;
    const detail = notificationResultDetail(item, resolve);
    if (!detail) return null;
    if (item.outcome === "unknown" && detail === unconfirmedFallback) return null;
    return detail;
  }
  if (!item.dispatchResult || item.dispatchResult.outcome === "success") return null;
  const raw = item.dispatchResult.message?.trim() || item.dispatchResult.reasonCode?.trim() || null;
  if (!raw) return null;
  const formatted = formatOutcomeReason(raw, resolve);
  if (item.dispatchResult.outcome === "unknown" && formatted === unconfirmedFallback) return null;
  return formatted;
}

const contradictionExplanations: Readonly<Record<string, string>> = {
  invalid_receipt: msg("A creation receipt for this request is malformed or does not match it"),
  both_identities: msg("Both the current and the legacy creation records exist for this request"),
  shell_without_creation: msg(
    "A thread exists for this request, but no accepted creation is recorded",
  ),
  project_mismatch: msg("The created thread belongs to a different project than the request named"),
  message_without_creation: msg(
    "An initial message was recorded, but no accepted creation is recorded",
  ),
  rejected_creation_with_effect: msg(
    "A creation was rejected, yet a thread or message was recorded",
  ),
};
/** A recovery contradiction in plain words, with its stable code kept beside it. */
export const launchContradictionText = (code: string, resolve: MessageResolver = m) =>
  `${resolve(contradictionExplanations[code] ?? msg("The receiver's evidence conflicts"))} (${code})`;

const diagnosisExplanations: Readonly<Record<string, string>> = {
  claim_live: msg("The receiver still holds a live launch claim for this request"),
  read_deferred: msg("The receiver could not finish reading its creation records"),
  evidence_incomplete: msg(
    "The receiver found no creation receipt or thread, and cannot prove none exists",
  ),
  unkeyed: msg("This request has no idempotency key, so no creation record can be matched to it"),
  contradictory_evidence: msg("The receiver's creation records contradict each other"),
  dispatch_result_unavailable: msg(
    "The receiver has no stored dispatch result to settle this from",
  ),
  receipt_unavailable: msg("The receiver could not read the message receipt"),
  receipt_mismatch: msg(
    "A receipt exists for this message but names a different thread or command",
  ),
  receipt_status_unrecognized: msg(
    "The message receipt has a status the receiver does not recognize",
  ),
  dispatch_outcome_unknown: msg("The handler failed after it may have had an effect"),
  evidence_changed: msg("Current receipts no longer agree with the outcome the receiver stored"),
};
/** Why the receiver still cannot classify this request, as a sentence plus its stable code. */
const launchDiagnosisReasonText = (code: string, resolve: MessageResolver = m) => {
  const explanation = diagnosisExplanations[code];
  return `${explanation === undefined ? code.replaceAll("_", " ") : resolve(explanation)} (${code})`;
};

/** The explanation lines for an unresolved request, or none when evidence carries no reason. */
export function unresolvedExplanation(
  diagnosis: RemoteAdmissionLaunchDiagnosis | null | undefined,
  resolve: MessageResolver = m,
) {
  if (!diagnosis) return [];
  return [
    launchDiagnosisReasonText(diagnosis.reasonCode, resolve),
    ...diagnosis.contradictions.map((code) => launchContradictionText(code, resolve)),
  ];
}

/**
 * Whether the owner can copy recovery details. A launch always can once it has evidence; any
 * other operation only when its outcome is failed, unknown or still unconfirmed, because a
 * completed message or task needs no recovery.
 */
export function hasRecoveryDetails(item: Item) {
  if (isLaunchResultItem(item))
    return Boolean(
      item.launchResult ||
      item.outcome ||
      (item.record.envelope.operation === "t3_thread_launch" &&
        item.record.status === "dispatched"),
    );
  return (
    item.outcome === "failed" ||
    item.outcome === "unknown" ||
    item.outcome === "awaiting" ||
    (item.record.status === "dispatched" && item.outcome === null)
  );
}

export function recoveryDetailsText(receiver: string, item: Item, requestUrl: string) {
  const diagnosis = item.launchDiagnosis;
  return [
    "Jones Code recovery details",
    `Receiver environment ID: ${receiver}`,
    `Admission ID: ${item.record.id}`,
    `Binding digest: ${item.record.bindingDigest}`,
    `Requests URL: ${requestUrl}`,
    `Observed outcome: ${requestOutcomeLabel(item)}`,
    `Reason: ${requestOutcomeReason(item) ?? "Not reported"}`,
    `Recorded launch result: ${JSON.stringify(item.launchResult ?? null)}`,
    `Original launch result: ${JSON.stringify(item.originalLaunchResult ?? null)}`,
    ...(item.dispatchResult ? [`Dispatch result: ${JSON.stringify(item.dispatchResult)}`] : []),
    ...(diagnosis
      ? [
          `Launch diagnosis: ${JSON.stringify(diagnosis)}`,
          `Launch contradictions: ${
            diagnosis.contradictions.length
              ? diagnosis.contradictions.map((code) => launchContradictionText(code)).join("; ")
              : "None reported"
          }`,
        ]
      : []),
    "Review this exact request in the receiving owner's Requests UI for current evidence and available owner actions.",
    "No original-request inspection locator was returned by this review API.",
    "Reading or copying these details executes nothing: it does not retry, create, adopt a thread, or grant access.",
  ].join("\n");
}
