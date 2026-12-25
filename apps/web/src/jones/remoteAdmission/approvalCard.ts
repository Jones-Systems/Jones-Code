import {
  isLaunchResultItem,
  type Item,
} from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import {
  threadFollowsConnection,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { msg } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";
import { requestOutcomeLabel } from "./outcomePresentation";
import { requestDisplayText } from "./presentation";
import { requestTone, type RequestTone } from "./requestTone";

const isLaunch = (item: Item) => item.record.envelope.operation === "t3_thread_launch";
const isSend = (item: Item) => item.record.envelope.operation === "t3_thread_send";

/** What the owner is asked for. "Paused" is only said of a thread known to have no work running. */
export function approvalHeading(
  item: Item,
  thread: EnvironmentThreadShell | null,
  resolve: MessageResolver,
) {
  if (isLaunch(item)) return resolve(msg("Needs your approval to start"));
  const paused =
    isSend(item) &&
    thread !== null &&
    !threadFollowsConnection(thread) &&
    !thread.remoteWorking &&
    !thread.blockedOnThreadWait;
  return paused
    ? resolve(msg("Paused: needs your approval to continue"))
    : resolve(msg("Needs your approval"));
}

/** What screening found, as plain text. Null when it passed the request or gave no verdict. */
export const screeningFinding = (item: Item) =>
  item.evaluator?.verdict === "hold" ? requestDisplayText(item.evaluator.reason) || null : null;

/**
 * Why this request is held, as plain text. A screening finding comes first, because access rules
 * can replace the record's own reason. When a timed approval could have covered the request, the
 * receiver's reason for asking anyway leads. Screening that gave no verdict never reads as a finding.
 */
export function approvalReason(item: Item, resolve: MessageResolver) {
  const { category } = item.record;
  const recorded = requestDisplayText(item.record.reason ?? "");
  const finding = screeningFinding(item);
  if (finding) {
    const ownerOnly =
      item.evaluator?.category === "risky" || item.evaluator?.category === "malicious";
    const asksAnyway = category === "out_of_scope" && recorded !== "" && recorded !== finding;
    return asksAnyway && !item.blocked && !ownerOnly ? `${recorded} ${finding}` : finding;
  }
  if (category === "evaluation_unavailable" || category === "evaluation_interrupted") {
    const notice = resolve(
      msg("Screening did not finish, so this is not a finding about the request."),
    );
    return recorded ? `${notice} ${recorded}` : notice;
  }
  return recorded || resolve(msg("This computer asks you before running this request."));
}

const approvedAndUnconfirmed = (item: Item) =>
  ["approved", "passed", "dispatching"].includes(item.record.status) &&
  (item.outcome === null || item.outcome === "awaiting");

/** The outcome of a decided request. An approval is not reported as delivery until it is confirmed. */
export function decidedLabel(item: Item, resolve: MessageResolver) {
  if (!approvedAndUnconfirmed(item)) return requestOutcomeLabel(item, resolve);
  if (isLaunch(item)) return resolve(msg("Approved: starting"));
  if (isSend(item)) return resolve(msg("Approved: continuing"));
  return resolve(msg("Approved"));
}

export const decidedTone = (item: Item): RequestTone =>
  approvedAndUnconfirmed(item) ? "neutral" : requestTone(item);

/**
 * Whether a decided request must stay on screen until dismissed. A launch's own result notice
 * reports its failure, so only a decision whose reply was lost keeps a launch here.
 */
export const decisionNeedsOwner = (resolved: Item | null, uncertain: boolean) =>
  resolved === null
    ? uncertain
    : !isLaunchResultItem(resolved) &&
      (resolved.outcome === "failed" || resolved.outcome === "unknown");

/** Whether nothing more can be learned about a decided request that this card should report. */
export const decisionIsFinal = (resolved: Item | null) =>
  resolved !== null &&
  (isLaunchResultItem(resolved) ||
    resolved.outcome === "succeeded" ||
    resolved.record.status === "denied" ||
    resolved.record.status === "cancelled");
