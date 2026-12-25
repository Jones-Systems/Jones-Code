import { useAtomValue } from "@effect/atom-react";
import {
  ForwardCompatibleArray,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  OrchestrationMessageContext,
  type ComposerContextRecord,
} from "@t3tools/contracts/composerContext";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  mergeSavedDraftAttachments,
  readSavedDrafts,
  UnreadableSavedDraft,
} from "@t3tools/client-runtime/state/saved-drafts";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";

import {
  draftFilesAtom,
  readDraftFiles,
  restoreDraftFiles,
} from "../jones/savedDrafts/draftFiles.ts";
import { t3Platform } from "../platform/native.ts";
import { discardAttachmentFiles, SavedDraftAttachment } from "./attachmentCache.ts";
import { appAtomRegistry } from "./registry.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";

/**
 * apps/mobile's composer drafts: unsent text and the context records its mention chips name, kept
 * in a file beside the environment caches. A thread draft's files (`jones/savedDrafts/draftFiles.ts`)
 * and a new chat's picks are read and saved with it, so both reopen whole after a relaunch.
 */
const DRAFTS_FILE = "composer-drafts.json";
const SAVE_DELAY_MS = 300;

const NewChat = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  workspaceMode: Schema.NullOr(Schema.Literals(["local", "worktree"])),
  baseBranch: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.NullOr(Schema.Boolean),
  repositories: Schema.NullOr(Schema.Array(Schema.String)),
  pullRequestReference: Schema.optionalKey(Schema.String),
});

// What a new chat's composer holds only in memory: its model and permission picks and its files,
// whose copies live in the same cache directory as this file.
const NewChatPicks = Schema.Struct({
  modelSelection: Schema.optionalKey(ModelSelection),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  attachments: Schema.Array(SavedDraftAttachment),
});

export interface ComposerDraft {
  readonly newChat?: typeof NewChat.Type;
  readonly newChatFromCache?: true;
  readonly newChatPicks?: typeof NewChatPicks.Type;
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
}

const EMPTY_DRAFT: ComposerDraft = { text: "", records: [] };

const QUEUED_EDIT_MARKER = "~queued-edit~";

/** A queued message is edited in a draft of its own, so the thread's unsent draft survives it. */
export function queuedEditDraftKey(threadKey: string, runId: string): string {
  return `${threadKey}${QUEUED_EDIT_MARKER}${runId}`;
}

/** The key of the thread a draft belongs to, also for a queued message's edit. */
export function draftThreadKey(key: string): string {
  const marker = key.indexOf(QUEUED_EDIT_MARKER);
  return marker === -1 ? key : key.slice(0, marker);
}

/** Records only back mention chips inside `text`, so whitespace-only text has no live draft. */
export function isEmptyComposerDraft(draft: ComposerDraft | undefined): boolean {
  return draft === undefined || draft.text.trim() === "";
}

const SavedDraft = Schema.Struct({
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  newChat: Schema.optionalKey(NewChat),
  newChatPicks: Schema.optionalKey(NewChatPicks),
  /** A thread draft's files. A new chat's are in its picks. */
  attachments: Schema.optionalKey(Schema.Array(SavedDraftAttachment)),
});
const draftsDocument = <Draft extends Schema.Top>(draft: Draft) =>
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      drafts: Schema.Record(Schema.String, draft),
      unreadableDrafts: Schema.optionalKey(Schema.Array(UnreadableSavedDraft)),
    }),
  );
const decodeDocument = Schema.decodeUnknownOption(draftsDocument(Schema.Unknown));
const decodeDraft = Schema.decodeUnknownOption(SavedDraft);
const encodeDocument = Schema.encodeUnknownSync(draftsDocument(SavedDraft));
const decodeUnreadableFiles = Schema.decodeUnknownOption(
  Schema.Struct({
    newChatPicks: Schema.Struct({ attachments: ForwardCompatibleArray(SavedDraftAttachment) }),
  }),
);

const state = Atom.make<{
  readonly drafts: Readonly<Record<string, ComposerDraft>>;
  readonly ready: boolean;
}>({ drafts: {}, ready: false }).pipe(Atom.keepAlive, Atom.withLabel("nitro:composer-drafts"));

export const composerDraftsAtom = Atom.map(state, (value) => value.drafts);
export const composerDraftsReadyAtom = Atom.map(state, (value) => value.ready);

/** Messages that have not left yet. The file keeps them ahead of what was typed since. */
const unsentMessages = new Set<{
  readonly key: string;
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  readonly attachments: ReadonlyArray<typeof SavedDraftAttachment.Type>;
}>();

// Drafts no composer can show. They are written back as they were read.
let unreadableDrafts: ReadonlyArray<UnreadableSavedDraft> = [];
let loading: Promise<boolean> | undefined;
let writes: Promise<void> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;

function mergeNewChatPicks(
  existing: ComposerDraft["newChatPicks"],
  recovered: ComposerDraft["newChatPicks"],
): ComposerDraft["newChatPicks"] {
  if (!existing || !recovered) return existing ?? recovered;
  return {
    ...recovered,
    ...existing,
    attachments: mergeSavedDraftAttachments(existing.attachments, recovered.attachments),
  };
}

/** Resolves false when the file could not be read; the next call reads it again. */
function load(): Promise<boolean> {
  loading ??= t3Platform()
    .readCacheFile(DRAFTS_FILE)
    .then((raw) => {
      const document = raw === undefined ? undefined : decodeDocument(raw);
      const saved: Record<string, ComposerDraft> = {};
      const savedFiles = new Map<string, ReadonlyArray<typeof SavedDraftAttachment.Type>>();
      const droppedFiles: Array<typeof SavedDraftAttachment.Type> = [];
      if (document?._tag === "Some") {
        const read = readSavedDrafts(document.value, decodeDraft);
        unreadableDrafts = read.unreadableDrafts;
        for (const [key, draft] of read.drafts) {
          const records = draft.context?.records ?? [];
          const existing = saved[key];
          const newChat = existing?.newChat ?? draft.newChat;
          const newChatPicks = mergeNewChatPicks(existing?.newChatPicks, draft.newChatPicks);
          saved[key] = {
            ...(existing ? putAhead(existing, draft.text, records) : { text: draft.text, records }),
            ...(newChat ? { newChat, newChatFromCache: true } : {}),
            ...(newChatPicks ? { newChatPicks } : {}),
          };
          if (draft.attachments?.length) {
            savedFiles.set(
              key,
              mergeSavedDraftAttachments(savedFiles.get(key) ?? [], draft.attachments),
            );
          }
        }
      }
      // Edits made before the file was read win over what it holds.
      const current = appAtomRegistry.get(state).drafts;
      const drafts = { ...saved, ...current };
      // An edit of a queued message ends with the app, so the draft it left goes back to its
      // thread's composer when that is empty and is dropped otherwise.
      for (const [key, draft] of Object.entries(saved)) {
        const threadKey = draftThreadKey(key);
        if (threadKey === key) continue;
        const files = savedFiles.get(key);
        savedFiles.delete(key);
        if (key in current) {
          droppedFiles.push(...(files ?? []));
          continue;
        }
        delete drafts[key];
        // Attachment chips with no record are the queued message's own, which stay with it.
        const recordIds = new Set(draft.records.map((record) => record.contextId));
        const text = replaceComposerContextReferences(draft.text, (reference) =>
          (reference.kind === "file" || reference.kind === "image") &&
          !recordIds.has(reference.contextId)
            ? ""
            : reference.source,
        );
        if (
          isEmptyComposerDraft(drafts[threadKey]) &&
          !savedFiles.has(threadKey) &&
          readDraftFiles(threadKey).length === 0
        ) {
          drafts[threadKey] = { ...draft, text };
          if (files) savedFiles.set(threadKey, files);
        } else {
          droppedFiles.push(...(files ?? []));
        }
      }
      // Text and files arrive together, so nothing moves or saves one without the other.
      Atom.batch(() => {
        restoreDraftFiles(savedFiles);
        appAtomRegistry.set(state, { drafts, ready: true });
      });
      if (droppedFiles.length > 0) {
        scheduleSave();
        discardDraftFiles(droppedFiles);
      }
      return true;
    })
    .catch(() => {
      loading = undefined;
      return false;
    });
  return loading;
}

function save() {
  // After the read, so a save never drops drafts the file holds.
  writes = writes
    .then(load)
    .then((read) => {
      if (!read) return;
      const current = { ...appAtomRegistry.get(state).drafts };
      const files = new Map(
        Object.entries(appAtomRegistry.get(draftFilesAtom)).flatMap(([key, { attachments }]) =>
          // A new chat's are in its picks.
          current[key]?.newChat ? [] : [[key, attachments] as const],
        ),
      );
      // Newest first, because each goes on top of the one before.
      for (const { key, text, records, attachments } of [...unsentMessages].reverse()) {
        current[key] = putAhead(current[key] ?? EMPTY_DRAFT, text, records);
        files.set(key, mergeSavedDraftAttachments(attachments, files.get(key) ?? []));
      }
      for (const key of files.keys()) current[key] ??= EMPTY_DRAFT;
      const drafts = Object.fromEntries(
        Object.entries(current).flatMap(([key, draft]) =>
          isEmptyComposerDraft(draft) &&
          !draft.newChatPicks?.attachments.length &&
          !files.get(key)?.length
            ? []
            : [
                [
                  key,
                  {
                    text: draft.text,
                    ...(draft.newChat ? { newChat: draft.newChat } : {}),
                    ...(draft.newChatPicks ? { newChatPicks: draft.newChatPicks } : {}),
                    ...(files.get(key)?.length ? { attachments: files.get(key) } : {}),
                    // One draft over the limit would stop the save of all of them.
                    ...(draft.records.length > 0
                      ? {
                          context: {
                            version: 1 as const,
                            records: draft.records.slice(0, COMPOSER_CONTEXT_MAX_RECORDS),
                          },
                        }
                      : {}),
                  },
                ] as const,
              ],
        ),
      );
      return t3Platform().writeCacheFile(
        DRAFTS_FILE,
        encodeDocument({
          version: 1,
          drafts,
          ...(unreadableDrafts.length > 0 ? { unreadableDrafts } : {}),
        }),
      );
    })
    // A failed write leaves the draft in memory; the next edit writes again.
    .catch(() => undefined);
}

export function scheduleSave() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    save();
  }, SAVE_DELAY_MS);
}

/** Writes a pending save now, before the OS can suspend the app ahead of its timer. */
export function flushComposerDrafts(): Promise<void> {
  if (timer !== undefined) {
    clearTimeout(timer);
    timer = undefined;
    save();
  }
  return writes;
}

/** Deletes files that left their draft, once the saved drafts no longer name them. */
export function discardDraftFiles(files: ReadonlyArray<typeof SavedDraftAttachment.Type>): void {
  if (files.length > 0) void flushComposerDrafts().then(() => discardAttachmentFiles(files));
}

function update(key: string, transform: (draft: ComposerDraft) => ComposerDraft) {
  void load();
  const current = appAtomRegistry.get(state);
  appAtomRegistry.set(state, {
    ...current,
    drafts: { ...current.drafts, [key]: transform(current.drafts[key] ?? EMPTY_DRAFT) },
  });
  scheduleSave();
}

export function readComposerDraft(key: string): ComposerDraft {
  return appAtomRegistry.get(state).drafts[key] ?? EMPTY_DRAFT;
}

/** Resolves once the saved drafts file has been read into memory, or false when it could not be. */
export function waitForComposerDraftsLoaded(): Promise<boolean> {
  return load();
}

/** Whether the saved drafts have been read, so a composer that mounted earlier can take its own. */
export function useComposerDraftsReady(): boolean {
  void load();
  return useAtomValue(state, (value) => value.ready);
}

export function setNewChatTarget(
  target: typeof NewChat.Type,
  picks: typeof NewChatPicks.Type,
): void {
  const key = `${target.environmentId}:${target.threadId}`;
  update(key, (draft) => ({ ...draft, newChat: target, newChatPicks: picks }));
}

export function forgetNewChatTarget(key: string): void {
  const { newChat, newChatPicks } = readComposerDraft(key);
  if (newChat === undefined && newChatPicks === undefined) return;
  update(key, ({ text, records }) => ({ text, records }));
}

export function setComposerDraftText(key: string, text: string): void {
  if (readComposerDraft(key).text === text) return;
  update(key, (draft) => ({ ...draft, text }));
}

/**
 * Adds the record a mention chip names; false when the draft already holds as many records as a
 * message can carry. A record already attached is replaced, so a renamed thread sends its new title.
 */
export function addComposerDraftRecord(key: string, record: ComposerContextRecord): boolean {
  const { records } = readComposerDraft(key);
  const attached = records.some((existing) => existing.contextId === record.contextId);
  if (!attached && records.length >= COMPOSER_CONTEXT_MAX_RECORDS) return false;
  update(key, (draft) => ({
    ...draft,
    records: attached
      ? draft.records.map((existing) =>
          existing.contextId === record.contextId ? record : existing,
        )
      : [...draft.records, record],
  }));
  return true;
}

/** The records whose chips `text` still names, as the context its send carries. */
export function composerDraftContext(
  key: string,
  text: string,
): ReadonlyArray<ComposerContextRecord> {
  const named = new Set(collectComposerContextReferences(text).map((ref) => ref.contextId));
  return readComposerDraft(key).records.filter((record) => named.has(record.contextId));
}

export function clearComposerDraft(key: string): void {
  const draft = readComposerDraft(key);
  if (draft.text === "" && draft.records.length === 0) return;
  update(key, ({ text: _text, records: _records, ...newChat }) => ({ ...EMPTY_DRAFT, ...newChat }));
}

/** Keeps a sent message in the file, though its composer is clear, until the returned call. */
export function keepUnsentMessage(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
  attachments: ReadonlyArray<typeof SavedDraftAttachment.Type> = [],
): () => void {
  const message = { key, text, records, attachments };
  unsentMessages.add(message);
  scheduleSave();
  return () => {
    if (unsentMessages.delete(message)) scheduleSave();
  };
}

/** Moves `from`'s text and records over `to`'s, e.g. an edit whose queued message started. */
export function moveComposerDraft(from: string, to: string): void {
  const draft = readComposerDraft(from);
  update(to, () => draft);
  clearComposerDraft(from);
}

// A removed environment's drafts go with it, its threads' and their queued edits'.
clearWhenEnvironmentRemoved(async (environmentId) => {
  await load();
  for (const message of unsentMessages) {
    if (message.key.startsWith(`${environmentId}:`)) unsentMessages.delete(message);
  }
  const current = appAtomRegistry.get(state);
  const drafts = { ...current.drafts };
  for (const [key, draft] of Object.entries(drafts)) {
    if (!key.startsWith(`${environmentId}:`)) continue;
    // A failed outbox read can leave cached files outside the live attachment map.
    if (draft.newChatPicks) discardAttachmentFiles(draft.newChatPicks.attachments);
    delete drafts[key];
  }
  unreadableDrafts = unreadableDrafts.filter(({ key, draft }) => {
    if (!key.startsWith(`${environmentId}:`)) return true;
    const files = decodeUnreadableFiles(draft);
    if (Option.isSome(files)) discardAttachmentFiles(files.value.newChatPicks.attachments);
    return false;
  });
  appAtomRegistry.set(state, { ...current, drafts });
  scheduleSave();
});

function putAhead(
  draft: ComposerDraft,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): ComposerDraft {
  return {
    ...draft,
    text:
      text === "" || draft.text === text
        ? draft.text
        : draft.text === ""
          ? text
          : `${text}\n\n${draft.text}`,
    records: [
      ...records,
      ...draft.records.filter(
        (record) => !records.some((restored) => restored.contextId === record.contextId),
      ),
    ],
  };
}

/** Puts a failed send's text and records back ahead of any text and records added since. */
export function restoreComposerDraft(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): void {
  update(key, (draft) => putAhead(draft, text, records));
}

const freshSessionFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/** Set while `/clear` is armed: the thread's next message starts a fresh provider session. */
export function freshSessionAtom(key: string) {
  return freshSessionFamily(key);
}

export function setFreshSessionPending(key: string, pending: boolean): void {
  appAtomRegistry.set(freshSessionFamily(key), pending);
}

const keepFullHistoryFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/** apps/mobile's compact-before-send opt-out: the thread's next send keeps its full history. */
export function keepFullHistoryAtom(key: string) {
  return keepFullHistoryFamily(key);
}

export function setKeepFullHistory(key: string, keep: boolean): void {
  appAtomRegistry.set(keepFullHistoryFamily(key), keep);
}

const sentOverSuggestionFamily = Atom.family((_key: string) =>
  Atom.make<RunId | null>(null).pipe(Atom.keepAlive),
);

/**
 * The run whose suggestion showed when the thread's last message went out. The thread looks idle
 * until its new run arrives, so that run's suggestion stays hidden, also in a composer mounted
 * meanwhile.
 */
export function sentOverSuggestionAtom(key: string) {
  return sentOverSuggestionFamily(key);
}

export function setSentOverSuggestion(key: string, runId: RunId | null): void {
  appAtomRegistry.set(sentOverSuggestionFamily(key), runId);
}
