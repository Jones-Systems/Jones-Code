// oxlint-disable effecttsgo/global-timers -- This browser and WebView transport runs without an Effect runtime.

/** One touch sample per 60 Hz frame, which is what a simulator consumes. */
export const TOUCH_MOVE_INTERVAL_MS = 16;

/**
 * Drops drag positions that a newer one has already replaced. A drag's first move goes out at
 * once; later ones go out at most once per interval, and wait while the socket still holds unsent
 * input. Begin and end are never dropped or delayed, and the last position before an end is sent
 * ahead of it, so the simulator still sees where and how fast the finger was moving.
 */
export function createTouchMoves<Move>(options: {
  readonly send: (move: Move) => void;
  readonly backlogged: () => boolean;
}) {
  let pending: { readonly move: Move } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let first = true;

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const wait = () => {
    timer = setTimeout(() => {
      timer = null;
      if (!pending) return;
      if (!options.backlogged()) {
        const { move } = pending;
        pending = null;
        options.send(move);
      }
      wait();
    }, TOUCH_MOVE_INTERVAL_MS);
  };

  return {
    move(move: Move) {
      if (timer === null && (first || !options.backlogged())) options.send(move);
      else pending = { move };
      first = false;
      if (timer === null) wait();
    },
    /** Sends the held position now; call before any other input so nothing overtakes it. */
    flush() {
      clearTimer();
      first = true;
      if (!pending) return;
      const { move } = pending;
      pending = null;
      options.send(move);
    },
    /** Forgets the held position, for a socket that is gone. */
    discard() {
      clearTimer();
      first = true;
      pending = null;
    },
  };
}
