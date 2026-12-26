import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";

import type { DispatcherRecovery } from "./dispatcherFailure";
import type { RoutingEvidence } from "./receipts";

const Dismissal = Schema.Struct({
  environmentId: Schema.NonEmptyString,
  threadId: Schema.NonEmptyString,
  requestId: Schema.NonEmptyString,
  kind: Schema.Literals(["sent", "failure", "answer"]),
  messageId: Schema.optionalKey(Schema.NonEmptyString),
  issue: Schema.optionalKey(Schema.NonEmptyString),
});

export type DispatcherNoticeDismissal = typeof Dismissal.Type;
export type DispatcherNoticeRequest = Pick<
  DispatcherNoticeDismissal,
  "environmentId" | "threadId" | "requestId"
>;

const isDismissal = Schema.is(Dismissal);

export function dispatcherNoticeKey({
  environmentId,
  threadId,
  requestId,
}: DispatcherNoticeRequest) {
  return JSON.stringify([environmentId, threadId, requestId]);
}

export function dispatcherRecoveryNoticeRequest(
  record: DispatcherRecovery,
): DispatcherNoticeRequest {
  return {
    environmentId: record.environmentId,
    threadId: record.threadId,
    requestId: record.routingRequestId,
  };
}

export function latestDispatcherRecoveries(records: readonly DispatcherRecovery[]) {
  const latest = new Map<string, DispatcherRecovery>();
  // A durable tombstone for an earlier attempt stays in storage. The retry is appended.
  for (const record of records) {
    const key = dispatcherNoticeKey(dispatcherRecoveryNoticeRequest(record));
    // A failed attempt the owner sent again keeps its own receipt.
    latest.set(record.sentAgain ? JSON.stringify([key, record.messageId]) : key, record);
  }
  return [...latest.values()];
}

export function dismissalKey(notice: DispatcherNoticeDismissal) {
  return JSON.stringify([
    notice.environmentId,
    notice.threadId,
    notice.requestId,
    notice.kind,
    notice.messageId,
    notice.issue,
  ]);
}

export function readDispatcherNoticeDismissals(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  return [
    ...new Map(value.filter(isDismissal).map((notice) => [dismissalKey(notice), notice])).values(),
  ];
}

export function isDispatcherNoticeDismissed(
  dismissals: readonly DispatcherNoticeDismissal[],
  notice: DispatcherNoticeDismissal,
) {
  // Older dismissals identify only the request. New ones leave retries and changed issues visible.
  return dismissals.some(
    (entry) =>
      entry.environmentId === notice.environmentId &&
      entry.threadId === notice.threadId &&
      entry.requestId === notice.requestId &&
      entry.kind === notice.kind &&
      (entry.messageId === undefined || entry.messageId === notice.messageId) &&
      (entry.issue === undefined || entry.issue === notice.issue),
  );
}

export function dismissDispatcherNotice(
  dismissals: readonly DispatcherNoticeDismissal[],
  notice: DispatcherNoticeDismissal,
) {
  return isDispatcherNoticeDismissed(dismissals, notice) ? dismissals : [...dismissals, notice];
}

export type DispatcherIssue = "failed" | "stopped" | NonNullable<DispatcherRecovery["attention"]>;

type DispatcherPresentation =
  | { readonly tile: "working" }
  | { readonly tile: "clear" }
  | { readonly tile: "issue"; readonly issue: DispatcherIssue };

export function dispatcherNoticePresentation(input: {
  readonly status: OrchestrationV2RunStatus | null;
  readonly failed: boolean;
  readonly needsInput: boolean;
  readonly retryUnconfirmed?: boolean;
  readonly routing: readonly (RoutingEvidence | null)[];
  readonly routingUnconfirmed?: boolean;
}): DispatcherPresentation {
  const issue = (reason: DispatcherIssue): DispatcherPresentation => ({
    tile: "issue",
    issue: reason,
  });

  if (input.failed || input.status === "failed") return issue("failed");
  if (input.needsInput) return issue("needs-input");
  if (
    input.status === "cancelled" ||
    input.status === "interrupted" ||
    input.status === "rolled_back"
  ) {
    return issue("stopped");
  }
  if (input.retryUnconfirmed) return issue("unconfirmed");
  const unresolved = input.routing.find((evidence) => evidence && evidence.kind !== "routed");
  if (unresolved && unresolved.kind !== "routed") return issue(unresolved.kind);
  if (input.status !== "completed") return { tile: "working" };
  if (input.routingUnconfirmed) return issue("unconfirmed");
  return { tile: "clear" };
}
