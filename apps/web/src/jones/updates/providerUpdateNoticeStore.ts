import { useSyncExternalStore } from "react";

export type ProviderUpdatePillTone = "available" | "loading" | "success" | "warning" | "error";

export interface ProviderUpdateSidebarPillSnapshot {
  readonly key: string;
  readonly phase: "available" | "installing" | "attention" | "success";
  readonly tone: ProviderUpdatePillTone;
  readonly title: string;
  readonly description: string;
  readonly dismissible: boolean;
  readonly dismissAfterVisibleMs?: number;
}

export interface ProviderUpdateNoticeUiState {
  readonly pill: ProviderUpdateSidebarPillSnapshot | null;
  readonly detailsOpen: boolean;
}

const INITIAL_STATE: ProviderUpdateNoticeUiState = {
  pill: null,
  detailsOpen: false,
};

let state: ProviderUpdateNoticeUiState = INITIAL_STATE;
let dismissHandler: (() => void) | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) {
    listener();
  }
}

function samePill(
  left: ProviderUpdateSidebarPillSnapshot | null,
  right: ProviderUpdateSidebarPillSnapshot | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return (
    left.key === right.key &&
    left.phase === right.phase &&
    left.tone === right.tone &&
    left.title === right.title &&
    left.description === right.description &&
    left.dismissible === right.dismissible &&
    left.dismissAfterVisibleMs === right.dismissAfterVisibleMs
  );
}

export const providerUpdateNoticeUi = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshot(): ProviderUpdateNoticeUiState {
    return state;
  },
  syncPill(pill: ProviderUpdateSidebarPillSnapshot | null, onDismiss: (() => void) | null): void {
    dismissHandler = onDismiss;
    const nextDetailsOpen = pill === null ? false : state.detailsOpen;
    if (samePill(state.pill, pill) && state.detailsOpen === nextDetailsOpen) {
      return;
    }
    state = { pill, detailsOpen: nextDetailsOpen };
    emit();
  },
  openDetails(): void {
    if (state.pill === null || state.detailsOpen) return;
    state = { ...state, detailsOpen: true };
    emit();
  },
  closeDetails(): void {
    if (!state.detailsOpen) return;
    state = { ...state, detailsOpen: false };
    emit();
  },
  toggleDetails(): void {
    if (state.pill === null) return;
    state = { ...state, detailsOpen: !state.detailsOpen };
    emit();
  },
  dismissNotice(): void {
    const handler = dismissHandler;
    if (state.detailsOpen) {
      state = { ...state, detailsOpen: false };
      emit();
    }
    handler?.();
  },
  resetForTests(): void {
    dismissHandler = null;
    state = INITIAL_STATE;
    emit();
  },
};

export function useProviderUpdateNoticeUi(): ProviderUpdateNoticeUiState {
  return useSyncExternalStore(
    providerUpdateNoticeUi.subscribe,
    providerUpdateNoticeUi.getSnapshot,
    providerUpdateNoticeUi.getSnapshot,
  );
}
