import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { createContext, use, useRef } from "react";

/**
 * The key (`scopedThreadKey`) of the thread whose transcript should hold where it is, or `null`.
 * A pop-out pane sets it while the user is not attending to the pane and its loaded thread is
 * running a turn. The pane releases the hold, and shows everything that arrived meanwhile in one
 * update, when the turn ends, when the thread asks for an approval or an answer, or when the user
 * moves into the pane. Reads of any other thread shown inside the pane, such as a side chat or a
 * parent's projection, stay live. The main chat never holds.
 */
export const ThreadUpdatesHeldContext = createContext<string | null>(null);

/**
 * `useAtomValue` for a thread's transcript reads. While the surrounding pane holds `ref`'s updates,
 * it keeps returning the value it last showed, so the component does not re-render for streamed
 * text or new work items. The atom stays subscribed, so releasing the hold reads the current
 * value at once with no reload. A `null` value is never held, so a read that has not loaded yet
 * still shows the thread when it arrives.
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
