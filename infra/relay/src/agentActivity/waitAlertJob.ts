import { stableStringify } from "@t3tools/shared/relaySigning";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";

import type { ApnsNotificationPayload } from "./apnsDeliveryJobs.ts";

/**
 * Names a wait's alert by the wait, so the queue sends it to a device once. An environment
 * publishes its open waits again after a restart, and an iPhone rings for every alert it gets.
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
