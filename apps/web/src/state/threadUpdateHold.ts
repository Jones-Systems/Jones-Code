import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type * as Atom from "effect/reactivity/Atom";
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
