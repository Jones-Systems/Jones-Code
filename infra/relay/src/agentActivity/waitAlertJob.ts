import { stableStringify } from "@t3tools/shared/relaySigning";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";

import type { ApnsNotificationPayload } from "./apnsDeliveryJobs.ts";

/**
 * Names a wait's alert by the wait, so a device gets it once. A computer publishes its open waits
 * again after a restart, and an iPhone rings for every push it gets.
 */
export function waitAlertJob(
  target: { readonly user_id: string; readonly device_id: string },
  notification: ApnsNotificationPayload,
): { readonly jobId?: string } {
  const { environmentId, threadId, phase, updatedAt } = notification;
  if (updatedAt === undefined) return {};
  if (phase !== "waiting_for_approval" && phase !== "waiting_for_input") return {};
  const wait = ["wait", environmentId, threadId, phase, updatedAt];
  return { jobId: hashTelemetryId(stableStringify([...wait, target.user_id, target.device_id])) };
}

/** How a finished delivery attempt ended, as stored. */
export interface FinishedAttempt {
  readonly apnsStatus: number | null;
  readonly transportError: string | null;
}

/**
 * Whether a push provably rang nowhere: skipped before sending, as for a replaced device token, or
 * refused by Apple. A broken connection does not say whether the push arrived.
 */
export function pushRangNowhere(kind: string, attempt: FinishedAttempt): boolean {
  return (
    kind === "push_notification" && attempt.transportError === null && attempt.apnsStatus !== 200
  );
}
