import * as Effect from "effect/Effect";
import * as TxRef from "effect/TxRef";

interface HistoryRequest<History> {
  readonly history: History;
  readonly immediate: boolean;
}

/**
 * One writer keeps terminal history ordered. Background writes retain the
 * existing global debounce; explicit flushes bypass queued debounce waits.
 */
export const makeTerminalHistoryWorker = Effect.fn("TerminalHistoryWorker.make")(function* <
  History,
>(options: {
  readonly debounceMs: number;
  /**
   * A closed history is dropped when it is processed. A closed history never replaces a pending
   * open one for the same key, since the open one's write would be lost with it.
   */
  readonly isClosed?: (history: History) => boolean;
  /**
   * While a history's process still runs, an effect that completes when it stops. Once it has
   * stopped (`undefined`), waiting for more output only holds the queue, so its write runs
   * without the debounce.
   */
  readonly whileLive?: (history: History) => Effect.Effect<void> | undefined;
  readonly process: (key: string, history: History, immediate: boolean) => Effect.Effect<void>;
}) {
  const stateRef = yield* TxRef.make({
    pending: new Map<string, HistoryRequest<History>>(),
    activeKey: null as string | null,
  });
  const awaitPending = TxRef.get(stateRef).pipe(
    Effect.flatMap((state) => (state.pending.size > 0 ? Effect.void : Effect.txRetry)),
    Effect.tx,
  );
  const awaitImmediate = TxRef.get(stateRef).pipe(
    Effect.flatMap((state) =>
      [...state.pending.values()].some((request) => request.immediate)
        ? Effect.void
        : Effect.txRetry,
    ),
    Effect.tx,
  );

  const isStopped = (history: History) =>
    options.whileLive !== undefined && options.whileLive(history) === undefined;

  yield* Effect.gen(function* () {
    yield* awaitPending;
    // This wait holds no write or queue item. A flush, or a process that stops, wakes it and
    // is selected before background keys; an already running write is never interrupted.
    const waiting = [...(yield* TxRef.get(stateRef).pipe(Effect.tx)).pending.values()];
    if (!waiting.some((request) => isStopped(request.history))) {
      const stops = waiting.flatMap((request) => {
        const stopped = options.whileLive?.(request.history);
        return stopped === undefined ? [] : [stopped];
      });
      yield* (
        stops.length === 0
          ? awaitImmediate
          : Effect.raceFirst(awaitImmediate, Effect.raceAll(stops))
      ).pipe(Effect.timeoutOrElse({ duration: options.debounceMs, orElse: () => Effect.void }));
    }
    const [key, request] = yield* TxRef.modify(stateRef, (state) => {
      const entries = [...state.pending.entries()];
      const selected =
        entries.find(([, request]) => request.immediate) ??
        entries.find(([, request]) => isStopped(request.history)) ??
        entries[0]!;
      const pending = new Map(state.pending);
      pending.delete(selected[0]);
      return [selected, { pending, activeKey: selected[0] }] as const;
    }).pipe(Effect.tx);

    yield* options
      .process(key, request.history, request.immediate)
      .pipe(
        Effect.ignoreCause,
        Effect.ensuring(
          TxRef.update(stateRef, (state) => ({ ...state, activeKey: null })).pipe(Effect.tx),
        ),
      );
  }).pipe(Effect.forever, Effect.forkScoped);

  const enqueue = (key: string, request: HistoryRequest<History>): Effect.Effect<void> =>
    TxRef.update(stateRef, (state) => {
      const pending = new Map(state.pending);
      const current = pending.get(key);
      if (
        current !== undefined &&
        options.isClosed?.(request.history) === true &&
        options.isClosed(current.history) !== true
      ) {
        return state;
      }
      pending.set(key, {
        history: request.history,
        immediate: request.immediate || (current?.immediate ?? false),
      });
      return { ...state, pending };
    }).pipe(Effect.tx);

  const drainKey = (key: string): Effect.Effect<void> =>
    TxRef.get(stateRef).pipe(
      Effect.flatMap((state) =>
        state.pending.has(key) || state.activeKey === key ? Effect.txRetry : Effect.void,
      ),
      Effect.tx,
    );

  /** Completes once nothing is waiting or being written. */
  const drain: Effect.Effect<void> = TxRef.get(stateRef).pipe(
    Effect.flatMap((state) =>
      state.pending.size > 0 || state.activeKey !== null ? Effect.txRetry : Effect.void,
    ),
    Effect.tx,
  );

  return { enqueue, drainKey, drain };
});
