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
import { useEffect } from "react";
import { pendingHolds, type AttentionInboxes } from "./attentionInbox";
import { guardDraftKey, guardDraftThread, type InboxThreadContext } from "./attentionStack";
import { getAnswerDraftStore } from "./attentionStores";

// Share the composer's scoped reads. A successful read can retire only the exact
// drafts that existed when it started, even if it finishes after a pop-out opens.
const fallbackHolds = Atom.family((keys: string) =>
  Atom.make((get) => {
    const holds = new Map<string, DestructiveGuardHold>();
    const ended = new Map<string, WeakSet<AnswerDraftEntry>>();
    for (const key of JSON.parse(keys) as string[]) {
      const target = guardDraftThread(key);
      if (!target) continue;
      const { environmentId, threadId } = target;
      const result = get(
        pendingHolds({ environmentId, input: { threadId, statuses: ["pending"] } }),
      );
      const list = Option.getOrUndefined(AsyncResult.value(result));
      if (list?.environmentId !== environmentId) continue;
      const hold = list.holds.find(
        (item) => item.status === "pending" && guardDraftKey(item) === key,
      );
      if (hold) {
        const expiry = deadlineStore(Date.parse(hold.expiresAt) - toServerClock(environmentId, 0));
        if (!expiry.getSnapshot()) {
          get.addFinalizer(expiry.subscribe(() => get.refreshSelf()));
          holds.set(key, hold);
          continue;
        }
      }
      if (AsyncResult.isSuccess(result) && !result.waiting) ended.set(key, list.draftsAtStart);
    }
    return { holds, ended };
  }).pipe(Atom.setIdleTTL(0)),
);

export function useFallbackHolds(
  inboxes: AttentionInboxes,
  drafts: ReadonlyMap<string, AnswerDraftEntry>,
  liveDrafts: ReadonlySet<string>,
  threads: ReadonlyMap<string, InboxThreadContext | undefined>,
) {
  const keys = [];
  const active = new Set<string>();
  for (const [key, draft] of drafts) {
    const target = guardDraftThread(key);
    if (!target || !inboxes.guardHoldEnvironments.has(target.environmentId)) continue;
    const thread = threads.get(`${target.environmentId}:${target.threadId}`);
    if (thread?.archived) continue;
    if (thread) active.add(key);
    // An archive can drop a hold from the inbox before the shell update arrives.
    // Confirm that omission against the unfiltered list before broadcasting deletion.
    if (inboxes.byEnvironment.has(target.environmentId)) {
      if (thread && !liveDrafts.has(key)) keys.push(key);
    } else if (draft.lease === "popout") keys.push(key);
  }
  const { holds, ended } = useAtomValue(fallbackHolds(JSON.stringify(keys)));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retire the lease only after a fresh successful scoped read
  useEffect(() => {
    const store = getAnswerDraftStore();
    for (const [key, atStart] of ended) {
      const current = store.get(key);
      if (active.has(key) && current && atStart.has(current)) store.remove(key);
    }
  }, [active, ended]);
  const visible = new Map<string, DestructiveGuardHold>();
  for (const hold of holds.values()) {
    if (!inboxes.byEnvironment.has(hold.environmentId))
      visible.set(dismissedNotificationKey(hold.environmentId, hold.holdId), hold);
  }
  return visible;
}
