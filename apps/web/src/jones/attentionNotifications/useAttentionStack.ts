import { dismissedNotificationKey } from "@t3tools/client-runtime/jones/attention-notifications";
import { useGT } from "gt-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { resolveBackgroundThreadRequest } from "../../components/backgroundThreadAnnouncement";
import { isSnoozedForNotification } from "../../components/ThreadNotificationCoordinator.logic";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useThreadRouteRef } from "../../hooks/useThreadRouteTarget";
import { useThreadShells } from "../../state/entities";
import { startAnswerDraftBridge } from "./answerDraftBridge";
import {
  attentionKeysOf,
  deriveInputEntries,
  draftKeyOf,
  visibleAttentionEntries,
  type AttentionEntry,
  type AttentionThreadInput,
} from "./attentionStack";
import {
  getAnswerDraftStore,
  getDismissedNotificationsStore,
  useAnswerDrafts,
  useDismissedNotificationKeys,
  wasAnsweredLocally,
} from "./attentionStores";
import { createTombstoneTracker } from "./attentionTombstones";

/** The part of a key before its first colon: the environment, which never contains one. */
function environmentOfKey(key: string): string {
  const colon = key.indexOf(":");
  return colon < 0 ? key : key.slice(0, colon);
}

const NO_TOMBSTONES: ReadonlyArray<never> = [];

/**
 * Every question a thread is blocked on, as stack entries: not archived or snoozed, and with a
 * request id so it can be hidden and answered by id.
 */
function useInputAttentionEntries(): {
  readonly entries: ReadonlyArray<AttentionEntry>;
  /** Environments that have reported threads, so a missing request there means it resolved. */
  readonly loadedEnvironmentIds: ReadonlySet<string>;
  /** Threads that exist, as `environment:thread`. */
  readonly threadKeys: ReadonlySet<string>;
  /** Every question still pending, including those on archived or snoozed threads. */
  readonly pendingRequestKeys: ReadonlySet<string>;
} {
  const gt = useGT();
  const shells = useThreadShells();
  const nowMinute = useNowMinute();
  const untitled = gt`Untitled thread`;
  const now = Date.parse(`${nowMinute}:00.000Z`);
  const inputs: AttentionThreadInput[] = [];
  const loadedEnvironmentIds = new Set<string>();
  const threadKeys = new Set<string>();
  const pendingRequestKeys = new Set<string>();
  for (const shell of shells) {
    loadedEnvironmentIds.add(shell.environmentId);
    threadKeys.add(`${shell.environmentId}:${shell.id}`);
    const { request, requestId } = resolveBackgroundThreadRequest(shell);
    if (request === "input" && requestId !== null) {
      pendingRequestKeys.add(dismissedNotificationKey(shell.environmentId, requestId));
    }
    inputs.push({
      environmentId: shell.environmentId,
      threadId: shell.id,
      title: shell.title.trim().length > 0 ? shell.title : untitled,
      projectId: shell.projectId,
      request,
      requestId,
      waitingSince: shell.pendingUserInputAt ?? null,
      archived: shell.archivedAt !== null,
      snoozed: isSnoozedForNotification(shell, null, now),
    });
  }
  return {
    entries: deriveInputEntries(inputs),
    loadedEnvironmentIds,
    threadKeys,
    pendingRequestKeys,
  };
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
  } = useInputAttentionEntries();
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
