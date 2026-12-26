import type { DestructiveSelection } from "./destructiveBatch.ts";

/**
 * Unsent answer drafts, one per pending request, shared by the inline composer, the dock and the
 * pop-out through a same-origin `BroadcastChannel` (window-local without one). Nothing here is
 * sent to a server: the request stays pending until a surface submits it.
 */

/** A surface that can edit a request's answer. */
export type AnswerSurface = "inline" | "dock" | "popout";

export interface AnswerDraftQuestion {
  readonly selectedOptionValues?: ReadonlyArray<string>;
  readonly customAnswer?: string;
}

interface GuardDraft {
  readonly selection?: DestructiveSelection;
  readonly note?: string;
}

interface DraftVersion {
  readonly revision: number;
  readonly writer: string;
}

// An item without members uses the null key. Keep clocks for unchecked members too,
// since their IDs disappear from the selection when the user unticks them.
type SelectionVersions = ReadonlyMap<string, ReadonlyMap<string | null, DraftVersion>>;

export interface AnswerDraftEntry extends DraftVersion {
  /** Structured-cloned across windows alongside the editing lease. Never persisted. */
  readonly guardDraft?: GuardDraft;
  readonly answers: Readonly<Record<string, AnswerDraftQuestion>>;
  readonly questionIndex: number;
  /** The surface that last claimed editing. A pop-out stays until it is explicitly docked back. */
  readonly lease: AnswerSurface;
  /** The draft key includes the hold revision. Only an explicit edit advances its field's clock. */
  readonly selectionVersions?: SelectionVersions;
  readonly noteVersion?: DraftVersion;
  readonly leaseVersion?: DraftVersion;
}

export function answerDraftKey(environmentId: string, threadId: string, requestId: string): string {
  return `${environmentId}:${threadId}:${requestId}`;
}

/** The request id inside a draft key, or null when the key is malformed. */
export function requestIdOfAnswerDraftKey(key: string): string | null {
  const parts = key.split(":");
  return parts.length >= 3 ? parts.slice(2).join(":") : null;
}

/** True when the draft holds something the user typed or chose, so losing it would cost them. */
export function answerDraftHasContent(entry: AnswerDraftEntry | undefined): boolean {
  if (entry === undefined) return false;
  return Object.values(entry.answers).some(
    (answer) =>
      (answer.customAnswer ?? "").trim().length > 0 ||
      (answer.selectedOptionValues ?? []).length > 0,
  );
}

/** Flattens a draft to plain text for copying: typed text first, chosen option values otherwise. */
export function answerDraftAsText(entry: AnswerDraftEntry | undefined): string {
  if (entry === undefined) return "";
  return Object.values(entry.answers)
    .map((answer) => {
      const typed = (answer.customAnswer ?? "").trim();
      if (typed.length > 0) return typed;
      return (answer.selectedOptionValues ?? []).join(", ");
    })
    .filter((line) => line.length > 0)
    .join("\n");
}

type AnswerDraftMessage =
  | { readonly kind: "put"; readonly key: string; readonly entry: AnswerDraftEntry }
  | { readonly kind: "delete"; readonly key: string }
  | { readonly kind: "hello"; readonly from: string }
  | {
      readonly kind: "snapshot";
      readonly to: string;
      readonly entries: Readonly<Record<string, AnswerDraftEntry>>;
    };

/** The slice of `BroadcastChannel` the store uses, so tests can supply a fake. */
export interface AnswerDraftChannel {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  close(): void;
}

const ANSWER_DRAFT_CHANNEL_NAME = "jones-attention-answer-drafts-v1";

function defaultChannelFactory(): AnswerDraftChannel | null {
  try {
    return typeof BroadcastChannel === "undefined"
      ? null
      : new BroadcastChannel(ANSWER_DRAFT_CHANNEL_NAME);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isVersion(value: unknown): value is DraftVersion {
  return (
    isRecord(value) && Number.isSafeInteger(value.revision) && typeof value.writer === "string"
  );
}

function isSelectionVersions(value: unknown): value is SelectionVersions {
  if (!(value instanceof Map)) return false;
  for (const [item, versions] of value) {
    if (typeof item !== "string" || !(versions instanceof Map)) return false;
    for (const [member, version] of versions) {
      if ((member !== null && typeof member !== "string") || !isVersion(version)) return false;
    }
  }
  return true;
}

function isEntry(value: unknown): value is AnswerDraftEntry {
  return (
    isRecord(value) &&
    isRecord(value.answers) &&
    (value.guardDraft === undefined ||
      (isRecord(value.guardDraft) &&
        (value.guardDraft.selection === undefined || value.guardDraft.selection instanceof Map) &&
        (value.guardDraft.note === undefined ||
          (typeof value.guardDraft.note === "string" && value.guardDraft.note.length <= 4000)))) &&
    (value.selectionVersions === undefined || isSelectionVersions(value.selectionVersions)) &&
    (value.noteVersion === undefined || isVersion(value.noteVersion)) &&
    (value.leaseVersion === undefined || isVersion(value.leaseVersion)) &&
    typeof value.questionIndex === "number" &&
    (value.lease === "inline" || value.lease === "dock" || value.lease === "popout") &&
    isVersion(value)
  );
}

function decodeMessage(data: unknown): AnswerDraftMessage | null {
  if (!isRecord(data)) return null;
  if (data.kind === "put" && typeof data.key === "string" && isEntry(data.entry)) {
    return { kind: "put", key: data.key, entry: data.entry };
  }
  if (data.kind === "delete" && typeof data.key === "string") {
    return { kind: "delete", key: data.key };
  }
  if (data.kind === "hello" && typeof data.from === "string") {
    return { kind: "hello", from: data.from };
  }
  if (data.kind === "snapshot" && typeof data.to === "string" && isRecord(data.entries)) {
    const entries: Record<string, AnswerDraftEntry> = {};
    for (const [key, value] of Object.entries(data.entries)) {
      if (isEntry(value)) entries[key] = value;
    }
    return { kind: "snapshot", to: data.to, entries };
  }
  return null;
}

/** Whether `incoming` should replace `current`: newer revision wins, the writer id breaks ties. */
function supersedes(incoming: DraftVersion, current: DraftVersion | undefined): boolean {
  if (current === undefined) return true;
  if (incoming.revision !== current.revision) return incoming.revision > current.revision;
  return incoming.writer > current.writer;
}

function stampSelection(
  entry: AnswerDraftEntry,
  initial: DestructiveSelection | undefined,
  selection: DestructiveSelection,
  stamp: DraftVersion,
): SelectionVersions {
  const previous = entry.guardDraft?.selection ?? initial;
  const versions = new Map(entry.selectionVersions);
  for (const [item, selected] of selection) {
    const before = previous?.get(item);
    if (before === selected) continue;
    if (typeof selected === "boolean") {
      if (selected !== (before ?? true)) versions.set(item, new Map([[null, stamp]]));
      continue;
    }
    const members = new Map(versions.get(item));
    const prior = before instanceof Set ? before : selected;
    for (const member of new Set([...prior, ...selected])) {
      if (prior.has(member) !== selected.has(member)) members.set(member, stamp);
    }
    versions.set(item, members);
  }
  return versions;
}

function mergeSelection(base: AnswerDraftEntry, other: AnswerDraftEntry): AnswerDraftEntry {
  const incoming = other.guardDraft?.selection;
  if (!incoming || !other.selectionVersions) return base;
  const current = base.guardDraft?.selection;
  if (!current) {
    return {
      ...base,
      guardDraft: { ...base.guardDraft, selection: incoming },
      selectionVersions: other.selectionVersions,
    };
  }
  const selection = new Map(current);
  const versions = new Map(base.selectionVersions);
  let changed = false;
  for (const [item, selected] of incoming) {
    const edits = other.selectionVersions.get(item);
    const existing = current.get(item);
    const prior = versions.get(item);
    if (typeof selected === "boolean") {
      const stamp = edits?.get(null);
      if (!stamp || !supersedes(stamp, prior?.get(null))) continue;
      selection.set(item, selected);
      versions.set(item, new Map([[null, stamp]]));
      changed = true;
      continue;
    }
    if (!(selected instanceof Set)) continue;
    const members = new Set<string>(existing instanceof Set ? existing : []);
    // Two initial snapshots supplied without hold defaults may disagree. An
    // unchecked member stays off until a window explicitly checks it again.
    for (const member of members) {
      if (!prior?.has(member) && !edits?.has(member) && !selected.has(member)) {
        members.delete(member);
        changed = true;
      }
    }
    const next = new Map(prior);
    for (const [member, stamp] of edits ?? []) {
      if (member === null || !supersedes(stamp, prior?.get(member))) continue;
      if (selected.has(member)) members.add(member);
      else members.delete(member);
      next.set(member, stamp);
      changed = true;
    }
    selection.set(item, members);
    versions.set(item, next);
  }
  return changed
    ? { ...base, guardDraft: { ...base.guardDraft, selection }, selectionVersions: versions }
    : base;
}

// A delayed put or hello snapshot can lose the entry tie while carrying the newest
// deselection. Keep the maximum entry clock for the next write, but merge independent edits.
function mergeEntry(current: AnswerDraftEntry | undefined, incoming: AnswerDraftEntry) {
  if (!current) return incoming;
  const [base, other] = supersedes(incoming, current) ? [incoming, current] : [current, incoming];
  let merged = mergeSelection(base, other);
  if (other.leaseVersion && supersedes(other.leaseVersion, base.leaseVersion)) {
    merged = { ...merged, lease: other.lease, leaseVersion: other.leaseVersion };
  }
  if (
    other.guardDraft?.note !== undefined &&
    other.noteVersion &&
    supersedes(other.noteVersion, base.noteVersion)
  ) {
    merged = {
      ...merged,
      guardDraft: { ...merged.guardDraft, note: other.guardDraft.note },
      noteVersion: other.noteVersion,
    };
  }
  return merged;
}

const EMPTY_ENTRY = {
  answers: {},
  questionIndex: 0,
  lease: "inline",
} as const satisfies Pick<AnswerDraftEntry, "answers" | "questionIndex" | "lease">;

/** The part of a draft its window edits and keeps, whether or not the shared copy still exists. */
export type LocalAnswerDraft = Pick<AnswerDraftEntry, "answers" | "questionIndex">;

export interface AnswerDraftStore {
  get(key: string): AnswerDraftEntry | undefined;
  /** Supply the hold defaults on first edit so untouched checkboxes don't acquire a clock. */
  setGuardDraft(key: string, draft: GuardDraft, initialSelection?: DestructiveSelection): void;
  /** Replaces one question's draft. */
  setAnswer(key: string, questionId: string, answer: AnswerDraftQuestion): void;
  /** Replaces every question's draft at once, for adopting an existing draft store's contents. */
  replaceAnswers(key: string, answers: Readonly<Record<string, AnswerDraftQuestion>>): void;
  setQuestionIndex(key: string, questionIndex: number): void;
  /**
   * Claims editing for a surface. A pop-out keeps its lease against inline and dock claims, so
   * focusing the thread behind it does not silently take the request back; pass `force` to
   * dock it back on purpose.
   */
  claimLease(key: string, surface: AnswerSurface, options?: { readonly force?: boolean }): void;
  /** Returns a pop-out lease to the thread's own surfaces. */
  dockBack(key: string): void;
  remove(key: string): void;
  /** Drops drafts whose request is no longer pending. */
  prune(liveKeys: ReadonlySet<string>): void;
  keys(): ReadonlyArray<string>;
  subscribe(listener: () => void): () => void;
  /** A monotonic counter that changes on every mutation, for `useSyncExternalStore`. */
  version(): number;
  dispose(): void;
}

export function createAnswerDraftStore(
  options: {
    readonly windowId?: string;
    readonly createChannel?: () => AnswerDraftChannel | null;
    /**
     * The window's own draft for a key. An entry can be pruned while its question is still open;
     * the next write recreates it from this, so the parts that write leaves alone are not blanked.
     */
    readonly readLocalDraft?: (key: string) => LocalAnswerDraft | undefined;
  } = {},
): AnswerDraftStore {
  // A per-window id that tells this window's broadcasts from another's; it is not a security token.
  const windowId =
    // oxlint-disable-next-line effecttsgo/global-date, effecttsgo/global-random -- a browser store's window identity, outside any Effect runtime.
    options.windowId ?? `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const entries = new Map<string, AnswerDraftEntry>();
  const listeners = new Set<() => void>();
  let version = 0;
  let disposed = false;
  const channel = (options.createChannel ?? defaultChannelFactory)();

  const emit = () => {
    version += 1;
    for (const listener of listeners) listener();
  };
  const post = (message: AnswerDraftMessage) => {
    if (channel === null || disposed) return;
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel.postMessage takes no target origin
      channel.postMessage(message);
    } catch {
      // A closed or unavailable channel leaves the store window-local.
    }
  };
  const write = (
    key: string,
    update: (entry: AnswerDraftEntry, stamp: DraftVersion) => AnswerDraftEntry,
  ) => {
    const current = entries.get(key);
    const base: AnswerDraftEntry = current ?? {
      ...EMPTY_ENTRY,
      ...options.readLocalDraft?.(key),
      revision: 0,
      writer: windowId,
    };
    const stamp = { revision: base.revision + 1, writer: windowId };
    const next = { ...update(base, stamp), ...stamp };
    entries.set(key, next);
    post({ kind: "put", key, entry: next });
    emit();
  };

  const onMessage = (event: { readonly data: unknown }) => {
    const message = decodeMessage(event.data);
    if (message === null || disposed) return;
    if (message.kind === "put") {
      const current = entries.get(message.key);
      const merged = mergeEntry(current, message.entry);
      if (merged === current) return;
      // A window that first opens the question claims it with no answers; that is not a cleared draft.
      const local =
        current === undefined && Object.keys(message.entry.answers).length === 0
          ? options.readLocalDraft?.(message.key)
          : undefined;
      entries.set(
        message.key,
        local !== undefined && Object.keys(local.answers).length > 0
          ? { ...merged, ...local }
          : merged,
      );
      emit();
      return;
    }
    if (message.kind === "delete") {
      if (entries.delete(message.key)) emit();
      return;
    }
    if (message.kind === "hello") {
      if (message.from === windowId || entries.size === 0) return;
      post({ kind: "snapshot", to: message.from, entries: Object.fromEntries(entries) });
      return;
    }
    if (message.to !== windowId) return;
    let changed = false;
    for (const [key, entry] of Object.entries(message.entries)) {
      const current = entries.get(key);
      const merged = mergeEntry(current, entry);
      if (merged === current) continue;
      entries.set(key, merged);
      changed = true;
    }
    if (changed) emit();
  };
  channel?.addEventListener("message", onMessage);
  // A window opened after drafts exist asks its peers for them.
  post({ kind: "hello", from: windowId });

  return {
    get: (key) => entries.get(key),
    setGuardDraft: (key, patch, initialSelection) =>
      write(key, (entry, stamp) => ({
        ...entry,
        guardDraft: { ...entry.guardDraft, ...patch },
        ...(patch.selection === undefined
          ? {}
          : { selectionVersions: stampSelection(entry, initialSelection, patch.selection, stamp) }),
        ...(patch.note === undefined ? {} : { noteVersion: stamp }),
      })),
    setAnswer: (key, questionId, answer) =>
      write(key, (entry) => ({ ...entry, answers: { ...entry.answers, [questionId]: answer } })),
    replaceAnswers: (key, answers) => write(key, (entry) => ({ ...entry, answers })),
    setQuestionIndex: (key, questionIndex) => {
      if (entries.get(key)?.questionIndex === questionIndex) return;
      write(key, (entry) => ({ ...entry, questionIndex }));
    },
    claimLease: (key, surface, claim) => {
      const current = entries.get(key);
      if (current?.lease === surface) return;
      if (current?.lease === "popout" && surface !== "popout" && claim?.force !== true) return;
      write(key, (entry, stamp) => ({ ...entry, lease: surface, leaseVersion: stamp }));
    },
    dockBack: (key) => {
      if (entries.get(key)?.lease !== "popout") return;
      write(key, (entry, stamp) => ({ ...entry, lease: "dock", leaseVersion: stamp }));
    },
    remove: (key) => {
      if (!entries.delete(key)) return;
      post({ kind: "delete", key });
      emit();
    },
    prune: (liveKeys) => {
      let removed = false;
      for (const key of entries.keys()) {
        if (liveKeys.has(key)) continue;
        entries.delete(key);
        post({ kind: "delete", key });
        removed = true;
      }
      if (removed) emit();
    },
    keys: () => [...entries.keys()],
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    version: () => version,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      channel?.removeEventListener("message", onMessage);
      try {
        channel?.close();
      } catch {
        // Already closed.
      }
      listeners.clear();
    },
  };
}
