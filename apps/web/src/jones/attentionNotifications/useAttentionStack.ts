import {
  applyGuardHoldOverlay,
  dismissedNotificationKey,
  guardHoldBatchView,
} from "@t3tools/client-runtime/jones/attention-notifications";
import { useGT, useMessages } from "gt-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { resolveBackgroundThreadRequest } from "../../components/backgroundThreadAnnouncement";
import { isSnoozedForNotification } from "../../components/ThreadNotificationCoordinator.logic";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useThreadRouteRef } from "../../hooks/useThreadRouteTarget";
import { useThreadShells } from "../../state/entities";
import { startAnswerDraftBridge } from "./answerDraftBridge";
import { useAttentionInboxes } from "./attentionInbox";
import {
  attentionKeysOf,
  deriveAttentionEntries,
  draftKeyOf,
  visibleAttentionEntries,
  type AttentionEntry,
  type AttentionThreadInput,
  type InboxThreadContext,
} from "./attentionStack";
import {
  getAnswerDraftStore,
  getDismissedNotificationsStore,
  useAnswerDrafts,
  useDismissedNotificationKeys,
  wasAnsweredLocally,
} from "./attentionStores";
import { createTombstoneTracker } from "./attentionTombstones";
import { getGuardHoldOverlay, useGuardHoldOverlayState } from "./guardHoldActions";

/** The part of a key before its first colon: the environment, which never contains one. */
function environmentOfKey(key: string): string {
  const colon = key.indexOf(":");
  return colon < 0 ? key : key.slice(0, colon);
}

const NO_TOMBSTONES: ReadonlyArray<never> = [];

/**
 * Everything waiting for the user, as stack entries. An environment whose server keeps an
 * attention inbox is read from it, guard holds included; any other environment falls back to its
 * thread shells, where only questions with a request id (to hide and answer by) are listed.
 */
function useAttentionEntries(): {
  readonly entries: ReadonlyArray<AttentionEntry>;
  /** Environments that have reported threads, so a missing request there means it resolved. */
  readonly loadedEnvironmentIds: ReadonlySet<string>;
  /** Threads that exist, as `environment:thread`. */
  readonly threadKeys: ReadonlySet<string>;
  /** Every question still pending, including those on archived or snoozed threads. */
  readonly pendingRequestKeys: ReadonlySet<string>;
  /** Every guard hold the inbox lists, as entry keys, answered here or not. */
  readonly liveHoldKeys: ReadonlySet<string>;
} {
  const gt = useGT();
  const m = useMessages();
  const shells = useThreadShells();
  const nowMinute = useNowMinute();
  const inboxes = useAttentionInboxes();
  const overlay = useGuardHoldOverlayState();
  const untitled = gt`Untitled thread`;
  const now = Date.parse(`${nowMinute}:00.000Z`);
  const threadInputs: AttentionThreadInput[] = [];
  const loadedEnvironmentIds = new Set<string>();
  const threadKeys = new Set<string>();
  const pendingRequestKeys = new Set<string>();
  const threads = new Map<string, InboxThreadContext>();
  for (const shell of shells) {
    loadedEnvironmentIds.add(shell.environmentId);
    threadKeys.add(`${shell.environmentId}:${shell.id}`);
    const { request, requestId } = resolveBackgroundThreadRequest(shell);
    if (request === "input" && requestId !== null) {
      pendingRequestKeys.add(dismissedNotificationKey(shell.environmentId, requestId));
    }
    const archived = shell.archivedAt !== null;
    const snoozed = isSnoozedForNotification(shell, null, now);
    threads.set(`${shell.environmentId}:${shell.id}`, {
      title: shell.title,
      projectId: shell.projectId,
      archived,
      snoozed,
    });
    threadInputs.push({
      environmentId: shell.environmentId,
      threadId: shell.id,
      title: shell.title.trim().length > 0 ? shell.title : untitled,
      projectId: shell.projectId,
      request,
      requestId,
      waitingSince: shell.pendingUserInputAt ?? null,
      archived,
      snoozed,
    });
  }
  const liveHoldKeys = new Set<string>();
  for (const inbox of inboxes.byEnvironment.values()) {
    loadedEnvironmentIds.add(inbox.environmentId);
    for (const item of inbox.items) {
      if (item.kind === "guard_hold") {
        liveHoldKeys.add(dismissedNotificationKey(item.environmentId, item.hold.holdId));
      } else if (item.kind === "user_input") {
        pendingRequestKeys.add(dismissedNotificationKey(item.environmentId, item.requestId));
      }
    }
  }
  const entries = deriveAttentionEntries({
    threads: threadInputs,
    inboxes: inboxes.byEnvironment,
    context: {
      threadOf: (environmentId, threadId) => threads.get(`${environmentId}:${threadId}`),
      untitled,
      acceptsGuardHolds: (environmentId) => inboxes.guardHoldEnvironments.has(environmentId),
      holdOf: (key, hold) => applyGuardHoldOverlay(overlay, key, hold),
      batchOf: (hold) => guardHoldBatchView(hold, m),
    },
  });
  return { entries, loadedEnvironmentIds, threadKeys, pendingRequestKeys, liveHoldKeys };
}

/**
 * Keeps this window's answer drafts in step with the app's other windows. Mount it once per
 * window, whatever number of stack surfaces the window shows.
 */
export function useAnswerDraftBridge(): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors this window's answer drafts to the app's other windows for as long as it is mounted
  useEffect(() => startAnswerDraftBridge(getAnswerDraftStore()), []);
}

/**
 * What one surface of the notification stack shows, and what it does to the shared state: which
 * requests it lists, how it hides, pops out and docks them, and the tidying of state for
 * requests that have resolved.
 */
export function useAttentionStack(surface: "dock" | "popout") {
  const {
    entries: allEntries,
    loadedEnvironmentIds,
    threadKeys,
    pendingRequestKeys,
    liveHoldKeys,
  } = useAttentionEntries();
  const dismissedKeys = useDismissedNotificationKeys();
  const activeThread = useThreadRouteRef();
  const drafts = getAnswerDraftStore();
  const draftsByKey = useAnswerDrafts();

  const visible = visibleAttentionEntries({
    entries: allEntries,
    dismissedKeys,
    activeThread:
      activeThread === null
        ? null
        : { environmentId: activeThread.environmentId, threadId: activeThread.threadId },
    leaseOf: (entry) => draftsByKey.get(draftKeyOf(entry))?.lease,
    surface,
  });

  // Hidden requests and drafts of requests that resolved are dropped, but only for environments
  // that are connected: while one is offline its requests cannot be judged.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retires persisted hide marks and drafts once their request has resolved
  useEffect(() => {
    if (surface !== "dock") return;
    const live = attentionKeysOf(allEntries);
    const dismissedStore = getDismissedNotificationsStore();
    dismissedStore.prune(
      new Set([
        ...live,
        ...[...dismissedStore.keys()].filter(
          (key) => !loadedEnvironmentIds.has(environmentOfKey(key)),
        ),
      ]),
    );
    drafts.prune(
      new Set([
        ...allEntries.map(draftKeyOf),
        ...drafts.keys().filter((key) => !loadedEnvironmentIds.has(environmentOfKey(key))),
      ]),
    );
  }, [allEntries, drafts, loadedEnvironmentIds, surface]);

  // Holds this window answered stay hidden only until the server stops listing them.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forgets local answers and reloaded copies of holds the server no longer lists
  useEffect(() => {
    getGuardHoldOverlay().retain(liveHoldKeys);
  }, [liveHoldKeys]);

  // A request that resolves in another window while this one holds an unsent draft for it leaves
  // a tombstone with the draft; the tracker decides, this feeds it each change.
  const [tracker] = useState(createTombstoneTracker);
  const tombstones = useSyncExternalStore(tracker.subscribe, tracker.snapshot, () => NO_TOMBSTONES);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feeds the tombstone tracker each successive request list so it can notice a draft whose request was answered elsewhere
  useEffect(() => {
    tracker.observe({
      surface,
      entries: allEntries,
      drafts: draftsByKey,
      pendingRequestKeys,
      threadKeys,
      answeredLocally: wasAnsweredLocally,
    });
  }, [tracker, surface, allEntries, draftsByKey, pendingRequestKeys, threadKeys]);

  return {
    entries: visible,
    allEntries,
    tombstones,
    dismissTombstone: tracker.dismiss,
    hide: (entry: AttentionEntry) => getDismissedNotificationsStore().dismiss(entry.key),
    popOut: (entry: AttentionEntry) =>
      drafts.claimLease(draftKeyOf(entry), "popout", { force: true }),
    dockBack: (entry: AttentionEntry) => drafts.dockBack(draftKeyOf(entry)),
  };
}
