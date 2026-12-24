import type {
  DispatcherFailoverOrder,
  DispatcherSlotState,
} from "@t3tools/contracts/jones/dispatcher";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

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

export interface DispatcherFailoverSyncResult {
  /**
   * A peer read or write, or the cache write, failed, or the pass was aborted. Another
   * pass may still converge without a reconnect.
   */
  readonly incomplete: boolean;
}

/** Read hosts concurrently. UpdateCache must merge against the current durable value. */
export async function syncDispatcherFailoverOrder(
  peers: readonly DispatcherFailoverPeer[],
  updateCache: UpdateCache,
  signal: AbortSignal,
): Promise<DispatcherFailoverSyncResult> {
  const observations = await Promise.all(
    peers.map(async (peer) => ({
      peer,
      order: await peer.read().catch(() => undefined),
    })),
  );
  const failedRead = observations.some(({ order }) => order === undefined);
  if (signal.aborted) return { incomplete: true };
  if (observations.every(({ order }) => order === undefined)) return { incomplete: failedRead };

  const mergeObserved = (
    current: DispatcherFailoverOrder | null,
    orders: readonly (DispatcherFailoverOrder | null | undefined)[],
  ) => (signal.aborted ? current : mergeDispatcherFailoverOrder(current, orders));
  const winner = await updateCache((current) =>
    mergeObserved(
      current,
      observations.map(({ order }) => order),
    ),
  );
  if (signal.aborted) return { incomplete: true };
  if (!winner) return { incomplete: failedRead || winner === undefined };

  let failedWrite = false;
  const receipts = await Promise.all(
    observations.map(async ({ peer, order }) => {
      if (
        order === undefined ||
        !peer.write ||
        mergeDispatcherFailoverOrder(order, [winner]) === order
      ) {
        return undefined;
      }
      const receipt = await peer.write(winner).catch(() => undefined);
      if (receipt === undefined) failedWrite = true;
      return receipt;
    }),
  );
  if (signal.aborted) return { incomplete: true };
  // The server returns its actual row if another writer won the CAS.
  if (receipts.some((order) => mergeDispatcherFailoverOrder(winner, [order]) !== winner)) {
    const merged = await updateCache((current) => mergeObserved(current, receipts));
    if (merged === undefined) return { incomplete: true };
  }
  return { incomplete: failedRead || failedWrite || signal.aborted };
}

/** Delays before each retry of an incomplete pass, so one cycle makes at most four passes. */
const DISPATCHER_FAILOVER_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000];

/** Resolves after the delay, or as soon as the signal aborts. */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return Effect.runPromise(Effect.sleep(Duration.millis(ms)), { signal }).catch(() => undefined);
}

/**
 * Each wake (and the start) replaces the running cycle. An incomplete pass retries with
 * bounded backoff, so transient peer failures converge without a reconnect; the returned
 * function stops the cycle, its pending retry and the wake subscription.
 */
export function startDispatcherFailoverReconciliation(
  pass: (signal: AbortSignal) => Promise<DispatcherFailoverSyncResult>,
  subscribeWake: (wake: () => void) => () => void,
  options: {
    readonly retryDelaysMs?: readonly number[];
    readonly delay?: (ms: number, signal: AbortSignal) => Promise<void>;
  } = {},
): () => void {
  const retryDelaysMs = options.retryDelaysMs ?? DISPATCHER_FAILOVER_RETRY_DELAYS_MS;
  const delay = options.delay ?? abortableDelay;
  let cycle = new AbortController();
  let stopped = false;
  const run = async (signal: AbortSignal) => {
    for (let attempt = 0; !signal.aborted; attempt += 1) {
      const result = await pass(signal).catch(() => ({ incomplete: true }));
      const wait = retryDelaysMs[attempt];
      if (!result.incomplete || signal.aborted || wait === undefined) return;
      await delay(wait, signal);
    }
  };
  const wake = () => {
    if (stopped) return;
    cycle.abort();
    cycle = new AbortController();
    void run(cycle.signal);
  };
  const unsubscribe = subscribeWake(wake);
  wake();
  return () => {
    stopped = true;
    cycle.abort();
    unsubscribe();
  };
}

/**
 * A local edit made before this client first observed any host was based on a cache that
 * may be stale. When it is newer by wall clock than the merged winner it never saw, it is
 * reapplied on top of that winner instead of being lost to a higher revision.
 */
export function rebaseUnobservedDispatcherEdit(
  merged: DispatcherFailoverOrder | null,
  edit: DispatcherFailoverOrder,
): DispatcherFailoverOrder | null {
  if (
    merged === null ||
    sameDispatcherFailoverOrder(merged, edit) ||
    merged.revision < edit.revision ||
    Date.parse(edit.updatedAt) <= Date.parse(merged.updatedAt)
  ) {
    return merged;
  }
  return editDispatcherFailoverOrder(merged, edit.environmentIds);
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
  | "failed"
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
        /** The slot subscription ended with a failure and is not retrying. */
        readonly subscriptionFailed?: boolean | undefined;
      }
    | undefined,
): DispatcherHostReadiness {
  if (!host) return "not_connected";
  if (!host.isEnabled) return "disabled";
  if (!host.connected) return "offline";
  if (!host.canRead || !host.canOperate) return "missing_permissions";
  if (host.supported === false) return "unsupported";
  if (!host.slot) return host.subscriptionFailed ? "failed" : "loading";
  if (host.slot.status === "unbound") return "needs_setup";
  if (host.slot.status === "needs_reset") {
    return host.slot.issueReason === "checkout_unavailable" ? "needs_checkout" : "needs_reset";
  }
  return host.slot.binding ? host.slot.status : "needs_setup";
}

export interface DispatcherSlotObservation {
  readonly slot: DispatcherSlotState | undefined;
  /** No value yet: the first value or a retry after a failure is outstanding. */
  readonly pending: boolean;
  /** The subscription failed and is not retrying. */
  readonly failed: boolean;
}

/**
 * A slot subscription's state: structurally the `LiveSubscriptionState` of
 * `@t3tools/client-runtime/jones/live-subscription`, which shared code cannot import.
 */
export type DispatcherSlotSubscription =
  | { readonly status: "connecting" }
  | { readonly status: "live"; readonly value: DispatcherSlotState }
  | { readonly status: "failed"; readonly retrying: boolean };

/**
 * The slot subscription is an open stream: every delivered value is live while the
 * connection stays up. Only the absence of a value is pending, and a failure that is not
 * retrying is reported apart from loading.
 */
export function observeDispatcherSlot(
  state: DispatcherSlotSubscription | undefined,
): DispatcherSlotObservation {
  if (state === undefined) return { slot: undefined, pending: false, failed: false };
  switch (state.status) {
    case "live":
      return { slot: state.value, pending: false, failed: false };
    case "failed":
      return { slot: undefined, pending: state.retrying, failed: !state.retrying };
    case "connecting":
      return { slot: undefined, pending: true, failed: false };
  }
}
