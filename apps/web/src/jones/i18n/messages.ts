import { getLocale, getMessages, mSource, onLocaleChange, type M } from "gt-react";

import { DEFAULT_LOCALE } from "../../i18n/locales";

// Jones: upstream retired the synchronous `m` resolver from `~/i18n/messages` (8f712c20). React code
// uses `useMessages()` and async code `await getMessages()`. Jones modules that resolve text
// synchronously outside React (toasts, menus, presentation helpers) keep this resolver: it holds
// the catalog GT last resolved for the active locale, and English until one is loaded.

let current: M | null = null;
let generation = 0;
let started = false;

function refresh(): void {
  const requested = ++generation;
  getMessages().then(
    (resolved) => {
      if (requested === generation) current = resolved;
    },
    () => undefined,
  );
}

function ensureStarted(): void {
  if (started) return;
  started = true;
  try {
    onLocaleChange(() => refresh());
    refresh();
  } catch {
    // GT is not initialized (a unit test without the i18n setup): English source text.
    started = false;
  }
}

/** Resolves a `msg()` message in the language on screen, at call time, outside React. */
export const m = ((message, values) => {
  ensureStarted();
  return (current ?? mSource)(message, values);
}) as M;

/** The UI language for Intl formatting outside React; components use GT's `useLocale()`. */
export function getActiveLocale(): string {
  try {
    return getLocale();
  } catch {
    return DEFAULT_LOCALE;
  }
}
