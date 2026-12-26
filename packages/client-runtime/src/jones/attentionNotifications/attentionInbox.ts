/**
 * The client's copy of a server's attention inbox: the snapshot a subscription opens with, kept
 * current by the deltas that follow. The server owns the list and its order; this only applies
 * what it is sent.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  attentionInboxItemKey,
  type AttentionInboxEvent,
  type AttentionInboxInput,
  type AttentionInboxItem,
} from "@t3tools/contracts/jones/attentionInbox";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { subscribeDynamicMapped } from "../../rpc/client.ts";

export interface AttentionInboxState {
  readonly environmentId: EnvironmentId;
  readonly revision: number;
  /** In the server's order: guard holds first, then the oldest request first. */
  readonly items: ReadonlyArray<AttentionInboxItem>;
}

/** Fold each attempt separately. A stopped producer has no current snapshot during backoff. */
export const subscribeAttentionInbox = (input: AttentionInboxInput) =>
  subscribeDynamicMapped(
    "attentionInbox.subscribe",
    () => Effect.succeed(input),
    (_session, _input, events) =>
      events.pipe(
        Stream.scan((): AttentionInboxState | null => null, applyAttentionInboxEvent),
        Stream.filter((state): state is AttentionInboxState => state !== null),
        Stream.concat(Stream.succeed(null)),
        Stream.catchCause((cause) => Stream.concat(Stream.succeed(null), Stream.failCause(cause))),
      ),
    { resubscribeWhileSessionCurrent: "1 second" },
  );

/** The server's order, for placing an item a delta adds. */
function compareInboxItems(left: AttentionInboxItem, right: AttentionInboxItem): number {
  const byKind = Number(right.kind === "guard_hold") - Number(left.kind === "guard_hold");
  if (byKind !== 0) return byKind;
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
  return left.itemId < right.itemId ? -1 : left.itemId > right.itemId ? 1 : 0;
}

/**
 * Applies one subscription event. A snapshot replaces everything, so a resubscription after a
 * dropped connection starts clean. A delta older than what is held is ignored, and a delta before
 * any snapshot has nothing to apply to.
 */
export function applyAttentionInboxEvent(
  state: AttentionInboxState | null,
  event: AttentionInboxEvent,
): AttentionInboxState | null {
  if (event.type === "snapshot") {
    return {
      environmentId: event.snapshot.environmentId,
      revision: event.snapshot.revision,
      items: event.snapshot.items,
    };
  }
  if (state === null || event.revision < state.revision) return state;
  if (event.type === "remove") {
    const key = attentionInboxItemKey(event.key);
    return {
      ...state,
      revision: event.revision,
      items: state.items.filter((item) => attentionInboxItemKey(item) !== key),
    };
  }
  const key = attentionInboxItemKey(event.item);
  const index = state.items.findIndex((item) => attentionInboxItemKey(item) === key);
  const items =
    index >= 0
      ? state.items.map((item, at) => (at === index ? event.item : item))
      : [...state.items, event.item].sort(compareInboxItems);
  return { ...state, revision: event.revision, items };
}
