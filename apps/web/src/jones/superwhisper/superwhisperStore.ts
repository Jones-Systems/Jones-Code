import {
  getSuperwhisperTargetKey,
  type DesktopSuperwhisperBridge,
  type SuperwhisperArmStatus,
  type SuperwhisperDeliveryPayload,
  type SuperwhisperRootResolution,
  type SuperwhisperStatus,
  type SuperwhisperTarget,
} from "@t3tools/contracts";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";

type PendingAction =
  | { readonly id: symbol; readonly phase: "starting" | "cancel-requested" }
  | { readonly id: symbol; readonly phase: "cancelling"; readonly armId: string };

type ArmsById = Record<string, SuperwhisperArmStatus>;

interface SuperwhisperState {
  pendingByTarget: Record<string, PendingAction>;
  setPending(key: string, action: PendingAction): void;
  clearPending(key: string, id: symbol): void;
  supported: boolean;
  root: SuperwhisperRootResolution | null;
  armsById: ArmsById;
  armIdByTargetKey: Record<string, string>;
  refreshStatus(bridge: DesktopSuperwhisperBridge, isActive?: () => boolean): Promise<void>;
  reconcile: (() => void) | null;
  setStatus(status: SuperwhisperStatus, before?: ArmsById, snapshotStartSeq?: number): void;
  upsertArm(arm: SuperwhisperArmStatus, snapshot?: boolean): void;
  removeArm(
    armId: string,
    reason: SuperwhisperArmStatus["state"] | "missing" | "acknowledged",
  ): void;
  isDeliveryBlocked(delivery: SuperwhisperDeliveryPayload): boolean;
  reset(): void;
  resetForTests(): void;
}

const activePhases = ["armed", "bound", "stabilizing", "delivering"];
const emptyState = {
  reconcile: null,
  supported: false,
  root: null,
  armsById: {},
  armIdByTargetKey: {},
};

export const useSuperwhisperStore = create<SuperwhisperState>((set, get) => {
  // A status read or an arm request can resolve after its terminal event.
  const ended = new Set<string>();
  // A missing arm or a delivered event can precede the local acknowledgement.
  const blocked = new Set<string>();
  let eventSeq = 0;
  const lastLiveEventSeqByArmId = new Map<string, number>();
  let latestRead: symbol | undefined;
  function recordEvent(armId: string) {
    lastLiveEventSeqByArmId.set(armId, ++eventSeq);
  }

  function applyArm(arm: SuperwhisperArmStatus, source: "event" | "reply" | "status") {
    if (!activePhases.includes(arm.state)) {
      get().removeArm(arm.armId, arm.state);
      return;
    }
    if (source === "event") recordEvent(arm.armId);
    if (ended.has(arm.armId) || blocked.has(arm.armId)) return;
    if (arm.target.kind === "draft") {
      useComposerDraftStore.getState().retainDraftThread(DraftId.make(arm.target.draftId));
    }
    set((state) => {
      const key = getSuperwhisperTargetKey(arm.target);
      const currentId = state.armIdByTargetKey[key];
      const current = currentId === undefined ? undefined : state.armsById[currentId];
      // A late setup reply can trail live progress. A fresh status read can resume recording.
      if (current && source !== "event") {
        if (current.armId !== arm.armId && current.armedAt >= arm.armedAt) return state;
        if (
          source === "reply" &&
          current.armId === arm.armId &&
          activePhases.indexOf(current.state) > activePhases.indexOf(arm.state)
        )
          return state;
      }
      const armsById = { ...state.armsById, [arm.armId]: arm };
      if (currentId !== undefined && currentId !== arm.armId) delete armsById[currentId];
      return { armsById, armIdByTargetKey: { ...state.armIdByTargetKey, [key]: arm.armId } };
    });
  }

  return {
    ...emptyState,
    pendingByTarget: {},
    setPending: (key, action) =>
      set((state) => ({ pendingByTarget: { ...state.pendingByTarget, [key]: action } })),
    clearPending: (key, id) =>
      set((state) => {
        if (state.pendingByTarget[key]?.id !== id) return state;
        const pendingByTarget = { ...state.pendingByTarget };
        delete pendingByTarget[key];
        return { pendingByTarget };
      }),
    refreshStatus: async (bridge, isActive) => {
      const read = Symbol();
      latestRead = read;
      const before = get().armsById;
      const snapshotStartSeq = eventSeq;
      // Only the latest outstanding read needs to compare against intervening events.
      lastLiveEventSeqByArmId.clear();
      const status = await bridge.getStatus();
      if (latestRead === read && (!isActive || isActive())) {
        get().setStatus(status, before, snapshotStartSeq);
      }
    },
    setStatus: (
      { supported, root, activeArms },
      before = get().armsById,
      snapshotStartSeq = eventSeq,
    ) => {
      latestRead = undefined;
      const changed = (id: string) => (lastLiveEventSeqByArmId.get(id) ?? 0) > snapshotStartSeq;
      set({ supported, root });
      const activeIds = new Set(activeArms.map((arm) => arm.armId));
      for (const arm of Object.values(before)) {
        if (!activeIds.has(arm.armId) && !changed(arm.armId) && get().armsById[arm.armId] === arm) {
          get().removeArm(arm.armId, "missing");
        }
      }
      for (const arm of activeArms) {
        const { armIdByTargetKey, armsById } = get();
        const currentId = armIdByTargetKey[getSuperwhisperTargetKey(arm.target)];
        if (changed(arm.armId)) continue;
        if (
          currentId !== undefined &&
          currentId !== arm.armId &&
          (changed(currentId) || armsById[currentId] !== before[currentId])
        ) {
          continue;
        }
        applyArm(arm, "status");
      }
    },
    upsertArm: (arm, snapshot = false) => applyArm(arm, snapshot ? "reply" : "event"),
    isDeliveryBlocked: ({ armId, target }) => {
      const pending = get().pendingByTarget[getSuperwhisperTargetKey(target)];
      return (
        blocked.has(armId) ||
        pending?.phase === "cancel-requested" ||
        (pending?.phase === "cancelling" && pending.armId === armId)
      );
    },
    removeArm: (armId, reason) => {
      if (reason !== "missing" && reason !== "acknowledged") recordEvent(armId);
      ended.add(armId);
      if (
        reason === "cancelled" ||
        reason === "held" ||
        reason === "expired" ||
        reason === "acknowledged"
      ) {
        blocked.add(armId);
        if (blocked.size > 256) {
          const oldest = blocked.values().next().value;
          if (oldest !== undefined) blocked.delete(oldest);
        }
      }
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
      latestRead = undefined;
      lastLiveEventSeqByArmId.clear();
      ended.clear();
      // Arm and cancel IPCs and delivery preparation can outlive a route remount.
      set(emptyState);
    },
    resetForTests: () => {
      blocked.clear();
      get().reset();
      set({ pendingByTarget: {} });
    },
  };
});

export function getDesktopSuperwhisperBridge() {
  return typeof window !== "undefined" ? (window.desktopBridge?.superwhisper ?? null) : null;
}

export function useSuperwhisperSupported() {
  return useSuperwhisperStore((state) => state.supported);
}

type DraftPromotions = Pick<
  ReturnType<typeof useComposerDraftStore.getState>,
  "draftThreadsByThreadKey" | "promotedDraftRedirects" | "promotedRetainedDrafts"
>;

export function resolveSuperwhisperTargetKey(
  target: SuperwhisperTarget,
  { armIdByTargetKey, pendingByTarget } = useSuperwhisperStore.getState(),
  drafts: DraftPromotions | null = useComposerDraftStore.getState(),
) {
  const direct = getSuperwhisperTargetKey(target);
  if (!drafts || target.kind === "draft" || armIdByTargetKey[direct] || pendingByTarget[direct]) {
    return direct;
  }
  // Look through the few captures, not the entire history of promoted drafts.
  for (const key of [...Object.keys(armIdByTargetKey), ...Object.keys(pendingByTarget)]) {
    if (!key.startsWith("draft:")) continue;
    const id = key.slice("draft:".length);
    const ref =
      drafts.draftThreadsByThreadKey[id]?.promotedTo ??
      drafts.promotedDraftRedirects[id] ??
      drafts.promotedRetainedDrafts[id];
    if (ref?.environmentId === target.environmentId && ref.threadId === target.threadId) return key;
  }
  return direct;
}

export function useSuperwhisperCaptureForTarget(target: SuperwhisperTarget | null) {
  const drafts = useComposerDraftStore(
    useShallow((state) =>
      target?.kind === "thread"
        ? {
            draftThreadsByThreadKey: state.draftThreadsByThreadKey,
            promotedDraftRedirects: state.promotedDraftRedirects,
            promotedRetainedDrafts: state.promotedRetainedDrafts,
          }
        : null,
    ),
  );
  return useSuperwhisperStore(
    useShallow((state) => {
      const key = target === null ? null : resolveSuperwhisperTargetKey(target, state, drafts);
      const id = key === null ? undefined : state.armIdByTargetKey[key];
      return {
        arm: id === undefined ? null : (state.armsById[id] ?? null),
        pending: key === null ? undefined : state.pendingByTarget[key]?.phase,
      };
    }),
  );
}

const EMPTY_ACTIVE_DRAFT_IDS: ReadonlyArray<string> = [];

export function useActiveSuperwhisperDraftIds(): ReadonlyArray<string> {
  return useSuperwhisperStore(
    useShallow((state) => {
      const ids = new Set<string>();
      for (const key of Object.keys(state.armIdByTargetKey)) {
        if (key.startsWith("draft:")) ids.add(key.slice("draft:".length));
      }
      for (const [key, pending] of Object.entries(state.pendingByTarget)) {
        if (key.startsWith("draft:") && pending.phase === "starting") {
          ids.add(key.slice("draft:".length));
        }
      }
      return ids.size === 0 ? EMPTY_ACTIVE_DRAFT_IDS : [...ids];
    }),
  );
}

export function useSuperwhisperCaptureForDraft(draftId: DraftId) {
  const key = `draft:${draftId}`;
  return useSuperwhisperStore(
    useShallow((state) => {
      const id = state.armIdByTargetKey[key];
      return {
        arm: id === undefined ? null : (state.armsById[id] ?? null),
        pending: state.pendingByTarget[key]?.phase,
      };
    }),
  );
}
