import { create } from "zustand";

import type { PersonalStatusFilter } from "../workstreams/personalStatusFilter";
import type { PopoutSlotName } from "./popoutSlots";
import { GUTTER_BASELINE_FILTER } from "./workstreamGutterModel";

/**
 * The status filter each Workstream gutter applies to its own rows. It belongs to the slot and the
 * Workstream in it, and is kept in memory: the main sidebar's per-Workstream and shared filters are
 * never read or written from a gutter, so filtering a gutter never changes what the sidebar lists.
 * It outlives the pane's mount, so a right panel covering the gutter and leaving again keeps it.
 */
interface WorkstreamGutterFilterState {
  readonly bySlot: Readonly<
    Record<
      PopoutSlotName,
      { readonly workstreamId: string; readonly filter: PersonalStatusFilter } | null
    >
  >;
}

const useWorkstreamGutterFilterStore = create<WorkstreamGutterFilterState>(() => ({
  bySlot: { left: null, right: null },
}));

export function setWorkstreamGutterFilter(
  slot: PopoutSlotName,
  workstreamId: string,
  filter: PersonalStatusFilter | null,
): void {
  useWorkstreamGutterFilterStore.setState((state) => {
    const next =
      filter === null || filter === GUTTER_BASELINE_FILTER ? null : { workstreamId, filter };
    const current = state.bySlot[slot];
    if (current?.workstreamId === next?.workstreamId && current?.filter === next?.filter) {
      return state;
    }
    return { bySlot: { ...state.bySlot, [slot]: next } };
  });
}

export function useWorkstreamGutterFilter(slot: PopoutSlotName, workstreamId: string) {
  const stored = useWorkstreamGutterFilterStore((state) => state.bySlot[slot]);
  const filter = stored?.workstreamId === workstreamId ? stored.filter : GUTTER_BASELINE_FILTER;
  return {
    filter,
    setFilter: (next: PersonalStatusFilter | null) =>
      setWorkstreamGutterFilter(slot, workstreamId, next),
  };
}
