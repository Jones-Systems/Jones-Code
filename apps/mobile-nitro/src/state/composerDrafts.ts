import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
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
import { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { LastPictureNumberFields } from "@t3tools/contracts/jones/pictureNumbers";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  createDraftSaveReporter,
  mergeSavedDraftAttachments,
  readSavedDrafts,
  UnreadableSavedDraft,
} from "@t3tools/client-runtime/state/saved-drafts";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { msg } from "gt-i18n";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";

import {
  draftFilesAtom,
  dropDraftFiles,
  readDraftFiles,
  restoreDraftFiles,
  sendingFiles,
  savedThreadFiles,
} from "../jones/savedDrafts/draftFiles.ts";
import { m } from "../i18n/messages.ts";
import { numberSavedDrafts } from "../jones/pictureNumbers/savedPictureNumbers.ts";
import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { t3Platform } from "../platform/native.ts";
import {
  discardAttachmentFiles,
  keepAttachmentFiles,
  SavedDraftAttachment,
} from "./attachmentCache.ts";
import { appAtomRegistry } from "./registry.ts";
import { dropCarriedReviewComments, flushReviewComments } from "./reviewComments.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { readSavedComputers } from "../connection/storage.ts";

/**
 * Unsent text, records and files are saved together in Documents. Existing threads use
 * the shared draft file map and new chats keep their files with their picks.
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
  group: Schema.optionalKey(ThreadGroup),
});

// What a new chat's composer holds only in memory: its model and permission picks and its files,
// whose copies leave the cache directory once the draft is saved.
const NewChatPicks = Schema.Struct({
  modelSelection: Schema.optionalKey(ModelSelection),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  attachments: Schema.Array(SavedDraftAttachment),
});

/** A send of the draft that no server has answered (`jones/savedDrafts/sendKeptMessage.ts`). */
const UnansweredSend = Schema.Struct({ id: Schema.String, content: Schema.String });
export type UnansweredSend = typeof UnansweredSend.Type;
// An existing thread's unsent files. A new chat's are saved with its picks.
const DraftFiles = Schema.Struct({
  environmentId: EnvironmentId,
  attachments: Schema.Array(SavedDraftAttachment),
});

export interface ComposerDraft {
  readonly files?: typeof DraftFiles.Type;
  readonly newChat?: typeof NewChat.Type;
  readonly newChatFromCache?: true;
  readonly newChatPicks?: typeof NewChatPicks.Type;
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  /** The highest number given to a picture of this draft, including removed ones. */
  readonly lastPictureNumber?: number | undefined;
  /** Kept until the draft changes, because an edited draft is another message. */
  readonly unanswered?: UnansweredSend;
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
  ...LastPictureNumberFields,
  files: Schema.optionalKey(DraftFiles),
  newChat: Schema.optionalKey(NewChat),
  newChatPicks: Schema.optionalKey(NewChatPicks),
  /** A thread draft's files. A new chat's are in its picks. */
  attachments: Schema.optionalKey(Schema.Array(SavedDraftAttachment)),
  unanswered: Schema.optionalKey(UnansweredSend),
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
const UnreadableFiles = Schema.Struct({
  attachments: Schema.optionalKey(ForwardCompatibleArray(SavedDraftAttachment)),
});
const decodeUnreadableFiles = Schema.decodeUnknownOption(
  Schema.Struct({
    ...UnreadableFiles.fields,
    newChatPicks: Schema.optionalKey(UnreadableFiles),
    files: Schema.optionalKey(UnreadableFiles),
  }),
);

function unreadableFiles(draft: unknown) {
  const read = Option.getOrUndefined(decodeUnreadableFiles(draft));
  return [
    ...(read?.attachments ?? []),
    ...(read?.files?.attachments ?? []),
    ...(read?.newChatPicks?.attachments ?? []),
  ];
}

const state = Atom.make<{
  readonly drafts: Readonly<Record<string, ComposerDraft>>;
  readonly ready: boolean;
}>({ drafts: {}, ready: false }).pipe(Atom.keepAlive, Atom.withLabel("nitro:composer-drafts"));

export const composerDraftsAtom = Atom.map(state, (value) => value.drafts);
export const composerDraftsReadyAtom = Atom.map(state, (value) => value.ready);

type DraftFile = typeof SavedDraftAttachment.Type;

/** Messages no server has answered yet. The file keeps them ahead of what was typed since. */
const unsentMessages = new Set<{
  readonly key: string;
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  readonly attachments: ReadonlyArray<DraftFile>;
  readonly unanswered: UnansweredSend | undefined;
  readonly lastPictureNumber: number | undefined;
}>();

/** Files that left a draft, by path, until a save deletes them. */
const discarded = new Map<string, DraftFile>();

// Drafts no composer can show. They are written back as they were read.
let unreadableDrafts: ReadonlyArray<UnreadableSavedDraft> = [];
let loading: Promise<boolean> | undefined;
/** Whether the last save reached the disk, once it ends. */
let writes: Promise<boolean> = Promise.resolve(true);
let timer: ReturnType<typeof setTimeout> | undefined;
/** Whether the last save failed, so the next flush saves again without an edit. */
let unsaved = false;
let generation = 0;
const makeDraftSaveReporter = () =>
  createDraftSaveReporter(() => {
    void import("../ui/uikit.ts").then(({ showAlert }) =>
      showAlert(
        m(msg("Draft not saved")),
        m(msg("Storage may be full. Copy your text before you close T3 Code.")),
      ),
    );
  });
let reportDraftSave = makeDraftSaveReporter();

/** Resets module-level draft persistence state to simulate a fresh app launch in tests. */
export function resetComposerDraftsForTest(): void {
  generation += 1;
  clearTimeout(timer);
  timer = undefined;
  unsentMessages.clear();
  discarded.clear();
  unreadableDrafts = [];
  loading = undefined;
  writes = Promise.resolve(true);
  unsaved = false;
  reportDraftSave = makeDraftSaveReporter();
  appAtomRegistry.set(state, { drafts: {}, ready: false });
}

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

/** Drops the drafts `isGone` names, also those no composer can show. The next save deletes their files. */
function dropDrafts(isGone: (key: string) => boolean): boolean {
  const files: DraftFile[] = [];
  let dropped = false;
  unreadableDrafts = unreadableDrafts.filter(({ key, draft }) => {
    if (!isGone(key)) return true;
    files.push(...unreadableFiles(draft));
    dropped = true;
    return false;
  });
  for (const message of unsentMessages) {
    if (!isGone(message.key)) continue;
    files.push(...message.attachments);
    unsentMessages.delete(message);
    dropped = true;
  }
  const current = appAtomRegistry.get(state);
  const drafts = { ...current.drafts };
  for (const [key, draft] of Object.entries(drafts)) {
    if (!isGone(key)) continue;
    // A failed outbox read can leave cached files outside the live attachment map.
    files.push(...(draft.newChatPicks?.attachments ?? []));
    delete drafts[key];
    dropped = true;
  }
  const live = dropDraftFiles(isGone);
  files.push(...live);
  if (!dropped && live.length === 0) return false;
  appAtomRegistry.set(state, { ...current, drafts });
  for (const file of files) discarded.set(file.path, file);
  return true;
}

/**
 * Only a paired computer has drafts. This runs when they are read and before each save, so neither
 * an app closed during a removal nor work that ends after one brings a draft back.
 */
function dropRemovedComputers(): boolean {
  const paired = readSavedComputers();
  if (paired === null) return false;
  return dropDrafts((key) => ![...paired].some((id) => key.startsWith(`${id}:`)));
}

/** Resolves false when the file could not be read; the next call reads it again. */
function load(): Promise<boolean> {
  const launch = generation;
  loading ??= readDocumentFileMovedFromCache(t3Platform(), DRAFTS_FILE)
    .then(async (raw) => {
      if (launch !== generation) return false;
      const document = raw === undefined ? undefined : decodeDocument(raw);
      if (document?._tag === "None") throw new Error("Unreadable drafts document");
      const saved: Record<string, ComposerDraft> = {};
      const savedFiles = new Map<string, ReadonlyArray<DraftFile>>();
      const droppedFiles: DraftFile[] = [];
      if (document?._tag === "Some") {
        const read = readSavedDrafts(document.value, decodeDraft);
        unreadableDrafts = read.unreadableDrafts;
        for (const [key, draft] of read.drafts) {
          const records = draft.context?.records ?? [];
          const existing = saved[key];
          const newChat = existing?.newChat ?? draft.newChat;
          const attachments = mergeSavedDraftAttachments(
            draft.attachments ?? [],
            draft.files?.attachments ?? [],
          );
          const newChatPicks = mergeNewChatPicks(existing?.newChatPicks, draft.newChatPicks);
          const { lastPictureNumber } = draft;
          saved[key] = {
            ...(existing
              ? putAhead(existing, draft.text, records, undefined, lastPictureNumber)
              : { text: draft.text, records, ...(lastPictureNumber ? { lastPictureNumber } : {}) }),
            ...(newChat ? { newChat, newChatFromCache: true } : {}),
            ...(newChatPicks ? { newChatPicks } : {}),
            ...(draft.unanswered && !existing ? { unanswered: draft.unanswered } : {}),
          };
          if (attachments.length) {
            savedFiles.set(key, mergeSavedDraftAttachments(savedFiles.get(key) ?? [], attachments));
          }
        }
      }
      // Back both v1 formats and forward-compatible records before reporting a successful restore.
      await Promise.all([
        keepAttachmentFiles(
          [...savedFiles.values()]
            .flat()
            .concat(Object.values(saved).flatMap((draft) => draft.newChatPicks?.attachments ?? [])),
        ),
        keepAttachmentFiles(unreadableDrafts.flatMap(({ draft }) => unreadableFiles(draft))),
      ]).catch(() => {
        if (launch !== generation) return;
        unsaved = true;
        reportDraftSave(false);
      });
      if (launch !== generation) return false;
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
        const numbered = numberSavedDrafts(savedFiles, drafts);
        restoreDraftFiles(numbered.files);
        appAtomRegistry.set(state, { drafts: numbered.drafts, ready: true });
        if (dropRemovedComputers()) scheduleSave();
      });
      discardDraftFiles(droppedFiles);
      for (const [key, { records }] of Object.entries(appAtomRegistry.get(state).drafts)) {
        const ref = parseScopedThreadKey(draftThreadKey(key));
        if (ref) void dropCarriedReviewComments(ref, records);
      }
      return true;
    })
    .catch(() => {
      if (launch === generation) loading = undefined;
      return false;
    });
  return loading;
}

function save() {
  const launch = generation;
  // After the read, so a save never drops drafts the file holds.
  writes = writes
    .then(() => (launch === generation ? load() : false))
    .then(async (read) => {
      if (launch !== generation) return false;
      if (!read) throw new Error("The saved drafts could not be read.");
      // Review comments a failed send gave back are saved before the draft stops carrying them.
      if (!(await flushReviewComments())) throw new Error("The comments could not be saved.");
      if (launch !== generation) return false;
      dropRemovedComputers();
      const current = { ...appAtomRegistry.get(state).drafts };
      const files = new Map(
        Object.entries(appAtomRegistry.get(draftFilesAtom)).flatMap(([key, { attachments }]) =>
          // A new chat's are in its picks.
          current[key]?.newChat ? [] : [[key, attachments] as const],
        ),
      );
      for (const [key, attachments] of sendingFiles) {
        files.set(key, mergeSavedDraftAttachments(attachments, files.get(key) ?? []));
      }
      // Newest first, because each goes on top of the one before.
      for (const message of [...unsentMessages].reverse()) {
        const { key, text, records, attachments, unanswered, lastPictureNumber } = message;
        current[key] = putAhead(
          current[key] ?? EMPTY_DRAFT,
          text,
          records,
          unanswered,
          lastPictureNumber,
        );
        files.set(key, mergeSavedDraftAttachments(attachments, files.get(key) ?? []));
      }
      for (const key of files.keys()) current[key] ??= EMPTY_DRAFT;
      const drafts = Object.fromEntries(
        Object.entries(current).flatMap(([key, draft]) =>
          isEmptyComposerDraft(draft) &&
          !draft.unanswered &&
          !draft.newChatPicks?.attachments.length &&
          !files.get(key)?.length
            ? []
            : [
                [
                  key,
                  {
                    text: draft.text,
                    ...(draft.lastPictureNumber
                      ? { lastPictureNumber: draft.lastPictureNumber }
                      : {}),
                    ...(draft.newChat ? { newChat: draft.newChat } : {}),
                    ...(draft.newChatPicks ? { newChatPicks: draft.newChatPicks } : {}),
                    // Documents-aware Jones and T3 v1 readers use different field names.
                    // Both views are serialized from this one snapshot.
                    ...(files.get(key)?.length
                      ? {
                          attachments: files.get(key),
                          files: {
                            environmentId: EnvironmentId.make(key.slice(0, key.indexOf(":"))),
                            attachments: files.get(key)!,
                          },
                        }
                      : {}),
                    ...(draft.unanswered ? { unanswered: draft.unanswered } : {}),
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
      const document = encodeDocument({
        version: 1,
        drafts,
        ...(unreadableDrafts.length > 0 ? { unreadableDrafts } : {}),
      });
      await keepAttachmentFiles([
        ...[...files.values()].flat(),
        ...Object.values(current).flatMap((draft) => draft.newChatPicks?.attachments ?? []),
        ...unreadableDrafts.flatMap(({ draft }) => unreadableFiles(draft)),
      ]);
      if (launch !== generation) return false;
      await t3Platform().writeDocumentFile(DRAFTS_FILE, document);
      if (launch !== generation) return false;
      reportDraftSave(true);
      unsaved = false;
      deleteDiscardedFiles(document);
      return true;
    })
    // The draft stays in memory; the next edit or flush writes again.
    .catch(() => {
      if (launch === generation) {
        unsaved = true;
        reportDraftSave(false);
      }
      return false;
    });
}

/**
 * The only place that deletes a draft's files: after a save that worked, and only those that
 * neither the saved drafts nor any draft in memory names, such as one the files moved to.
 */
function deleteDiscardedFiles(saved: string): void {
  const inMemory = new Set(
    [
      ...Object.values(appAtomRegistry.get(draftFilesAtom)),
      ...Object.values(appAtomRegistry.get(state).drafts).map((draft) => draft.newChatPicks),
      ...unsentMessages,
    ].flatMap((holder) => holder?.attachments.map((file) => file.path) ?? []),
  );
  for (const [path, file] of discarded) {
    if (inMemory.has(path)) {
      discarded.delete(path);
    } else if (!saved.includes(JSON.stringify(path))) {
      discarded.delete(path);
      discardAttachmentFiles([file]);
    }
  }
}

export function scheduleSave() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    save();
  }, SAVE_DELAY_MS);
}

/**
 * Writes a pending save now, before the OS can suspend the app ahead of its timer. Resolves
 * whether the drafts are on disk, which a message must be before it is sent.
 */
export function flushComposerDrafts(): Promise<boolean> {
  if (timer !== undefined || unsaved) {
    clearTimeout(timer);
    timer = undefined;
    save();
  }
  return writes;
}

/** Lets go of files that left their draft; {@linkcode deleteDiscardedFiles} deletes them. */
export function discardDraftFiles(files: ReadonlyArray<DraftFile>): void {
  if (files.length === 0) return;
  for (const file of files) discarded.set(file.path, file);
  scheduleSave();
  void flushComposerDrafts();
}

function update(key: string, transform: (draft: ComposerDraft) => ComposerDraft) {
  void load();
  const current = appAtomRegistry.get(state);
  const { unanswered: _unanswered, ...draft } = current.drafts[key] ?? EMPTY_DRAFT;
  appAtomRegistry.set(state, {
    ...current,
    drafts: { ...current.drafts, [key]: transform(draft) },
  });
  scheduleSave();
}

/** Sets the highest number this draft's pictures have used. The draft's text is still the same. */
export function setLastPictureNumber(key: string, last: number | undefined): void {
  const current = appAtomRegistry.get(state);
  const draft = current.drafts[key] ?? EMPTY_DRAFT;
  // A draft made before the saved ones are read would hide the saved one, which counts on itself.
  if (draft.lastPictureNumber === last || !current.ready) return;
  appAtomRegistry.set(state, {
    ...current,
    drafts: { ...current.drafts, [key]: { ...draft, lastPictureNumber: last } },
  });
  scheduleSave();
}

export function readComposerDraft(key: string): ComposerDraft {
  const draft = appAtomRegistry.get(state).drafts[key] ?? EMPTY_DRAFT;
  const files = draft.newChat ? undefined : savedThreadFiles(key);
  return files ? { ...draft, files } : draft;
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
  update(key, (draft) => ({
    ...draft,
    newChat: target,
    newChatPicks: picks,
  }));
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
  update(key, ({ text: _text, records: _records, lastPictureNumber: _last, ...newChat }) => ({
    ...EMPTY_DRAFT,
    ...newChat,
  }));
}

/**
 * Keeps a sent message in the file, though its composer is clear, until the returned call. That
 * comes with the server's answer: until then a restart puts the message back in the draft.
 */
export function keepUnsentMessage(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
  attachments: ReadonlyArray<DraftFile> = [],
  unanswered?: UnansweredSend,
  lastPictureNumber?: number,
): () => void {
  const message = { key, text, records, attachments, unanswered, lastPictureNumber };
  unsentMessages.add(message);
  scheduleSave();
  return () => {
    if (unsentMessages.delete(message)) scheduleSave();
  };
}

/** Moves `from`'s text and records over `to`'s, e.g. an edit whose queued message started. */
export function moveComposerDraft(from: string, to: string): void {
  const { unanswered: _unanswered, files: _files, ...draft } = readComposerDraft(from);
  update(to, () => draft);
  clearComposerDraft(from);
}

// A removed environment's drafts go with it, its threads' and their queued edits'.
clearWhenEnvironmentRemoved(async (environmentId) => {
  await load();
  if (dropDrafts((key) => key.startsWith(`${environmentId}:`))) scheduleSave();
  await flushComposerDrafts();
});

function putAhead(
  draft: ComposerDraft,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
  unanswered?: UnansweredSend,
  lastPictureNumber = 0,
): ComposerDraft {
  const { unanswered: _unanswered, ...rest } = draft;
  const last = Math.max(draft.lastPictureNumber ?? 0, lastPictureNumber);
  return {
    ...rest,
    ...(last > 0 ? { lastPictureNumber: last } : {}),
    // With other text behind it, it is no longer the message that was sent.
    ...(unanswered && draft.text === "" ? { unanswered } : {}),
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
  unanswered?: UnansweredSend,
): void {
  update(key, (draft) => putAhead(draft, text, records, unanswered));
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
