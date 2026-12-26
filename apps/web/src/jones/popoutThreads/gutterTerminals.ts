import { use, useLayoutEffect } from "react";
import { create } from "zustand";

import { PopoutPaneDropContext } from "./useThreadPaneDrop";

/** Threads whose terminal a Focus Mode gutter shows now, one entry for each gutter. */
const useGutterTerminalStore = create<{ readonly threadKeys: readonly string[] }>(() => ({
  threadKeys: [],
}));

function claimGutterTerminal(threadKey: string): () => void {
  useGutterTerminalStore.setState((state) => ({ threadKeys: [...state.threadKeys, threadKey] }));
  return () =>
    useGutterTerminalStore.setState((state) => ({
      threadKeys: state.threadKeys.toSpliced(state.threadKeys.indexOf(threadKey), 1),
    }));
}

/**
 * Says which threads' terminals are in a gutter, and whether the caller is in one. A gutter claims
 * its thread while its drawer is mounted, so the main chat can drop its hidden view of the same
 * terminal: two views in one window would both answer a program's terminal queries.
 */
export function useGutterTerminals(activeThreadKey: string | null): {
  readonly inGutter: boolean;
  readonly gutterThreadKeys: readonly string[];
} {
  const inGutter = use(PopoutPaneDropContext) !== null;
  const gutterThreadKeys = useGutterTerminalStore((state) => state.threadKeys);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the claim lasts exactly as long as this gutter's drawer is mounted, which only an effect can follow
  useLayoutEffect(() => {
    if (inGutter && activeThreadKey !== null) return claimGutterTerminal(activeThreadKey);
  }, [activeThreadKey, inGutter]);
  return { inGutter, gutterThreadKeys };
}
