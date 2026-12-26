import { useSyncExternalStore } from "react";
import { readLocalStorageValue, subscribeLocalStorageKey } from "../../hooks/useLocalStorage";
import {
  StoredThreadBoardAppearance,
  THREAD_BOARD_APPEARANCE_KEY,
  resolveThreadStatusIconStyle,
  type ThreadStatusIconStyle,
} from "./threadBoardAppearance";

// Every sidebar row reads the style, so rows share one storage listener and one decoded value.
const listeners = new Set<() => void>();
let current: ThreadStatusIconStyle | null = null;
let stopWatching: (() => void) | null = null;

function readStyle(): ThreadStatusIconStyle {
  return resolveThreadStatusIconStyle(
    readLocalStorageValue(THREAD_BOARD_APPEARANCE_KEY, null, StoredThreadBoardAppearance) ?? {},
  );
}

function subscribe(listener: () => void) {
  if (stopWatching === null) {
    // Storage may have changed since the last subscriber left.
    current = readStyle();
    stopWatching = subscribeLocalStorageKey(THREAD_BOARD_APPEARANCE_KEY, () => {
      const next = readStyle();
      if (next === current) return;
      current = next;
      for (const notify of listeners) notify();
    });
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    stopWatching?.();
    stopWatching = null;
    current = null;
  };
}

const getSnapshot = () => (current ??= readStyle());

/** The saved thread status icon style. Re-renders only when the style itself changes. */
export function useThreadStatusIconStyle(): ThreadStatusIconStyle {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * A status's color in the saved icon style. Upstream turned Woke blue along with its filled
 * icons; Outlined keeps it amber.
 */
export function useThreadStatusTone(icon: string | undefined, className: string | undefined) {
  const style = useThreadStatusIconStyle();
  return style === "outlined" && icon === "woke" ? "text-warning-foreground" : className;
}
