import type { DestructiveGuardHold } from "@t3tools/contracts/jones/destructiveGuardHold";

/** An immutable view of the overlay, replaced on every change so it can be a render input. */
export interface GuardHoldOverlayState {
  /** Holds answered here, or found already ended, that the inbox still lists. */
  readonly settled: ReadonlySet<string>;
  /** Newer copies of holds than the inbox has delivered so far. */
  readonly replacements: ReadonlyMap<string, DestructiveGuardHold>;
  /** Holds with an answer in flight. */
  readonly resolving: ReadonlySet<string>;
}

/** The hold to show for an inbox copy: null once settled, else the newer of the two copies. */
export function applyGuardHoldOverlay(
  state: GuardHoldOverlayState,
  key: string,
  hold: DestructiveGuardHold,
): DestructiveGuardHold | null {
  if (state.settled.has(key)) return null;
  const replacement = state.replacements.get(key);
  return replacement !== undefined && replacement.revision > hold.revision ? replacement : hold;
}

/**
 * What this window knows about guard holds ahead of the server's inbox: holds it answered, or
 * found already ended, which stay hidden until the inbox drops them; a newer copy of a hold it
 * reloaded after a stale answer; and which holds have an answer in flight.
 */
export interface GuardHoldOverlay {
  /** Hides the hold until the inbox no longer lists it. */
  settle(key: string): void;
  /** Uses this copy until the inbox delivers one at least as new. */
  replace(key: string, hold: DestructiveGuardHold): void;
  setResolving(key: string, resolving: boolean): void;
  /** Forgets everything about holds the inbox no longer lists. */
  retain(liveKeys: ReadonlySet<string>): void;
  subscribe(listener: () => void): () => void;
  /** The current state; the same object until the next change. */
  snapshot(): GuardHoldOverlayState;
}

export function createGuardHoldOverlay(): GuardHoldOverlay {
  let state: GuardHoldOverlayState = {
    settled: new Set(),
    replacements: new Map(),
    resolving: new Set(),
  };
  const listeners = new Set<() => void>();
  const update = (next: GuardHoldOverlayState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  return {
    settle: (key) => {
      if (state.settled.has(key)) return;
      const replacements = new Map(state.replacements);
      replacements.delete(key);
      update({ ...state, settled: new Set(state.settled).add(key), replacements });
    },
    replace: (key, hold) => {
      const current = state.replacements.get(key);
      if (current !== undefined && current.revision >= hold.revision) return;
      update({ ...state, replacements: new Map(state.replacements).set(key, hold) });
    },
    setResolving: (key, value) => {
      if (state.resolving.has(key) === value) return;
      const resolving = new Set(state.resolving);
      if (value) resolving.add(key);
      else resolving.delete(key);
      update({ ...state, resolving });
    },
    retain: (liveKeys) => {
      const settled = [...state.settled].filter((key) => liveKeys.has(key));
      const replacements = [...state.replacements].filter(([key]) => liveKeys.has(key));
      if (settled.length === state.settled.size && replacements.length === state.replacements.size)
        return;
      update({ ...state, settled: new Set(settled), replacements: new Map(replacements) });
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => state,
  };
}
