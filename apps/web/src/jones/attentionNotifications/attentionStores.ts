import {
  answerDraftKey,
  createAnswerDraftStore,
  createAttentionFocusScope,
  createDismissedNotificationsStore,
  DISMISSED_NOTIFICATIONS_STORAGE_KEY,
  type AnswerDraftEntry,
  type AnswerDraftStore,
  type AnswerSurface,
  type AttentionFocusScope,
  type DismissedNotificationsStore,
  initialDestructiveSelection,
  type DestructiveBatchView,
  type DestructiveSelection,
} from "@t3tools/client-runtime/jones/attention-notifications";
import { useEffect, useId, useState, useSyncExternalStore } from "react";

import { useOwnerWindow } from "../../lib/ownerWindow";
import { mirrorGuardDrafts } from "./attentionPanelBridge";
import { readLocalAnswerDraft } from "./answerDraftBridge";

let answerDrafts: AnswerDraftStore | null = null;
let dismissed: DismissedNotificationsStore | null = null;
const focusScopes = new WeakMap<Window, AttentionFocusScope>();

/** The window's answer drafts, mirrored to the same app's other windows. */
export function getAnswerDraftStore(): AnswerDraftStore {
  if (!answerDrafts) {
    answerDrafts = createAnswerDraftStore({ readLocalDraft: readLocalAnswerDraft });
    mirrorGuardDrafts(answerDrafts);
  }
  return answerDrafts;
}

/** A real hold uses the shared window store. Standalone cards keep their own local state. */
export function useGuardDraft(batch: DestructiveBatchView, key: string | undefined) {
  const store = getAnswerDraftStore();
  const [initial, setLocal] = useState(() => ({
    selection: initialDestructiveSelection(batch.items),
    note: "",
  }));
  const saved = useSyncExternalStore(
    store.subscribe,
    () => (key === undefined ? undefined : store.get(key)?.guardDraft),
    () => undefined,
  );
  const update = (patch: Partial<typeof initial>) => {
    if (key === undefined) setLocal((current) => ({ ...current, ...patch }));
    else store.setGuardDraft(key, patch, initial.selection);
  };
  return {
    selection: saved?.selection ?? initial.selection,
    note: saved?.note ?? initial.note,
    setNote: (note: string) => update({ note }),
    setSelection: (change: (current: DestructiveSelection) => DestructiveSelection) => {
      const latest = key === undefined ? undefined : store.get(key)?.guardDraft?.selection;
      update({ selection: change(latest ?? initial.selection) });
    },
  };
}

/** Requests hidden from the notification stack; the requests themselves stay pending. */
export function getDismissedNotificationsStore(): DismissedNotificationsStore {
  return (dismissed ??= createDismissedNotificationsStore({
    listenForExternalChanges: (onChange) => {
      const listener = (event: StorageEvent) => {
        if (event.key === null || event.key === DISMISSED_NOTIFICATIONS_STORAGE_KEY) onChange();
      };
      window.addEventListener("storage", listener);
      return () => window.removeEventListener("storage", listener);
    },
  }));
}

export function getAttentionFocusScope(view: Window = window): AttentionFocusScope {
  let scope = focusScopes.get(view);
  if (!scope) {
    scope = createAttentionFocusScope();
    focusScopes.set(view, scope);
  }
  return scope;
}

/** Requests this window submitted an answer to, so their resolution is not reported as remote. */
const answeredLocally = new Set<string>();

export function markAnsweredLocally(key: string): void {
  answeredLocally.add(key);
}

export function wasAnsweredLocally(key: string): boolean {
  return answeredLocally.has(key);
}

export function useAnswerDraftEntry(
  environmentId: string,
  threadId: string,
  requestId: string,
): AnswerDraftEntry | undefined {
  const store = getAnswerDraftStore();
  const key = answerDraftKey(environmentId, threadId, requestId);
  return useSyncExternalStore(
    store.subscribe,
    () => store.get(key),
    () => undefined,
  );
}

const NO_DISMISSED_KEYS: ReadonlySet<string> = new Set();
let dismissedSnapshot: {
  readonly store: unknown;
  readonly version: number;
  readonly keys: ReadonlySet<string>;
} | null = null;

/** The hidden keys, rebuilt only when the store reports a change so the snapshot stays stable. */
function readDismissedKeys(): ReadonlySet<string> {
  const store = getDismissedNotificationsStore();
  const version = store.version();
  if (
    dismissedSnapshot === null ||
    dismissedSnapshot.store !== store ||
    dismissedSnapshot.version !== version
  ) {
    dismissedSnapshot = { store, version, keys: store.keys() };
  }
  return dismissedSnapshot.keys;
}

const NO_DRAFTS: ReadonlyMap<string, AnswerDraftEntry> = new Map();
let draftsSnapshot: {
  readonly store: unknown;
  readonly version: number;
  readonly drafts: ReadonlyMap<string, AnswerDraftEntry>;
} | null = null;

/** Every draft by key, rebuilt only when the store changes so the snapshot stays stable. */
export function readDrafts(): ReadonlyMap<string, AnswerDraftEntry> {
  const store = getAnswerDraftStore();
  const version = store.version();
  if (
    draftsSnapshot === null ||
    draftsSnapshot.store !== store ||
    draftsSnapshot.version !== version
  ) {
    const drafts = new Map<string, AnswerDraftEntry>();
    for (const key of store.keys()) {
      const entry = store.get(key);
      if (entry !== undefined) drafts.set(key, entry);
    }
    draftsSnapshot = { store, version, drafts };
  }
  return draftsSnapshot.drafts;
}

/** Every answer draft by draft key, including which surface holds each one's editing lease. */
export function useAnswerDrafts(): ReadonlyMap<string, AnswerDraftEntry> {
  return useSyncExternalStore(getAnswerDraftStore().subscribe, readDrafts, () => NO_DRAFTS);
}

/** Keys of requests the user hid from the stack. */
export function useDismissedNotificationKeys(): ReadonlySet<string> {
  return useSyncExternalStore(
    getDismissedNotificationsStore().subscribe,
    readDismissedKeys,
    () => NO_DISMISSED_KEYS,
  );
}

/**
 * Registers a question panel with the window's shortcut arbiter. Only the panel the user last
 * focused or pointed at (the inline one until they touch another) handles the `1`–`9` shortcuts.
 */
export function useAttentionShortcutScope(surface: AnswerSurface) {
  const id = useId();
  const scope = getAttentionFocusScope(useOwnerWindow());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this panel with the window's shortcut arbiter for its mounted lifetime
  useEffect(() => scope.register(id, surface), [id, scope, surface]);
  // Subscribe to this panel's ownership itself rather than a change counter: the compiler derives
  // a value's inputs from its body, so a counter that is only a dependency would be dropped.
  const shortcutsEnabled = useSyncExternalStore(
    scope.subscribe,
    () => scope.owns(id),
    () => false,
  );
  const onActivate = () => scope.activate(id);
  const onDeactivate = (event: {
    readonly currentTarget: Element;
    readonly relatedTarget: EventTarget | null;
  }) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) {
      return;
    }
    scope.deactivate(id);
  };
  return {
    shortcutsEnabled,
    /** Spread on the panel's container. */
    scopeProps: {
      onFocusCapture: onActivate,
      onPointerDownCapture: onActivate,
      onBlurCapture: onDeactivate,
    },
  };
}
