/**
 * Decides which question panel in a window answers the `1`–`9` shortcuts, so two visible panels
 * never both take one keypress. The panel last focused or pointed at owns them; until then the
 * inline panel, then the side panel, then the dock.
 */

export type FocusSurface = "inline" | "dock" | "panel";

const FALLBACK_PRIORITY: Record<FocusSurface, number> = { inline: 0, panel: 1, dock: 2 };

export interface AttentionFocusScope {
  /** Registers a panel; the returned function unregisters it. */
  register(id: string, surface: FocusSurface): () => void;
  /** The user focused or pointed at this panel. */
  activate(id: string): void;
  /** The user left this panel. Ownership falls back to the default order. */
  deactivate(id: string): void;
  /** Whether this panel should handle option shortcuts. */
  owns(id: string): boolean;
  subscribe(listener: () => void): () => void;
  /** A counter that changes whenever any panel's ownership may have changed. */
  version(): number;
}

export function createAttentionFocusScope(): AttentionFocusScope {
  const panels = new Map<string, { readonly surface: FocusSurface; readonly order: number }>();
  const listeners = new Set<() => void>();
  let activeId: string | null = null;
  let order = 0;
  let version = 0;
  const emit = () => {
    version += 1;
    for (const listener of listeners) listener();
  };
  const owner = (): string | null => {
    if (activeId !== null && panels.has(activeId)) return activeId;
    let best: [string, { readonly surface: FocusSurface; readonly order: number }] | null = null;
    for (const entry of panels) {
      if (
        best === null ||
        FALLBACK_PRIORITY[entry[1].surface] < FALLBACK_PRIORITY[best[1].surface] ||
        (entry[1].surface === best[1].surface && entry[1].order < best[1].order)
      ) {
        best = entry;
      }
    }
    return best?.[0] ?? null;
  };
  return {
    register: (id, surface) => {
      panels.set(id, { surface, order: (order += 1) });
      emit();
      return () => {
        if (!panels.delete(id)) return;
        if (activeId === id) activeId = null;
        emit();
      };
    },
    activate: (id) => {
      if (activeId === id || !panels.has(id)) return;
      activeId = id;
      emit();
    },
    deactivate: (id) => {
      if (activeId !== id) return;
      activeId = null;
      emit();
    },
    owns: (id) => owner() === id,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    version: () => version,
  };
}
