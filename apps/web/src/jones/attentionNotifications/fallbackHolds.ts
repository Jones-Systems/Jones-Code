import { useAtomValue } from "@effect/atom-react";
import { deadlineStore, toServerClock } from "@t3tools/client-runtime/clock";
import {
  dismissedNotificationKey,
  type AnswerDraftEntry,
} from "@t3tools/client-runtime/jones/attention-notifications";
import type { DestructiveGuardHold } from "@t3tools/contracts/jones/destructiveGuardHold";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { pendingHolds, type AttentionInboxes } from "./attentionInbox";
import { guardDraftKey, guardDraftThread, isGuardDraftKey } from "./attentionStack";

// Keep the composer's scoped query mounted for each popped-out hold, including in a
// separate desktop window. The proposal itself never travels over the draft channel.
const leasedHold = Atom.family((key: string) =>
  Atom.make((get) => {
    const target = guardDraftThread(key);
    const previous = Option.getOrUndefined(get.self<DestructiveGuardHold | null | undefined>());
    // Once a known hold ends or expires, release the query without deleting another window's draft.
    if (!target || previous === null) return null;
    const { environmentId, threadId } = target;
    const result = get(pendingHolds({ environmentId, input: { threadId, statuses: ["pending"] } }));
    const list = Option.getOrUndefined(AsyncResult.value(result));
    if (list?.environmentId !== environmentId) return undefined;
    const hold = list.holds.find(
      (item) => item.status === "pending" && guardDraftKey(item) === key,
    );
    // An initial miss can predate the lease. Keep listening for the next scoped refresh.
    if (!hold) return previous === undefined ? undefined : null;
    const expiry = deadlineStore(Date.parse(hold.expiresAt) - toServerClock(environmentId, 0));
    if (expiry.getSnapshot()) return null;
    get.addFinalizer(expiry.subscribe(() => get.refreshSelf()));
    return hold;
  }).pipe(Atom.setIdleTTL(0)),
);

const fallbackHolds = Atom.family((keys: string) =>
  Atom.make((get) => {
    const holds = new Map<string, DestructiveGuardHold>();
    for (const key of JSON.parse(keys) as string[]) {
      const hold = get(leasedHold(key));
      if (hold) holds.set(dismissedNotificationKey(hold.environmentId, hold.holdId), hold);
    }
    return holds;
  }).pipe(Atom.setIdleTTL(0)),
);

export function useFallbackHolds(
  inboxes: AttentionInboxes,
  drafts: ReadonlyMap<string, AnswerDraftEntry>,
) {
  const keys = [];
  for (const [key, draft] of drafts) {
    if (draft.lease !== "popout" || !isGuardDraftKey(key)) continue;
    const environment = key.slice(0, key.indexOf(":"));
    if (inboxes.guardHoldEnvironments.has(environment) && !inboxes.byEnvironment.has(environment))
      keys.push(key);
  }
  return useAtomValue(fallbackHolds(JSON.stringify(keys)));
}
