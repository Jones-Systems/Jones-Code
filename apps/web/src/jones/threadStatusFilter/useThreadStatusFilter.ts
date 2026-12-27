import * as Schema from "effect/Schema";
import { useClientSettings } from "../../hooks/useSettings";
import { useState, useSyncExternalStore } from "react";
import { minuteTick, secondTick } from "@t3tools/client-runtime/clock";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { effectiveSnoozed, threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadLastVisitedAt } from "../../components/Sidebar.logic";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { visibleClock } from "../../lib/visibleClock";
import type { SidebarThreadSummary } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import {
  classifyThreadStatus,
  nextThreadStatusFilter,
  selectThreadStatus,
  threadIsInActivityWindow,
  type ThreadStatusFilter,
} from "./model";

export const THREAD_STATUS_FILTER_SESSION_KEY = "jones:sidebar:status-filter";

const ThreadStatusFilterSchema = Schema.Literals([
  "all",
  "working",
  "input",
  "done",
  "hide-working",
  "pinned",
  "recent",
]);
const decodeThreadStatusFilter = Schema.decodeUnknownSync(
  Schema.fromJsonString(ThreadStatusFilterSchema),
);

function defaultSessionStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function readSessionThreadStatusFilter(
  storage: Pick<Storage, "getItem"> | null = defaultSessionStorage(),
): ThreadStatusFilter {
  if (!storage) return "all";
  try {
    const raw = storage.getItem(THREAD_STATUS_FILTER_SESSION_KEY);
    if (raw === null) return "all";
    return decodeThreadStatusFilter(raw);
  } catch {
    return "all";
  }
}

function writeSessionThreadStatusFilter(
  filter: ThreadStatusFilter,
  storage: Pick<Storage, "setItem" | "removeItem"> | null = defaultSessionStorage(),
): void {
  if (!storage) return;
  try {
    if (filter === "all") {
      storage.removeItem(THREAD_STATUS_FILTER_SESSION_KEY);
    } else {
      storage.setItem(THREAD_STATUS_FILTER_SESSION_KEY, JSON.stringify(filter));
    }
  } catch {
    // Ignore storage access errors so filtering remains usable in restricted contexts.
  }
}

export function useThreadStatusFilter(
  scopedThreads: ReadonlyArray<SidebarThreadSummary>,
  layout: "current" | "legacy",
  now?: string,
  activeThreadKey: string | null = null,
) {
  const [statusFilter, setStatusFilterState] = useState<ThreadStatusFilter>(() =>
    readSessionThreadStatusFilter(),
  );
  const setStatusFilter = (
    update: ThreadStatusFilter | ((current: ThreadStatusFilter) => ThreadStatusFilter),
  ) => {
    setStatusFilterState((current) => {
      const next = typeof update === "function" ? update(current) : update;
      writeSessionThreadStatusFilter(next);
      return next;
    });
  };
  const cycleStatusFilter = () => setStatusFilter(nextThreadStatusFilter);
  const hideWorkingThreads = () => setStatusFilter("hide-working");
  const showRecentThreads = () => setStatusFilter("recent");
  const showAllThreads = () => setStatusFilter("all");
  const selection = useThreadStatusSelection(
    scopedThreads,
    statusFilter,
    layout,
    now,
    activeThreadKey,
  );
  return {
    statusFilter,
    cycleStatusFilter,
    hideWorkingThreads,
    showRecentThreads,
    showAllThreads,
    ...selection,
  };
}

const noopSubscribe = () => () => {};
const zeroSnapshot = () => 0;
const emptyMinuteSnapshot = () => "";

function useNowMinuteWhen(enabled: boolean): string | null {
  const value = useSyncExternalStore(
    enabled ? minuteTick.subscribe : noopSubscribe,
    enabled ? minuteTick.getSnapshot : emptyMinuteSnapshot,
    enabled ? minuteTick.getSnapshot : emptyMinuteSnapshot,
  );
  return enabled ? value : null;
}

/** When the last of these threads woke. Checked every second, but renders only for a new wake. */
function useLastSnoozeWake(threads: ReadonlyArray<SidebarThreadSummary>): number {
  const ownerWindow = useOwnerWindow();
  const wakeTimes: number[] = [];
  for (const thread of threads) {
    if (thread.snoozedUntil == null) continue;
    const wakeAt = Date.parse(thread.snoozedUntil);
    if (!Number.isNaN(wakeAt)) wakeTimes.push(wakeAt);
  }
  const clock = wakeTimes.length > 0 ? visibleClock(secondTick, ownerWindow) : null;
  const getSnapshot =
    clock === null
      ? zeroSnapshot
      : () => {
          const now = clock.getSnapshot();
          let last = 0;
          for (const wakeAt of wakeTimes) {
            if (wakeAt <= now && wakeAt > last) last = wakeAt;
          }
          return last;
        };
  return useSyncExternalStore(
    clock === null ? noopSubscribe : clock.subscribe,
    getSnapshot,
    getSnapshot,
  );
}

export function useThreadStatusSelection(
  scopedThreads: ReadonlyArray<SidebarThreadSummary>,
  statusFilter: ThreadStatusFilter,
  layout: "current" | "legacy",
  now?: string,
  activeThreadKey: string | null = null,
) {
  const topLevelThreads = scopedThreads.filter(
    (thread) =>
      thread.lineage.parentThreadId === null &&
      thread.lineage.relationshipToParent === null &&
      thread.delegatedFrom == null,
  );
  const enabled = useClientSettings((settings) => settings.threadActivityWindowEnabled);
  const amount = useClientSettings((settings) => settings.threadActivityWindowAmount);
  const unit = useClientSettings((settings) => settings.threadActivityWindowUnit);
  const activityWindow = {
    threadActivityWindowEnabled: enabled,
    threadActivityWindowAmount: amount,
    threadActivityWindowUnit: unit,
  };
  const nowMinute = useNowMinuteWhen(scopedThreads.length > 0);
  const nowMinuteMs = nowMinute === null ? 0 : Date.parse(`${nowMinute}:00.000Z`);
  const currentTimeMs = Math.max(nowMinuteMs, useLastSnoozeWake(scopedThreads));
  const suppliedNow = Date.parse(now ?? "");
  const observedNowMs = suppliedNow > currentTimeMs ? suppliedNow : currentTimeMs;
  const windowIdentity = `${activityWindow.threadActivityWindowEnabled}:${activityWindow.threadActivityWindowAmount}:${activityWindow.threadActivityWindowUnit}`;
  const [retention, setRetention] = useState({
    windowIdentity,
    statusFilter,
    layout,
    activeThreadKey,
    retainedThreadKey: null as string | null,
  });
  const visits = useUiStateStore((state) => state.threadLastVisitedAtById);
  const classified: Record<"working" | "done" | "input", SidebarThreadSummary[]> = {
    working: [],
    done: [],
    input: [],
  };
  const selection = (() => {
    const observedNow = new Date(observedNowMs).toISOString();
    const classify = (thread: SidebarThreadSummary, recent = true) => {
      const lastVisitedAt = resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        visits[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      );
      const wokeAt = layout === "current" ? threadWokeAt(thread, { now: observedNow }) : null;
      const isWoke =
        wokeAt !== null &&
        Number.isFinite(Date.parse(wokeAt)) &&
        (!lastVisitedAt ||
          !Number.isFinite(Date.parse(lastVisitedAt)) ||
          Date.parse(lastVisitedAt) < Date.parse(wokeAt)) &&
        thread.settledOverride !== "settled";
      return classifyThreadStatus(
        { ...thread, lastVisitedAt },
        layout,
        isWoke,
        recent ? activityWindow : undefined,
        observedNowMs,
      );
    };
    const isPinned = (thread: SidebarThreadSummary) =>
      thread.pinnedAt != null &&
      thread.settledOverride !== "settled" &&
      !effectiveSnoozed(thread, { now: observedNow });
    const result = selectThreadStatus(
      topLevelThreads,
      statusFilter,
      (thread) => {
        const status = classify(thread);
        if (status !== null) classified[status].push(thread);
        return status;
      },
      isPinned,
    );
    if (statusFilter === "all" || statusFilter === "recent")
      return { ...result, threads: scopedThreads };
    return statusFilter === "hide-working"
      ? {
          counts: result.counts,
          threads: scopedThreads.filter((thread) => classify(thread, false) !== "working"),
        }
      : result;
  })();
  const activeIsInScope =
    activeThreadKey !== null &&
    topLevelThreads.some(
      (thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === activeThreadKey &&
        thread.settledOverride !== "settled" &&
        threadIsInActivityWindow(thread, activityWindow, observedNowMs) &&
        !effectiveSnoozed(thread, { now: new Date(observedNowMs).toISOString() }),
    );
  const activeQualifies = selection.threads.some(
    (thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === activeThreadKey,
  );
  const sameSelection =
    retention.windowIdentity === windowIdentity &&
    retention.statusFilter === statusFilter &&
    retention.layout === layout &&
    retention.activeThreadKey === activeThreadKey;
  const retainedThreadKey =
    (statusFilter === "done" || statusFilter === "input") &&
    activeIsInScope &&
    (activeQualifies || (sameSelection && retention.retainedThreadKey === activeThreadKey))
      ? activeThreadKey
      : null;
  if (!sameSelection || retention.retainedThreadKey !== retainedThreadKey) {
    setRetention({ windowIdentity, statusFilter, layout, activeThreadKey, retainedThreadKey });
  }
  if (retainedThreadKey === null || activeQualifies) return { ...selection, classified };
  const selected = new Set(selection.threads);
  return {
    classified,
    counts: selection.counts,
    threads: scopedThreads.filter(
      (thread) =>
        selected.has(thread) ||
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === retainedThreadKey,
    ),
  };
}
