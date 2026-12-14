import {
  getSuperwhisperTargetKey,
  type SuperwhisperArmStatus,
  type SuperwhisperRootResolution,
  type SuperwhisperStatus,
  type SuperwhisperTarget,
} from "@t3tools/contracts";
import { create } from "zustand";
import type { DraftId } from "../../composerDraftStore";

interface PendingAction {
  readonly id: symbol;
  readonly phase: "starting" | "cancel-requested" | "cancelling";
}

interface SuperwhisperState {
  pendingByTarget: Record<string, PendingAction>;
  setPending(key: string, action: PendingAction): void;
  clearPending(key: string, id: symbol): void;
  supported: boolean;
  root: SuperwhisperRootResolution | null;
  armsById: Record<string, SuperwhisperArmStatus>;
  armIdByTargetKey: Record<string, string>;
  setStatus(status: SuperwhisperStatus): void;
  upsertArm(arm: SuperwhisperArmStatus, snapshot?: boolean): void;
  removeArm(armId: string): void;
  reset(): void;
}

const activePhases = new Set(["armed", "bound", "stabilizing", "delivering"]);
const emptyState = {
  pendingByTarget: {},
  supported: false,
  root: null,
  armsById: {},
  armIdByTargetKey: {},
};

export const useSuperwhisperStore = create<SuperwhisperState>((set, get) => {
  // A status read or an arm request can resolve after its terminal event.
  const ended = new Set<string>();
  return {
    ...emptyState,
    setPending: (key, action) =>
      set((state) => ({ pendingByTarget: { ...state.pendingByTarget, [key]: action } })),
    clearPending: (key, id) =>
      set((state) => {
        if (state.pendingByTarget[key]?.id !== id) return state;
        const pendingByTarget = { ...state.pendingByTarget };
        delete pendingByTarget[key];
        return { pendingByTarget };
      }),
    setStatus: ({ supported, root, activeArms }) => {
      set({ supported, root });
      for (const arm of activeArms) get().upsertArm(arm, true);
    },
    upsertArm: (arm, snapshot = false) => {
      if (ended.has(arm.armId)) return;
      if (!activePhases.has(arm.state)) {
        get().removeArm(arm.armId);
        return;
      }
      set((state) => {
        const key = getSuperwhisperTargetKey(arm.target);
        const currentId = state.armIdByTargetKey[key];
        const current = currentId === undefined ? undefined : state.armsById[currentId];
        if (current && snapshot && current.armedAt >= arm.armedAt) {
          return state;
        }
        const armsById = { ...state.armsById, [arm.armId]: arm };
        if (currentId !== undefined && currentId !== arm.armId) delete armsById[currentId];
        return { armsById, armIdByTargetKey: { ...state.armIdByTargetKey, [key]: arm.armId } };
      });
    },
    removeArm: (armId) => {
      ended.add(armId);
      set((state) => {
        const arm = state.armsById[armId];
        if (!arm) return state;
        const armsById = { ...state.armsById };
        const armIdByTargetKey = { ...state.armIdByTargetKey };
        delete armsById[armId];
        delete armIdByTargetKey[getSuperwhisperTargetKey(arm.target)];
        return { armsById, armIdByTargetKey };
      });
    },
    reset: () => {
      ended.clear();
      set(emptyState);
    },
  };
});

export function getDesktopSuperwhisperBridge() {
  return typeof window !== "undefined" ? (window.desktopBridge?.superwhisper ?? null) : null;
}

export function useSuperwhisperSupported() {
  return useSuperwhisperStore((state) => state.supported);
}

export function useSuperwhisperArmForTarget(target: SuperwhisperTarget | null) {
  const key = target === null ? null : getSuperwhisperTargetKey(target);
  return useSuperwhisperStore((state) => {
    const armId = key === null ? undefined : state.armIdByTargetKey[key];
    return armId === undefined ? null : (state.armsById[armId] ?? null);
  });
}

export function useSuperwhisperArmForDraft(draftId: DraftId) {
  return useSuperwhisperArmForTarget({ kind: "draft", draftId });
}
