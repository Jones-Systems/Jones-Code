import type { DispatcherFailoverOrder } from "@t3tools/contracts";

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
