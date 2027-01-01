import {
  getSuperwhisperTargetKey,
  isSuperwhisperKeyInThread,
  type DesktopSuperwhisperBridge,
  type SuperwhisperArmStatus,
  type SuperwhisperDeliveryPayload,
  type SuperwhisperRootResolution,
  type SuperwhisperStatus,
  type SuperwhisperTarget,
} from "@t3tools/contracts/jones/superwhisper";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import {
  DraftId,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import {
  removeCaptureRecord,
  resetCaptureRecordsForTests,
  startCaptureRecord,
} from "./captureRecords";
import { resetComposerCursorsForTests } from "./composerCursor";
import {
  bindQuestionMarks,
  pruneQuestionMarks,
  removeQuestionMarks,
  resetQuestionMarksForTests,
} from "./questionMarks";

type PendingAction =
  | { readonly id: symbol; readonly phase: "starting" | "cancel-requested" }
  | { readonly id: symbol; readonly phase: "cancelling"; readonly armId: string };

type ArmsById = Record<string, SuperwhisperArmStatus>;

interface SuperwhisperAutoSendRecord {
  readonly folderId: string;
  readonly deliveryId: string;
  readonly sentAt: string;
}

interface PersistedAutoSendLedger {
  readonly version: 1;
  readonly lastAutoSent: SuperwhisperAutoSendRecord | null;
  readonly folders: ReadonlyArray<SuperwhisperAutoSendRecord>;
}

const LAST_AUTO_SEND_STORAGE_KEY = "jones.superwhisper.lastAutoSend.v1";
const MAX_AUTO_SENT_FOLDERS = 64;

function parseAutoSendRecord(value: unknown): SuperwhisperAutoSendRecord | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.folderId !== "string" ||
    candidate.folderId.length === 0 ||
    typeof candidate.deliveryId !== "string" ||
    candidate.deliveryId.length === 0 ||
    typeof candidate.sentAt !== "string" ||
    candidate.sentAt.length === 0
  ) {
    return null;
  }
  return {
    folderId: candidate.folderId,
    deliveryId: candidate.deliveryId,
    sentAt: candidate.sentAt,
  };
}

function getAutoSendStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  if (typeof globalThis.localStorage === "undefined") return null;
  const storage = globalThis.localStorage;
  if (
    typeof storage.getItem !== "function" ||
    typeof storage.setItem !== "function" ||
    typeof storage.removeItem !== "function"
  ) {
    return null;
  }
  return storage;
}

function readPersistedAutoSendLedger(): {
  folders: Map<string, SuperwhisperAutoSendRecord>;
  lastAutoSent: SuperwhisperAutoSendRecord | null;
} {
  const folders = new Map<string, SuperwhisperAutoSendRecord>();
  let lastAutoSent: SuperwhisperAutoSendRecord | null = null;
  const storage = getAutoSendStorage();
  if (storage === null) return { folders, lastAutoSent };
  try {
    const raw = storage.getItem(LAST_AUTO_SEND_STORAGE_KEY);
    if (!raw) return { folders, lastAutoSent };
    const parsed = JSON.parse(raw) as Partial<PersistedAutoSendLedger> | null;
    if (!parsed || parsed.version !== 1) return { folders, lastAutoSent };
    if (Array.isArray(parsed.folders)) {
      for (const item of parsed.folders) {
        const record = parseAutoSendRecord(item);
        if (!record) continue;
        folders.delete(record.folderId);
        folders.set(record.folderId, record);
      }
      while (folders.size > MAX_AUTO_SENT_FOLDERS) {
        const oldest = folders.keys().next().value;
        if (oldest === undefined) break;
        folders.delete(oldest);
      }
    }
    const persistedLast = parseAutoSendRecord(parsed.lastAutoSent);
    if (persistedLast) {
      lastAutoSent = persistedLast;
      if (!folders.has(persistedLast.folderId)) {
        folders.set(persistedLast.folderId, persistedLast);
      }
    }
  } catch {
    // Ignore storage read failures or malformed payloads.
  }
  return { folders, lastAutoSent };
}

function writePersistedAutoSendLedger(
  folders: Map<string, SuperwhisperAutoSendRecord>,
  lastAutoSent: SuperwhisperAutoSendRecord | null,
) {
  const storage = getAutoSendStorage();
  if (storage === null) return;
  try {
    const payload: PersistedAutoSendLedger = {
      version: 1,
      lastAutoSent,
      folders: [...folders.values()],
    };
    storage.setItem(LAST_AUTO_SEND_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

interface SuperwhisperState {
  pendingByTarget: Record<string, PendingAction>;
  setPending(key: string, action: PendingAction): void;
  clearPending(key: string, id: symbol): void;
  supported: boolean;
  /** The desktop can record for a question; an older one cannot. */
  questionTargets: boolean;
  root: SuperwhisperRootResolution | null;
  armsById: ArmsById;
  armIdByTargetKey: Record<string, string>;
  lastAutoSentRecording: SuperwhisperAutoSendRecord | null;
  /** Resolves to false when a later read replaced this one. */
  refreshStatus(bridge: DesktopSuperwhisperBridge, isActive?: () => boolean): Promise<boolean>;
  reconcile: (() => void) | null;
  setStatus(status: SuperwhisperStatus, before?: ArmsById, snapshotStartSeq?: number): void;
  upsertArm(arm: SuperwhisperArmStatus, snapshot?: boolean): void;
  removeArm(
    armId: string,
    reason: SuperwhisperArmStatus["state"] | "missing" | "acknowledged",
  ): void;
  isDeliveryBlocked(delivery: SuperwhisperDeliveryPayload): boolean;
  recordAutoSentFolder(folderId: string, deliveryId: string, sentAt?: string): void;
  isDuplicateAutoSentFolder(folderId: string, deliveryId: string): boolean;
  /** This exact delivery was already used, so it is a replay. */
  isRecordedAutoSentDelivery(folderId: string, deliveryId: string): boolean;
  reset(): void;
  resetForTests(): void;
}

const activePhases = ["armed", "bound", "stabilizing", "delivering"];
const emptyState = {
  reconcile: null,
  supported: false,
  questionTargets: false,
  root: null,
  armsById: {},
  armIdByTargetKey: {},
};

export const useSuperwhisperStore = create<SuperwhisperState>((set, get) => {
  // A status read or an arm request can resolve after its terminal event.
  const ended = new Set<string>();
  // A missing arm or a delivered event can precede the local acknowledgement.
  const blocked = new Set<string>();
  const initialLedger = readPersistedAutoSendLedger();
  let autoSentByFolder = initialLedger.folders;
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
      if (currentId !== undefined && currentId !== arm.armId) {
        delete armsById[currentId];
        removeCaptureRecord(currentId);
      }
      return { armsById, armIdByTargetKey: { ...state.armIdByTargetKey, [key]: arm.armId } };
    });
    const key = getSuperwhisperTargetKey(arm.target);
    if (get().armIdByTargetKey[key] === arm.armId) {
      bindQuestionMarks(key, arm.armId);
      startCaptureRecord(arm);
    }
  }

  return {
    ...emptyState,
    pendingByTarget: {},
    lastAutoSentRecording: initialLedger.lastAutoSent,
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
      if (latestRead !== read || (isActive && !isActive())) return false;
      get().setStatus(status, before, snapshotStartSeq);
      return true;
    },
    setStatus: (
      { supported, root, activeArms, questionTargets = false },
      before = get().armsById,
      snapshotStartSeq = eventSeq,
    ) => {
      latestRead = undefined;
      const changed = (id: string) => (lastLiveEventSeqByArmId.get(id) ?? 0) > snapshotStartSeq;
      set({ supported, questionTargets, root });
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
      const { armsById, pendingByTarget } = get();
      pruneQuestionMarks(new Set(Object.keys(armsById)), (key) => key in pendingByTarget);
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
    recordAutoSentFolder: (folderId, deliveryId, sentAt = new Date().toISOString()) => {
      if (!folderId) return;
      const existing = autoSentByFolder.get(folderId);
      const record: SuperwhisperAutoSendRecord =
        existing?.deliveryId === deliveryId ? existing : { folderId, deliveryId, sentAt };
      autoSentByFolder.delete(folderId);
      autoSentByFolder.set(folderId, record);
      while (autoSentByFolder.size > MAX_AUTO_SENT_FOLDERS) {
        const oldest = autoSentByFolder.keys().next().value;
        if (oldest === undefined) break;
        autoSentByFolder.delete(oldest);
      }
      writePersistedAutoSendLedger(autoSentByFolder, record);
      set({ lastAutoSentRecording: record });
    },
    isDuplicateAutoSentFolder: (folderId, deliveryId) => {
      if (!folderId) return false;
      if (autoSentByFolder.size === 0 && get().lastAutoSentRecording === null) {
        const hydrated = readPersistedAutoSendLedger();
        if (hydrated.folders.size > 0 || hydrated.lastAutoSent !== null) {
          autoSentByFolder = hydrated.folders;
          set({ lastAutoSentRecording: hydrated.lastAutoSent });
        }
      }
      const existing = autoSentByFolder.get(folderId);
      if (existing !== undefined && existing.deliveryId !== deliveryId) return true;
      const last = get().lastAutoSentRecording;
      return last !== null && last.folderId === folderId && last.deliveryId !== deliveryId;
    },
    isRecordedAutoSentDelivery: (folderId, deliveryId) =>
      autoSentByFolder.get(folderId)?.deliveryId === deliveryId,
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
      removeQuestionMarks(armId);
      // A desktop that is quitting already reports no captures. The next start tells about it.
      if (reason !== "missing") removeCaptureRecord(armId);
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
      autoSentByFolder.clear();
      const storage = getAutoSendStorage();
      if (storage !== null) {
        try {
          storage.removeItem(LAST_AUTO_SEND_STORAGE_KEY);
        } catch {
          // Ignore storage removal errors in restricted environments.
        }
      }
      resetQuestionMarksForTests();
      resetCaptureRecordsForTests();
      resetComposerCursorsForTests();
      get().reset();
      set({ pendingByTarget: {}, lastAutoSentRecording: null });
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
  if (!drafts || target.kind !== "thread" || armIdByTargetKey[direct] || pendingByTarget[direct]) {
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

/** A tab owns both its message recording and any pending question captures. */
export function hasSuperwhisperCapture(target: ComposerThreadTarget): boolean {
  const capture: SuperwhisperTarget =
    typeof target === "string" ? { kind: "draft", draftId: target } : { kind: "thread", ...target };
  const state = useSuperwhisperStore.getState();
  const key = resolveSuperwhisperTargetKey(capture, state);
  return [state.armIdByTargetKey, state.pendingByTarget].some((entries) =>
    Object.keys(entries).some(
      (candidate) => candidate === key || isSuperwhisperKeyInThread(candidate, capture),
    ),
  );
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
