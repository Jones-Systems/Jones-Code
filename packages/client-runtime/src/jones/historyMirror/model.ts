import {
  THREAD_HISTORY_MIRROR_VERSION,
  type HistoryMirrorSubscription,
} from "@t3tools/contracts/jones/historyMirror";

/**
 * What a mirror subscription looks like to its owner. The first four match the sync states a
 * mirror read reports (`fresh`, `stale`, `offline_source`, `partial`); the rest are the
 * subscription's own states, which a read never reports.
 */
export type HistoryMirrorDisplayState =
  | "idle"
  | "syncing"
  | "fresh"
  | "stale"
  | "offline_source"
  | "partial"
  | "revoked"
  | "unsupported"
  | "error";

/** A server that does not advertise this version has no mirror RPCs to call. */
export function supportsHistoryMirror(
  capabilities: { readonly threadHistoryMirrorVersion?: string | undefined } | undefined,
): boolean {
  return capabilities?.threadHistoryMirrorVersion === THREAD_HISTORY_MIRROR_VERSION;
}

/**
 * Seconds since the mirror last finished a sync, or null before its first. Clock skew never
 * reads as negative staleness.
 */
export function historyMirrorStalenessSeconds(
  subscription: Pick<HistoryMirrorSubscription, "lastSyncedAt">,
  nowMs: number,
): number | null {
  if (subscription.lastSyncedAt === null) return null;
  const syncedMs = Date.parse(subscription.lastSyncedAt);
  return Number.isNaN(syncedMs) ? null : Math.max(0, Math.floor((nowMs - syncedMs) / 1000));
}

/**
 * Follows the server's own reading of a mirror (`provenance` in the server's `reads.ts`): a
 * failed sync after a good one is `partial`, a source that cannot be reached is `offline_source`,
 * and a mirror not refreshed within two poll intervals is `stale` however its last sync ended.
 * A disabled subscription holds no replica, so it is `idle`.
 */
export function historyMirrorDisplayState(
  subscription: HistoryMirrorSubscription,
  nowMs: number,
): HistoryMirrorDisplayState {
  if (!subscription.enabled) return "idle";
  switch (subscription.syncState) {
    case "idle":
    case "syncing":
    case "revoked":
    case "unsupported":
    case "offline_source":
      return subscription.syncState;
    case "error":
      return subscription.lastSyncedAt === null ? "error" : "partial";
    case "fresh": {
      const staleness = historyMirrorStalenessSeconds(subscription, nowMs);
      return staleness !== null && staleness > subscription.pollIntervalSeconds * 2
        ? "stale"
        : "fresh";
    }
  }
}

export type HistoryMirrorLease =
  | { readonly kind: "none" }
  | { readonly kind: "active"; readonly expiresAt: string }
  | { readonly kind: "expired"; readonly expiresAt: string };

/**
 * Whether the source still lets this mirror answer offline reads. The lease renews on every
 * good sync, so it only lapses while the source stays unreachable.
 */
export function historyMirrorLease(
  subscription: Pick<HistoryMirrorSubscription, "leaseExpiresAt">,
  nowMs: number,
): HistoryMirrorLease {
  const expiresAt = subscription.leaseExpiresAt;
  if (expiresAt === null) return { kind: "none" };
  const expiresMs = Date.parse(expiresAt);
  if (Number.isNaN(expiresMs)) return { kind: "none" };
  return expiresMs > nowMs ? { kind: "active", expiresAt } : { kind: "expired", expiresAt };
}

/** The offline retention an owner may choose in Settings; a grant may carry more from elsewhere. */
export const HISTORY_MIRROR_RETENTION_DAYS_RANGE = { min: 1, max: 30 } as const;

/** The whole number of days typed, or null when it is empty, fractional or out of range. */
export function parseHistoryMirrorRetentionDays(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const days = Number(trimmed);
  return days >= HISTORY_MIRROR_RETENTION_DAYS_RANGE.min &&
    days <= HISTORY_MIRROR_RETENTION_DAYS_RANGE.max
    ? days
    : null;
}
