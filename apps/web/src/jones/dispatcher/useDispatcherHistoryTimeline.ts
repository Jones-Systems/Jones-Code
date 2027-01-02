import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useState } from "react";

import { resolveDispatcherHistoryChain, type DispatcherHistorySession } from "./model";
import { useDispatcherHostForThread } from "./useDispatcherHosts";

export interface DispatcherHistoryTimelineState {
  readonly hasHistory: boolean;
  readonly activeThreadKey: string | null;
  /** Loaded retired sessions in chronological order (oldest first, latest retired session last). */
  readonly loadedSessions: readonly DispatcherHistorySession[];
  /** Next older retired session available to load above the oldest currently loaded session. */
  readonly nextEarlierSession: DispatcherHistorySession | null;
  readonly loadEarlierSession: () => void;
}

/**
 * Resolves the retired Dispatcher session chain for the currently viewed thread when it is its
 * environment's bound primary Dispatcher thread. Starts with only the most recent prior session
 * (`history[0]`) and lets the user step backward one session at a time without mutating active state.
 */
export function useDispatcherHistoryTimeline(
  activeThreadRef: ScopedThreadRef | null,
): DispatcherHistoryTimelineState {
  const { host } = useDispatcherHostForThread(activeThreadRef);
  const historyChain = resolveDispatcherHistoryChain(host, activeThreadRef?.threadId ?? null);
  const activeThreadKey = activeThreadRef ? scopedThreadKey(activeThreadRef) : null;

  const [loadedState, setLoadedState] = useState<{
    readonly threadKey: string | null;
    readonly count: number;
  }>(() => ({ threadKey: activeThreadKey, count: 1 }));

  const effectiveCount = loadedState.threadKey === activeThreadKey ? loadedState.count : 1;
  if (loadedState.threadKey !== activeThreadKey) {
    setLoadedState({ threadKey: activeThreadKey, count: 1 });
  }

  const visibleCount = Math.min(effectiveCount, historyChain.length);
  const loadedSessions = visibleCount > 0 ? historyChain.slice(0, visibleCount).toReversed() : [];
  const nextEarlierSession =
    visibleCount < historyChain.length ? (historyChain[visibleCount] ?? null) : null;

  const loadEarlierSession = () => {
    setLoadedState((current) => {
      const base = current.threadKey === activeThreadKey ? current.count : 1;
      const next = Math.min(base + 1, historyChain.length);
      return current.threadKey === activeThreadKey && current.count === next
        ? current
        : { threadKey: activeThreadKey, count: next };
    });
  };

  return {
    hasHistory: historyChain.length > 0,
    activeThreadKey,
    loadedSessions,
    nextEarlierSession,
    loadEarlierSession,
  };
}
