import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

import { useRightPanelStore } from "../../rightPanelStore";

interface ThreadChecklistSelectionState {
  /** Checklist shown in the side panel, by scoped thread key. Absent means the primary checklist. */
  readonly selectedByThread: Readonly<Record<string, string>>;
  readonly select: (threadRef: ScopedThreadRef, checklistId: string | null) => void;
}

export const useThreadChecklistSelectionStore = create<ThreadChecklistSelectionState>()((set) => ({
  selectedByThread: {},
  select: (threadRef, checklistId) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const next = { ...state.selectedByThread };
      if (checklistId === null) delete next[key];
      else next[key] = checklistId;
      return { selectedByThread: next };
    }),
}));

export function useSelectedThreadChecklistId(threadRef: ScopedThreadRef | null): string | null {
  return useThreadChecklistSelectionStore((state) =>
    threadRef === null ? null : (state.selectedByThread[scopedThreadKey(threadRef)] ?? null),
  );
}

/** Shows `checklistId` in the thread's side panel, opening the Checklist surface. */
export function openThreadChecklistInSidePanel(threadRef: ScopedThreadRef, checklistId: string) {
  useThreadChecklistSelectionStore.getState().select(threadRef, checklistId);
  useRightPanelStore.getState().open(threadRef, "checklist");
}
