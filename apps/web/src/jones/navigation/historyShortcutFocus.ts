// Entering a thread focuses its composer. After a back or forward shortcut that
// focus would turn the next Command-arrow press into caret movement, so thread
// entry that follows a history shortcut leaves focus where it was. Typing still
// reaches the composer through type-to-focus.

// Long enough for the destination thread to render; short enough that a
// shortcut that navigated nowhere does not affect a later thread open.
const HISTORY_SHORTCUT_FOCUS_WINDOW_MS = 2_000;

let historyShortcutAt: number | null = null;

export function markHistoryShortcutNavigation(now = performance.now()): void {
  historyShortcutAt = now;
}

/** Answers once: whether this thread entry follows a recent history shortcut. */
export function consumeHistoryShortcutNavigation(now = performance.now()): boolean {
  const at = historyShortcutAt;
  historyShortcutAt = null;
  return at !== null && now - at <= HISTORY_SHORTCUT_FOCUS_WINDOW_MS;
}
