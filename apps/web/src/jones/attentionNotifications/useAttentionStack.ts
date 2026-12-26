import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import {
  applyGuardHoldOverlay,
  dismissedNotificationKey,
  guardHoldBatchView,
} from "@t3tools/client-runtime/jones/attention-notifications";
import { arrayElementsEqual, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { sameQuietThread } from "@t3tools/client-runtime/state/threads";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { resolveBackgroundThreadRequest } from "../../components/backgroundThreadAnnouncement";
import { isSnoozedForNotification } from "../../components/ThreadNotificationCoordinator.logic";
import { useThreadRouteRef } from "../../hooks/useThreadRouteTarget";
// Upstream retired `useThreadShells` (c731ea3235); attention still reads every shell, hidden ones too.
import { environmentThreadShells } from "../../state/threads";
import { startAnswerDraftBridge } from "./answerDraftBridge";
import { useAttentionInboxes } from "./attentionInbox";
import { useFallbackHolds } from "./fallbackHolds";
import {
  attentionKeysOf,
  deriveAttentionEntries,
  draftKeyOf,
  guardAttentionEntry,
  guardDraftKey,
  isGuardDraftKey,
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
const noopSubscribe = () => () => {};
const getStaticMinute = () => "";

function sameQuietAllSource(
  previous: EnvironmentThreadShell["source"],
  next: EnvironmentThreadShell["source"],
  running: boolean,
): boolean {
  if (previous === next) return true;
  if (!running) {
    return sameQuietThread(previous, next, false);
  }
  if (
    previous.itemCount > 0 === next.itemCount > 0 &&
    previous.visibleItemCount > 0 === next.visibleItemCount > 0
  ) {
    return sameQuietThread(previous, next, true);
  }
  return sameQuietThread(
    { ...previous, itemCount: 1, visibleItemCount: 1 },
    { ...next, itemCount: 1, visibleItemCount: 1 },
    true,
  );
}

function sameQuietAllThreadShell(
  previous: EnvironmentThreadShell,
  next: EnvironmentThreadShell,
): boolean {
  return (
    previous === next ||
    (previous.environmentId === next.environmentId &&
      previous.connectionPhase === next.connectionPhase &&
      previous.pendingSubagentRequest === next.pendingSubagentRequest &&
      previous.remoteWorking === next.remoteWorking &&
      sameQuietAllSource(previous.source, next.source, threadRuntimeIsActive(next.runtime)))
  );
}

const quietAllThreadShellsStateAtom = Atom.make((get) => {
  const live = get(environmentThreadShells.threadShellsAtom);
  const previous = Option.getOrNull(
    get.self<{
      readonly live: ReadonlyArray<EnvironmentThreadShell>;
      readonly quiet: ReadonlyArray<EnvironmentThreadShell>;
    }>(),
  );
  if (!previous?.live.length) return { live, quiet: live };
  let byKey: Map<string, EnvironmentThreadShell> | undefined;
  let changed = live.length !== previous.quiet.length;
  const quiet = live.map((row, index) => {
    let held = previous.quiet[index];
    if (held !== undefined && previous.live[index] === row) return held;
    if (held === undefined && byKey === undefined) {
      changed = true;
      return row;
    }
    const rowKey = threadKey({ environmentId: row.environmentId, threadId: row.id });
    if (
      held === undefined ||
      threadKey({ environmentId: held.environmentId, threadId: held.id }) !== rowKey
    ) {
      byKey ??= new Map(
        previous.quiet.map((item) => [
          threadKey({ environmentId: item.environmentId, threadId: item.id }),
          item,
        ]),
      );
      held = byKey.get(rowKey);
    }
    const kept = held !== undefined && sameQuietAllThreadShell(held, row) ? held : row;
    if (kept !== previous.quiet[index]) changed = true;
    return kept;
  });
  return { live, quiet: changed ? quiet : previous.quiet };
});

/**
 * Every thread shell across all enabled environments (including tag-hidden ones), stabilized
 * across streaming-only fields (`opens`, `updatedAt`, `itemCount`, `visibleItemCount`,
 * `latestVisibleMessage`).
 */
export const quietAllThreadShellsAtom = Atom.make(
  (get): ReadonlyArray<EnvironmentThreadShell> => get(quietAllThreadShellsStateAtom).quiet,
).pipe(
  Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
  Atom.withLabel("jones-quiet-all-thread-shells"),
);

function useNowMinuteWhen(enabled: boolean): string | null {
  const minute = useSyncExternalStore(
    enabled ? minuteTick.subscribe : noopSubscribe,
    enabled ? minuteTick.getSnapshot : getStaticMinute,
    enabled ? minuteTick.getSnapshot : getStaticMinute,
  );
  return enabled ? minute : null;
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function sameAttentionEntry(left: AttentionEntry, right: AttentionEntry): boolean {
  if (left === right) return true;
  if (
    left.kind !== right.kind ||
    left.key !== right.key ||
    left.environmentId !== right.environmentId ||
    left.threadId !== right.threadId ||
    left.requestId !== right.requestId ||
    left.title !== right.title ||
    left.projectId !== right.projectId ||
    left.waitingSince !== right.waitingSince
  ) {
    return false;
  }
  if (left.kind === "input") return true;
  if (left.kind === "start_failure" && right.kind === "start_failure") {
    return left.reason === right.reason && Equal.equals(left.delivery, right.delivery);
  }
  if (left.kind === "destructive" && right.kind === "destructive") {
    return Equal.equals(left.hold, right.hold) && Equal.equals(left.batch, right.batch);
  }
  return false;
}

function sameAttentionEntries(
  left: ReadonlyArray<AttentionEntry>,
  right: ReadonlyArray<AttentionEntry>,
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (!sameAttentionEntry(left[index]!, right[index]!)) return false;
  }
  return true;
}

/**
 * Everything waiting for the user, as stack entries. An environment whose server keeps an
 * attention inbox is read from it, guard holds included; any other environment falls back to its
 * thread shells, where only questions with a request id (to hide and answer by) are listed.
 */
function useAttentionEntries(drafts: ReturnType<typeof useAnswerDrafts>): {
  readonly liveInboxes: ReadonlySet<string>;
  readonly entries: ReadonlyArray<AttentionEntry>;
  /** Environments that have reported everything, so a missing request there means it resolved. */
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
  const shells = useAtomValue(quietAllThreadShellsAtom);
  const inboxes = useAttentionInboxes();
  const fallbackHolds = useFallbackHolds(inboxes, drafts);
  const liveInboxes = new Set(inboxes.byEnvironment.keys());
  const overlay = useGuardHoldOverlayState();
  const untitled = gt`Untitled thread`;
  const loadedEnvironmentIds = new Set<string>();
  const threadKeys = new Set<string>();
  const pendingRequestKeys = new Set<string>();
  // Only inbox items need thread context. An absent shell leaves the server's title in use.
  const inboxThreadKeys = new Set<string>();
  const liveHoldKeys = new Set<string>();
  const liveGuardDrafts = new Set<string>();
  for (const hold of fallbackHolds.values())
    inboxThreadKeys.add(`${hold.environmentId}:${hold.threadId}`);
  for (const inbox of inboxes.byEnvironment.values()) {
    loadedEnvironmentIds.add(inbox.environmentId);
    for (const item of inbox.items) {
      inboxThreadKeys.add(`${item.environmentId}:${item.threadId}`);
      if (item.kind === "guard_hold") {
        liveHoldKeys.add(dismissedNotificationKey(item.environmentId, item.hold.holdId));
        liveGuardDrafts.add(guardDraftKey(item.hold));
      } else if (item.kind === "user_input") {
        pendingRequestKeys.add(dismissedNotificationKey(item.environmentId, item.requestId));
      }
    }
  }
  // A peer may already have a checklist for a hold this window has never seen.
  // Compare raw live snapshots so a filtered card or a fallback miss cannot erase it.
  const observedGuards = useRef(new Set<string>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retires only previously observed revisions missing from a live inbox
  useEffect(() => {
    const known = observedGuards.current;
    for (const key of known) {
      if (!liveInboxes.has(environmentOfKey(key)) || liveGuardDrafts.has(key)) continue;
      known.delete(key);
      getAnswerDraftStore().remove(key);
    }
    for (const key of liveGuardDrafts) known.add(key);
  }, [liveGuardDrafts, liveInboxes, observedGuards]);

  const inboxShells: Array<{
    readonly key: string;
    readonly shell: EnvironmentThreadShell;
    readonly snoozedUntil: string | null;
  }> = [];
  const fallbackInputShells: Array<{
    readonly shell: EnvironmentThreadShell;
    readonly requestId: string;
    readonly snoozedUntil: string | null;
  }> = [];
  let hasSnoozedShell = false;
  for (const shell of shells) {
    if (!inboxes.awaitedEnvironments.has(shell.environmentId))
      loadedEnvironmentIds.add(shell.environmentId);
    const key = `${shell.environmentId}:${shell.id}`;
    threadKeys.add(key);
    let readSnoozedUntil = false;
    let snoozedUntil: string | null = null;
    const getSnoozedUntil = () => {
      if (!readSnoozedUntil) {
        readSnoozedUntil = true;
        snoozedUntil = shell.snoozedUntil ?? null;
        if (snoozedUntil !== null) hasSnoozedShell = true;
      }
      return snoozedUntil;
    };
    if (inboxThreadKeys.has(key)) {
      inboxShells.push({ key, shell, snoozedUntil: getSnoozedUntil() });
    }
    // Even hidden questions protect drafts from being marked as answered elsewhere.
    const { request, requestId } = resolveBackgroundThreadRequest(shell);
    if (request !== "input" || requestId === null) continue;
    pendingRequestKeys.add(dismissedNotificationKey(shell.environmentId, requestId));
    if (inboxes.byEnvironment.has(shell.environmentId)) continue;
    fallbackInputShells.push({ shell, requestId, snoozedUntil: getSnoozedUntil() });
  }
  const nowMinute = useNowMinuteWhen(hasSnoozedShell);
  const now = nowMinute === null ? 0 : Date.parse(`${nowMinute}:00.000Z`);
  const threads = new Map<string, InboxThreadContext | undefined>();
  for (const key of inboxThreadKeys) threads.set(key, undefined);
  for (const { key, shell, snoozedUntil } of inboxShells) {
    threads.set(key, {
      title: shell.title,
      projectId: shell.projectId,
      archived: shell.archivedAt !== null,
      snoozed: snoozedUntil !== null && isSnoozedForNotification(shell, null, now),
    });
  }
  const threadInputs: AttentionThreadInput[] = fallbackInputShells.map(
    ({ shell, requestId, snoozedUntil }) => ({
      environmentId: shell.environmentId,
      threadId: shell.id,
      title: shell.title.trim().length > 0 ? shell.title : untitled,
      projectId: shell.projectId,
      request: "input",
      requestId,
      waitingSince: shell.pendingUserInputAt ?? null,
      archived: shell.archivedAt !== null,
      snoozed: snoozedUntil !== null && isSnoozedForNotification(shell, null, now),
    }),
  );
  const entries = [
    ...deriveAttentionEntries({
      threads: threadInputs,
      inboxes: inboxes.byEnvironment,
      context: {
        threadOf: (environmentId, threadId) => threads.get(`${environmentId}:${threadId}`),
        untitled,
        acceptsGuardHolds: (environmentId) => inboxes.guardHoldEnvironments.has(environmentId),
        holdOf: (key, hold) => applyGuardHoldOverlay(overlay, key, hold),
        batchOf: (hold) => guardHoldBatchView(hold, m),
      },
    }),
  ];
  for (const [key, candidate] of fallbackHolds) {
    const thread = threads.get(`${candidate.environmentId}:${candidate.threadId}`);
    const hold = applyGuardHoldOverlay(overlay, key, candidate);
    if (hold === null || thread?.archived) continue;
    entries.push(
      guardAttentionEntry(
        hold,
        guardHoldBatchView(hold, m),
        thread?.title ?? untitled,
        thread?.projectId ?? null,
      ),
    );
  }

  const [stable, setStable] = useState<{
    readonly entries: ReadonlyArray<AttentionEntry>;
    readonly loadedEnvironmentIds: ReadonlySet<string>;
    readonly threadKeys: ReadonlySet<string>;
    readonly pendingRequestKeys: ReadonlySet<string>;
    readonly liveInboxes: ReadonlySet<string>;
    readonly liveHoldKeys: ReadonlySet<string>;
  }>(() => ({
    entries,
    loadedEnvironmentIds,
    threadKeys,
    pendingRequestKeys,
    liveInboxes,
    liveHoldKeys,
  }));

  const nextEntries = sameAttentionEntries(stable.entries, entries) ? stable.entries : entries;
  const nextLoadedEnvironmentIds = sameStringSet(stable.loadedEnvironmentIds, loadedEnvironmentIds)
    ? stable.loadedEnvironmentIds
    : loadedEnvironmentIds;
  const nextThreadKeys = sameStringSet(stable.threadKeys, threadKeys)
    ? stable.threadKeys
    : threadKeys;
  const nextPendingRequestKeys = sameStringSet(stable.pendingRequestKeys, pendingRequestKeys)
    ? stable.pendingRequestKeys
    : pendingRequestKeys;
  const nextLiveInboxes = sameStringSet(stable.liveInboxes, liveInboxes)
    ? stable.liveInboxes
    : liveInboxes;
  const nextLiveHoldKeys = sameStringSet(stable.liveHoldKeys, liveHoldKeys)
    ? stable.liveHoldKeys
    : liveHoldKeys;

  if (
    nextEntries !== stable.entries ||
    nextLoadedEnvironmentIds !== stable.loadedEnvironmentIds ||
    nextThreadKeys !== stable.threadKeys ||
    nextPendingRequestKeys !== stable.pendingRequestKeys ||
    nextLiveInboxes !== stable.liveInboxes ||
    nextLiveHoldKeys !== stable.liveHoldKeys
  ) {
    const next = {
      entries: nextEntries,
      loadedEnvironmentIds: nextLoadedEnvironmentIds,
      threadKeys: nextThreadKeys,
      pendingRequestKeys: nextPendingRequestKeys,
      liveInboxes: nextLiveInboxes,
      liveHoldKeys: nextLiveHoldKeys,
    };
    setStable(next);
    return next;
  }
  return stable;
}

/**
 * Read the complete shell list and inboxes once per window. The dock and the in-page
 * pop-out share these inputs even when a desktop panel is showing the popped-out entries.
 */
export function useAttentionStack() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors this window's answer drafts to the app's other windows for as long as it is mounted
  useEffect(() => startAnswerDraftBridge(getAnswerDraftStore()), []);
  const draftsByKey = useAnswerDrafts();
  const { liveInboxes, liveHoldKeys, ...attention } = useAttentionEntries(draftsByKey);
  const dismissedKeys = useDismissedNotificationKeys();
  const activeThread = useThreadRouteRef();

  // Holds this window answered stay hidden only until the server stops listing them.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forgets local answers and reloaded copies of holds the server no longer lists
  useEffect(() => {
    const overlay = getGuardHoldOverlay();
    const { settled, replacements } = overlay.snapshot();
    const retained = new Set(liveHoldKeys);
    for (const key of [...settled, ...replacements.keys()]) {
      if (!liveInboxes.has(environmentOfKey(key))) retained.add(key);
    }
    overlay.retain(retained);
  }, [liveHoldKeys, liveInboxes]);

  return { ...attention, dismissedKeys, activeThread, draftsByKey };
}

/** Each surface applies its own visibility rules and tracks the drafts it was editing. */
export function useAttentionSurface(
  stack: ReturnType<typeof useAttentionStack>,
  surface: "dock" | "popout",
) {
  const {
    entries: allEntries,
    loadedEnvironmentIds,
    threadKeys,
    pendingRequestKeys,
    dismissedKeys,
    activeThread,
    draftsByKey,
  } = stack;
  const drafts = getAnswerDraftStore();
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
        ...drafts
          .keys()
          .filter(
            (key) => isGuardDraftKey(key) || !loadedEnvironmentIds.has(environmentOfKey(key)),
          ),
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
    tombstones,
    dismissTombstone: tracker.dismiss,
    hide: (entry: AttentionEntry) => {
      getDismissedNotificationsStore().dismiss(entry.key);
      if (surface === "popout" && entry.kind === "destructive") drafts.dockBack(draftKeyOf(entry));
    },
    popOut: (entry: AttentionEntry) =>
      drafts.claimLease(draftKeyOf(entry), "popout", { force: true }),
    dockBack: (entry: AttentionEntry) => drafts.dockBack(draftKeyOf(entry)),
  };
}
