import { useAtomValue } from "@effect/atom-react";
import type { Atom } from "effect/reactivity";
import { createContext, use, useCallback, useRef } from "react";

/**
 * True while a chat should hold its transcript where it is: a pop-out pane the user is not
 * focused on, whose thread is still working. The pane releases the hold, and shows everything
 * that arrived meanwhile in one update, when the turn ends, when the thread asks for an approval
 * or an answer, or when the user moves into the pane. The main chat never holds.
 */
export const ThreadUpdatesHeldContext = createContext(false);

/**
 * `useAtomValue` for the transcript's streaming reads. While the surrounding chat holds its
 * updates, it keeps returning the value it last showed, so the component does not re-render for
 * streamed text or new work items. The atom stays subscribed, so releasing the hold reads the
 * current value at once with no reload.
 */
export function useHoldableAtomValue<A>(atom: Atom.Atom<A>): A {
  const held = use(ThreadUpdatesHeldContext);
  const shown = useRef<{ readonly atom: Atom.Atom<A>; readonly value: A } | null>(null);
  const select = useCallback(
    (value: A): A => {
      const last = shown.current;
      if (held && last !== null && last.atom === atom) return last.value;
      shown.current = { atom, value };
      return value;
    },
    [held, atom],
  );
  return useAtomValue(atom, select);
}
