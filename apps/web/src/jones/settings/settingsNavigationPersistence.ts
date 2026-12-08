import * as Schema from "effect/Schema";
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

import {
  movedSettingsPath,
  SETTINGS_SECTION_LABELS,
  type SettingsPath,
} from "../../components/settings/settingsSearch";
import { readLocalStorageValue, writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { observeResize } from "../../lib/observeResize";

export type PersistedSettingsPath = SettingsPath | "/settings/open-source-licenses";

export const SETTINGS_NAVIGATION_STORAGE_KEY = "jones:settings-navigation:v1";
const DEFAULT_SETTINGS_PATH: PersistedSettingsPath = "/settings/general";
const MAX_PERSISTED_SCROLL_ENTRIES = 50;
const SCROLL_WRITE_DEBOUNCE_MS = 120;
const SCROLL_RESTORE_TIMEOUT_MS = 1500;

const SETTINGS_DETAIL_PATHS = new Set<string>(["/settings/open-source-licenses"]);

const GLOBAL_PERSISTED_SEARCH_KEYS = ["project", "machine", "checkout"] as const;
const PATH_PERSISTED_SEARCH_KEYS: Readonly<Record<string, readonly string[]>> = {
  "/settings/providers": ["instanceId"],
  "/settings/scheduled-tasks": ["taskId"],
};

const StoredSettingsNavigationState = Schema.Struct({
  pathname: Schema.optionalKey(Schema.String),
  search: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  scrollTopByKey: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  sidebarScrollTop: Schema.optionalKey(Schema.Finite),
});
type StoredSettingsNavigationState = typeof StoredSettingsNavigationState.Type;

export interface PersistedSettingsTarget {
  readonly pathname: PersistedSettingsPath;
  readonly search: Readonly<Record<string, string>>;
}

function normalizeScrollTop(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.round(value));
}

export function normalizePersistedSettingsPath(pathname: string): PersistedSettingsPath | null {
  const trimmed = pathname.trim().replace(/\/+$/, "");
  if (!trimmed.startsWith("/settings/")) return null;
  const canonical = movedSettingsPath(trimmed, "") ?? trimmed;
  if (Object.hasOwn(SETTINGS_SECTION_LABELS, canonical) || SETTINGS_DETAIL_PATHS.has(canonical)) {
    return canonical as PersistedSettingsPath;
  }
  return null;
}

export function sanitizePersistedSettingsSearch(
  pathname: string,
  rawSearch: Readonly<Record<string, unknown>> | null | undefined,
): Record<string, string> {
  if (!rawSearch) return {};
  const allowedKeys: readonly string[] = [
    ...GLOBAL_PERSISTED_SEARCH_KEYS,
    ...(PATH_PERSISTED_SEARCH_KEYS[pathname] ?? []),
  ];
  const sanitized: Record<string, string> = {};
  for (const key of allowedKeys) {
    const value = rawSearch[key];
    if (typeof value === "string" && value.trim().length > 0) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

export function settingsPageScrollKey(
  pathname: string,
  rawSearch?: Readonly<Record<string, unknown>> | null,
): string | null {
  const normalizedPath = normalizePersistedSettingsPath(pathname);
  if (!normalizedPath) return null;
  const search = sanitizePersistedSettingsSearch(normalizedPath, rawSearch);
  const entries = Object.entries(search).toSorted(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return normalizedPath;
  const query = new URLSearchParams(entries).toString();
  return `${normalizedPath}?${query}`;
}

function readStoredNavigationState(): StoredSettingsNavigationState {
  return readLocalStorageValue(SETTINGS_NAVIGATION_STORAGE_KEY, {}, StoredSettingsNavigationState);
}

function updateStoredNavigationState(
  updater: (current: StoredSettingsNavigationState) => StoredSettingsNavigationState,
): void {
  writeLocalStorageValue(
    SETTINGS_NAVIGATION_STORAGE_KEY,
    updater,
    {},
    StoredSettingsNavigationState,
  );
}

export function readPersistedSettingsTarget(): PersistedSettingsTarget | null {
  const stored = readStoredNavigationState();
  if (!stored.pathname) return null;
  const pathname = normalizePersistedSettingsPath(stored.pathname);
  if (!pathname) return null;
  return {
    pathname,
    search: sanitizePersistedSettingsSearch(pathname, stored.search),
  };
}

export function writePersistedSettingsTarget(
  pathname: string,
  rawSearch?: Readonly<Record<string, unknown>> | null,
): void {
  const normalizedPath = normalizePersistedSettingsPath(pathname);
  if (!normalizedPath) return;
  const search = sanitizePersistedSettingsSearch(normalizedPath, rawSearch);
  updateStoredNavigationState((current) => {
    const { search: _previousSearch, ...rest } = current;
    return {
      ...rest,
      pathname: normalizedPath,
      ...(Object.keys(search).length > 0 ? { search } : {}),
    };
  });
}

export function readSettingsPageScrollTop(scrollKey: string): number | null {
  const value = readStoredNavigationState().scrollTopByKey?.[scrollKey];
  return value === undefined ? null : normalizeScrollTop(value);
}

export function writeSettingsPageScrollTop(scrollKey: string, scrollTop: number): void {
  const normalized = normalizeScrollTop(scrollTop);
  if (normalized === null) return;
  updateStoredNavigationState((current) => {
    const nextMap: Record<string, number> = {};
    if (current.scrollTopByKey) {
      for (const [key, value] of Object.entries(current.scrollTopByKey)) {
        if (key !== scrollKey) nextMap[key] = value;
      }
    }
    nextMap[scrollKey] = normalized;
    const keys = Object.keys(nextMap);
    if (keys.length > MAX_PERSISTED_SCROLL_ENTRIES) {
      for (const key of keys.slice(0, keys.length - MAX_PERSISTED_SCROLL_ENTRIES)) {
        delete nextMap[key];
      }
    }
    return {
      ...current,
      scrollTopByKey: nextMap,
    };
  });
}

export function readSettingsSidebarScrollTop(): number | null {
  const value = readStoredNavigationState().sidebarScrollTop;
  return value === undefined ? null : normalizeScrollTop(value);
}

export function writeSettingsSidebarScrollTop(scrollTop: number): void {
  const normalized = normalizeScrollTop(scrollTop);
  if (normalized === null) return;
  updateStoredNavigationState((current) => ({
    ...current,
    sidebarScrollTop: normalized,
  }));
}

function hasExplicitSettingsSearch(
  rawSearch: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!rawSearch) return false;
  return Object.values(rawSearch).some((value) => value !== undefined);
}

/**
 * Resolves the redirect target for bare `/settings`: restores the last visited settings page (and
 * its scope/subtarget search when the caller did not pass explicit search params), falling back to
 * `/settings/general`.
 */
export function resolveReopenSettingsRedirect(
  currentSearch?: Readonly<Record<string, unknown>> | null,
): {
  readonly to: PersistedSettingsPath;
  readonly search?: Record<string, string> | true;
  readonly replace: true;
} {
  const target = readPersistedSettingsTarget();
  const to = target?.pathname ?? DEFAULT_SETTINGS_PATH;
  if (hasExplicitSettingsSearch(currentSearch)) {
    return { to, search: true, replace: true };
  }
  if (target && Object.keys(target.search).length > 0) {
    return { to, search: { ...target.search }, replace: true };
  }
  return { to, replace: true };
}

/** Persists the currently committed settings subroute and its relevant search params. */
export function useRecordSettingsNavigation(
  pathname: string,
  search: Readonly<Record<string, unknown>> | null,
): void {
  const normalizedPath = normalizePersistedSettingsPath(pathname);
  const serializedSearch =
    normalizedPath && search
      ? JSON.stringify(sanitizePersistedSettingsSearch(normalizedPath, search))
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the committed settings route to localStorage for reopen restoration
  useEffect(() => {
    if (!normalizedPath || serializedSearch === null) return;
    const parsedSearch = JSON.parse(serializedSearch) as Record<string, string>;
    writePersistedSettingsTarget(normalizedPath, parsedSearch);
  }, [normalizedPath, serializedSearch]);
}

function attachScrollPersistence(options: {
  readonly element: HTMLElement;
  readonly readSaved: () => number | null;
  readonly writeSaved: (scrollTop: number) => void;
  readonly shouldRestore: boolean;
  readonly onAfterRestoreAttempt?: () => void;
}): {
  readonly cancelRestore: () => void;
  readonly dispose: () => void;
} {
  const { element, readSaved, writeSaved, shouldRestore, onAfterRestoreAttempt } = options;
  const savedScrollTop = shouldRestore ? readSaved() : null;
  let restoring = savedScrollTop !== null && savedScrollTop > 0;
  let programmaticScroll = false;
  let dirty = false;
  let latestScrollTop = element.scrollTop;
  let saveTimer: number | null = null;
  let restoreTimer: number | null = null;
  let restoreFrame: number | null = null;
  let stopObserving: (() => void) | null = null;

  const stopRestoring = () => {
    if (!restoring) return;
    restoring = false;
    stopObserving?.();
    stopObserving = null;
    if (restoreTimer !== null) {
      window.clearTimeout(restoreTimer);
      restoreTimer = null;
    }
    if (restoreFrame !== null) {
      window.cancelAnimationFrame(restoreFrame);
      restoreFrame = null;
    }
  };

  const applySavedScroll = () => {
    if (!restoring || savedScrollTop === null) return;
    programmaticScroll = true;
    element.scrollTop = savedScrollTop;
    programmaticScroll = false;
    if (Math.abs(element.scrollTop - savedScrollTop) <= 1) {
      stopRestoring();
      onAfterRestoreAttempt?.();
    }
  };

  const flush = () => {
    if (saveTimer !== null) {
      window.clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (dirty) {
      dirty = false;
      writeSaved(latestScrollTop);
    }
  };

  const handleUserInteraction = () => {
    stopRestoring();
  };

  const handleScroll = () => {
    if (programmaticScroll) return;
    if (restoring) {
      // Ignore layout/scroll-anchoring adjustments while waiting for async content to finish sizing;
      // user interaction listeners (wheel/pointer/touch/key) cancel restoration immediately.
      return;
    }
    dirty = true;
    latestScrollTop = element.scrollTop;
    if (saveTimer !== null) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(flush, SCROLL_WRITE_DEBOUNCE_MS);
  };

  if (restoring) {
    applySavedScroll();
    if (restoring) {
      const targets: Element[] = [element];
      if (element.firstElementChild) targets.push(element.firstElementChild);
      stopObserving = observeResize(targets, applySavedScroll);
      restoreFrame = window.requestAnimationFrame(applySavedScroll);
      restoreTimer = window.setTimeout(() => {
        stopRestoring();
        onAfterRestoreAttempt?.();
      }, SCROLL_RESTORE_TIMEOUT_MS);
    }
  } else {
    onAfterRestoreAttempt?.();
  }

  element.addEventListener("scroll", handleScroll, { passive: true });
  element.addEventListener("wheel", handleUserInteraction, { passive: true });
  element.addEventListener("pointerdown", handleUserInteraction, { passive: true });
  element.addEventListener("touchstart", handleUserInteraction, { passive: true });
  element.addEventListener("keydown", handleUserInteraction, { passive: true });
  window.addEventListener("pagehide", flush);
  window.addEventListener("beforeunload", flush);

  return {
    cancelRestore: stopRestoring,
    dispose: () => {
      stopRestoring();
      element.removeEventListener("scroll", handleScroll);
      element.removeEventListener("wheel", handleUserInteraction);
      element.removeEventListener("pointerdown", handleUserInteraction);
      element.removeEventListener("touchstart", handleUserInteraction);
      element.removeEventListener("keydown", handleUserInteraction);
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("beforeunload", flush);
      flush();
    },
  };
}

/**
 * Restores and persists scroll position for a Settings page's scroll container, yielding to explicit
 * `#hash` search targets and surviving async content growth on reopen.
 */
export function useSettingsPageScrollPersistence(options: {
  readonly pathname: string;
  readonly search: Readonly<Record<string, unknown>> | null;
  readonly hasHashTarget: boolean;
}): RefObject<HTMLDivElement | null> {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const hasHashTargetRef = useRef(options.hasHashTarget);
  const cancelRestoreRef = useRef<(() => void) | null>(null);
  const scrollKey = settingsPageScrollKey(options.pathname, options.search);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs hash-target flag and cancels pending scroll restoration when an explicit settings search target arrives
  useLayoutEffect(() => {
    hasHashTargetRef.current = options.hasHashTarget;
    if (options.hasHashTarget) {
      cancelRestoreRef.current?.();
    }
  }, [options.hasHashTarget]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores and records the settings page scroll offset across closes and reopens
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || !scrollKey) return;
    const controller = attachScrollPersistence({
      element,
      readSaved: () => readSettingsPageScrollTop(scrollKey),
      writeSaved: (scrollTop) => writeSettingsPageScrollTop(scrollKey, scrollTop),
      shouldRestore: !hasHashTargetRef.current,
    });
    cancelRestoreRef.current = controller.cancelRestore;
    return () => {
      cancelRestoreRef.current = null;
      controller.dispose();
    };
  }, [scrollKey]);

  return scrollRef;
}

/**
 * Restores and persists the Settings sidebar navigation's scroll offset, ensuring the active
 * section stays visible when reopening via a deep link.
 */
export function useSettingsSidebarScrollPersistence(navRef: RefObject<HTMLElement | null>): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores and records the settings sidebar scroll offset across closes and reopens
  useLayoutEffect(() => {
    const nav = navRef.current;
    const viewport = nav?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (!nav || !viewport) return;

    const ensureActiveVisible = () => {
      const activeButton = nav.querySelector<HTMLElement>(
        '[data-settings-section][aria-current="page"]',
      );
      if (!activeButton) return;
      const viewportRect = viewport.getBoundingClientRect();
      const buttonRect = activeButton.getBoundingClientRect();
      if (buttonRect.top < viewportRect.top || buttonRect.bottom > viewportRect.bottom) {
        activeButton.scrollIntoView({ block: "nearest" });
      }
    };

    const controller = attachScrollPersistence({
      element: viewport,
      readSaved: readSettingsSidebarScrollTop,
      writeSaved: writeSettingsSidebarScrollTop,
      shouldRestore: true,
      onAfterRestoreAttempt: ensureActiveVisible,
    });
    return controller.dispose;
  }, [navRef]);
}
