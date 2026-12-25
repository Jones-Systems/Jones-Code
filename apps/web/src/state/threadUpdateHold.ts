import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { createContext, use, useRef } from "react";

/**
 * Key of the thread a pop-out pane holds while the user is elsewhere and a turn runs, or `null`.
 * Only that thread's reads hold; other threads in the pane and the main chat stay live.
 */
export const ThreadUpdatesHeldContext = createContext<string | null>(null);

/**
 * `useAtomValue` that returns the last shown value while `ref` is held, so streamed updates cause
 * no re-render. The atom stays subscribed, so release shows the current value at once. A `null`
 * (not yet loaded) value is never held.
 */
export function useHoldableAtomValue<A>(atom: Atom.Atom<A>, ref: ScopedThreadRef | null): A {
  const heldKey = use(ThreadUpdatesHeldContext);
  const held = heldKey !== null && ref !== null && scopedThreadKey(ref) === heldKey;
  const shown = useRef<{ readonly atom: Atom.Atom<A>; readonly value: A } | null>(null);
  const select = (value: A): A => {
    const last = shown.current;
    if (held && last !== null && last.atom === atom && last.value !== null) return last.value;
    shown.current = { atom, value };
    return value;
  };
  return useAtomValue(atom, select);
}

/**
 * Key of the thread whose background checks a pop-out pane pauses, or `null`; the context is
 * `null` outside a pane. An atom, so a check can drop its subscription without a render.
 */
export type PausedChecksAtom = Atom.Writable<string | null>;
export const PausedChecksContext = createContext<PausedChecksAtom | null>(null);

const isLoaded = (value: unknown) =>
  value !== null && !(AsyncResult.isAsyncResult(value) && AsyncResult.isInitial(value));

const pausableAtoms = new WeakMap<
  PausedChecksAtom,
  WeakMap<Atom.Atom<unknown>, Map<string, Atom.Atom<unknown>>>
>();

/**
 * `source` for the checks of thread `threadKey`: while they are paused it keeps its last value and
 * leaves `source` without this reader, so polling that nobody else reads stops. After a pause it
 * reads `source` again, showing the last value until a new one loads. A value that has not loaded
 * is never paused.
 */
export function pausableAtom<A>(
  paused: PausedChecksAtom,
  threadKey: string,
  source: Atom.Atom<A>,
): Atom.Atom<A> {
  let bySource = pausableAtoms.get(paused);
  if (bySource === undefined) pausableAtoms.set(paused, (bySource = new WeakMap()));
  let byThread = bySource.get(source);
  if (byThread === undefined) bySource.set(source, (byThread = new Map()));
  let atom = byThread.get(threadKey) as Atom.Atom<A> | undefined;
  if (atom === undefined) {
    atom = Atom.readable<A>(
      (get) => {
        const last = Option.filter(get.self<A>(), isLoaded);
        const isPaused = get(paused) === threadKey;
        if (isPaused && Option.isSome(last)) return last.value;
        const value = get(source);
        if (isPaused && isLoaded(value)) {
          // Loaded after the pause began: build once more, now without `source`.
          let current = true;
          get.addFinalizer(() => {
            current = false;
          });
          queueMicrotask(() => {
            if (current) get.refreshSelf();
          });
        }
        return isLoaded(value) ? value : Option.getOrElse(last, () => value);
      },
      (refresh) => refresh(source),
    );
    byThread.set(threadKey, atom);
  }
  return atom;
}

/** A background check of thread `ref`, paused with its pane. Outside a pane it is `atom` itself. */
export function usePausedWhileHeld<A>(
  atom: Atom.Atom<A>,
  ref: ScopedThreadRef | null,
): Atom.Atom<A>;
export function usePausedWhileHeld<A>(
  atom: Atom.Atom<A> | null,
  ref: ScopedThreadRef | null,
): Atom.Atom<A> | null;
export function usePausedWhileHeld<A>(atom: Atom.Atom<A> | null, ref: ScopedThreadRef | null) {
  const paused = use(PausedChecksContext);
  return atom === null || ref === null || paused === null
    ? atom
    : pausableAtom(paused, scopedThreadKey(ref), atom);
}
