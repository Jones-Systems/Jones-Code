import type { DispatcherFailoverOrder, DispatcherSlotState } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/**
 * Missing peers never invalidate the local cache. Choose a stable winner among concurrent
 * edits at the same revision so callers see the same order regardless of response order.
 */
export function mergeDispatcherFailoverOrder(
  cached: DispatcherFailoverOrder | null | undefined,
  reachable: Iterable<DispatcherFailoverOrder | null | undefined>,
): DispatcherFailoverOrder | null {
  let latest = cached ?? null;
  for (const order of reachable) {
    if (!order) continue;
    const time = Date.parse(order.updatedAt);
    const latestTime = latest ? Date.parse(latest.updatedAt) : 0;
    if (
      latest === null ||
      order.revision > latest.revision ||
      (order.revision === latest.revision &&
        (time > latestTime ||
          (time === latestTime &&
            JSON.stringify(order.environmentIds) > JSON.stringify(latest.environmentIds))))
    ) {
      latest = order;
    }
  }
  return latest;
}

const LEGACY_ORDER_TIME = "1970-01-01T00:00:00.000Z";

export function migrateDispatcherFailoverOrder(ids: readonly unknown[]): DispatcherFailoverOrder {
  return {
    environmentIds: [
      ...new Set(
        ids.filter(
          (id): id is string =>
            typeof id === "string" && id.length > 0 && id.length <= 256 && id.trim() === id,
        ),
      ),
    ].slice(0, 256),
    revision: 1,
    updatedAt: LEGACY_ORDER_TIME,
  };
}

export function editDispatcherFailoverOrder(
  current: DispatcherFailoverOrder | null | undefined,
  ids: readonly string[],
): DispatcherFailoverOrder {
  const environmentIds = migrateDispatcherFailoverOrder(ids).environmentIds;
  if (
    current &&
    (sameEnvironmentIds(current.environmentIds, environmentIds) ||
      current.revision === Number.MAX_SAFE_INTEGER)
  ) {
    return current;
  }
  return {
    environmentIds,
    revision: (current?.revision ?? 0) + 1,
    updatedAt: DateTime.formatIso(DateTime.nowUnsafe()),
  };
}

function sameEnvironmentIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

export function sameDispatcherFailoverOrder(
  left: DispatcherFailoverOrder | null,
  right: DispatcherFailoverOrder | null,
): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.revision === right.revision &&
      Date.parse(left.updatedAt) === Date.parse(right.updatedAt) &&
      sameEnvironmentIds(left.environmentIds, right.environmentIds))
  );
}

export interface DispatcherFailoverPeer {
  /** Undefined means the read failed. Null is an observed empty host. */
  readonly read: () => Promise<DispatcherFailoverOrder | null | undefined>;
  readonly write?: (order: DispatcherFailoverOrder) => Promise<DispatcherFailoverOrder | undefined>;
}

type UpdateCache = (
  update: (current: DispatcherFailoverOrder | null) => DispatcherFailoverOrder | null,
) => Promise<DispatcherFailoverOrder | null | undefined>;

/** Read hosts concurrently. UpdateCache must merge against the current durable value. */
export async function syncDispatcherFailoverOrder(
  peers: readonly DispatcherFailoverPeer[],
  updateCache: UpdateCache,
  signal: AbortSignal,
): Promise<void> {
  const observations = await Promise.all(
    peers.map(async (peer) => ({
      peer,
      order: await peer.read().catch(() => undefined),
    })),
  );
  if (signal.aborted || observations.every(({ order }) => order === undefined)) return;

  const mergeObserved = (
    current: DispatcherFailoverOrder | null,
    observations: readonly {
      readonly peer: DispatcherFailoverPeer;
      readonly order: DispatcherFailoverOrder | null | undefined;
    }[],
  ) => {
    if (signal.aborted) return current;
    const merged = mergeDispatcherFailoverOrder(
      current,
      observations.map(({ order }) => order),
    );
    if (
      merged &&
      merged.revision < Number.MAX_SAFE_INTEGER &&
      observations.some(
        ({ peer, order }) =>
          peer.write &&
          order &&
          order.revision === merged.revision &&
          !sameDispatcherFailoverOrder(order, merged),
      )
    ) {
      // The server refuses even the deterministic winner at the same revision.
      return { ...merged, revision: merged.revision + 1 };
    }
    return merged;
  };
  const winner = await updateCache((current) => mergeObserved(current, observations));
  if (!winner || signal.aborted) return;

  const receipts = await Promise.all(
    observations.map(async ({ peer, order }) => ({
      peer,
      order:
        order !== undefined && (order === null || order.revision < winner.revision)
          ? await peer.write?.(winner).catch(() => undefined)
          : undefined,
    })),
  );
  // The server returns its actual row if another writer won the CAS.
  if (
    !signal.aborted &&
    receipts.some(({ order }) => order && !sameDispatcherFailoverOrder(order, winner))
  ) {
    await updateCache((current) => mergeObserved(current, receipts));
  }
}

export type DispatcherHostReadiness =
  | "ready"
  | "routing"
  | "not_connected"
  | "disabled"
  | "offline"
  | "missing_permissions"
  | "needs_setup"
  | "needs_checkout"
  | "needs_reset"
  | "loading"
  | "unsupported";

export function dispatcherHostReadiness(
  host:
    | {
        readonly isEnabled: boolean;
        readonly connected: boolean;
        readonly canRead: boolean;
        readonly canOperate: boolean;
        readonly supported: boolean | undefined;
        readonly slot: DispatcherSlotState | undefined;
      }
    | undefined,
): DispatcherHostReadiness {
  if (!host) return "not_connected";
  if (!host.isEnabled) return "disabled";
  if (!host.connected) return "offline";
  if (!host.canRead || !host.canOperate) return "missing_permissions";
  if (host.supported === false) return "unsupported";
  if (!host.slot) return "loading";
  if (host.slot.status === "unbound") return "needs_setup";
  if (host.slot.status === "needs_reset") {
    return host.slot.issueReason === "checkout_unavailable" ? "needs_checkout" : "needs_reset";
  }
  return host.slot.binding ? host.slot.status : "needs_setup";
}
