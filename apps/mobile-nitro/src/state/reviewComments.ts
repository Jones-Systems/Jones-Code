import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  ReviewCommentContextRecord,
  type ComposerContextId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  formatComposerContextReference,
  reidentifyComposerContext,
} from "@t3tools/shared/composerContextReferences";
import {
  buildReviewCommentContextRecord,
  relocateReviewComment,
  type ReviewCommentTarget,
} from "@t3tools/shared/reviewCommentFormat";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";

import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { readSavedComputers } from "../connection/storage.ts";
import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import { appAtomRegistry } from "./registry.ts";

/** A review comment waiting in the thread's draft: its chip and the record the chip names. */
export interface PendingReviewComment {
  readonly reference: string;
  readonly record: ReviewCommentContextRecord;
}

const COMMENTS_FILE = "review-comments.json";
const EMPTY: ReadonlyArray<PendingReviewComment> = [];

const ReviewCommentsDocument = Schema.Struct({
  version: Schema.Literal(1),
  comments: Schema.Record(Schema.String, Schema.Array(ReviewCommentContextRecord)),
});
const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(ReviewCommentsDocument));
const encodeDocument = Schema.encodeUnknownSync(Schema.fromJsonString(ReviewCommentsDocument));

const ThreadKey = Schema.Tuple([EnvironmentId, ThreadId]);
const decodeThreadKey = Schema.decodeUnknownOption(Schema.fromJsonString(ThreadKey));

const threadKey = (ref: ScopedThreadRef) => JSON.stringify([ref.environmentId, ref.threadId]);
const belongsToEnvironment = (key: string, environmentId: string) =>
  key.startsWith(`[${JSON.stringify(environmentId)},`);

const stateAtom = Atom.make<Readonly<Record<string, ReadonlyArray<PendingReviewComment>>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:review-comments"),
);
const readyAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:review-comments-ready"),
);

export const reviewCommentsReadyAtom = Atom.map(readyAtom, (ready) => ready);
export const reviewCommentThreadKeysAtom = Atom.map(stateAtom, (byThread) =>
  Object.entries(byThread).flatMap(([key, comments]) => {
    if (comments.length === 0) return [];
    const parsed = decodeThreadKey(key);
    if (parsed._tag === "None") return [];
    const [environmentId, threadId] = parsed.value;
    return [scopedThreadKey({ environmentId, threadId })];
  }),
);

const pendingFamily = Atom.family((key: string) =>
  Atom.map(stateAtom, (byThread) => byThread[key] ?? EMPTY).pipe(
    Atom.withLabel(`nitro:review-comments:${key}`),
  ),
);

let loading: Promise<boolean> | undefined;
let loaded = false;
const clearedBeforeLoad = new Set<string>();
const inFlight = new Map<string, { count: number }>();
/** Whether the last save reached the disk, once it ends. */
let writes: Promise<boolean> = Promise.resolve(true);
/** Whether the last save failed, so the next flush saves again without an edit. */
let unsaved = false;
let generation = 0;

/** Resets module-level review comment state to simulate a fresh app launch in tests. */
export function resetReviewCommentsForTest(): void {
  generation += 1;
  loading = undefined;
  loaded = false;
  clearedBeforeLoad.clear();
  inFlight.clear();
  writes = Promise.resolve(true);
  unsaved = false;
  appAtomRegistry.set(stateAtom, {});
  appAtomRegistry.set(readyAtom, false);
}

function mergePendingComments(
  saved: ReadonlyArray<PendingReviewComment>,
  current: ReadonlyArray<PendingReviewComment>,
): ReadonlyArray<PendingReviewComment> {
  if (saved.length === 0) return current;
  if (current.length === 0) return saved;
  const merged = [...saved];
  for (const item of current) {
    const duplicate = saved.some(
      ({ record }) =>
        record.contextId === item.record.contextId ||
        (item.record.pullRequest !== undefined &&
          record.pullRequest?.url === item.record.pullRequest.url &&
          record.filePath === item.record.filePath),
    );
    if (!duplicate) merged.push(item);
  }
  return merged;
}

/** Resolves false when the file could not be read; the next call reads it again. */
function load(): Promise<boolean> {
  const launch = generation;
  loading ??= Promise.resolve()
    .then(() => readDocumentFileMovedFromCache(t3Platform(), COMMENTS_FILE))
    .then((raw) => {
      if (launch !== generation) return false;
      const document = raw === undefined ? undefined : decodeDocument(raw);
      if (document?._tag === "None") throw new Error("Unreadable comments document");
      const current = appAtomRegistry.get(stateAtom);
      const next: Record<string, ReadonlyArray<PendingReviewComment>> = { ...current };
      let changed = false;
      if (document?._tag === "Some") {
        for (const [key, records] of Object.entries(document.value.comments)) {
          if (clearedBeforeLoad.has(key) || records.length === 0) continue;
          const saved = records.map((record) => ({
            reference: formatComposerContextReference(record),
            record,
          }));
          next[key] = mergePendingComments(saved, current[key] ?? EMPTY);
          changed = true;
        }
      }
      loaded = true;
      clearedBeforeLoad.clear();
      Atom.batch(() => {
        if (changed) appAtomRegistry.set(stateAtom, next);
        if (dropRemovedComputers()) void save();
        appAtomRegistry.set(readyAtom, true);
      });
      return true;
    })
    .catch(() => {
      if (launch === generation) loading = undefined;
      return false;
    });
  return loading;
}

/** Drops the comments `isGone` names by their thread's key; false when there were none. */
function dropComments(isGone: (key: string) => boolean): boolean {
  const current = Object.entries(appAtomRegistry.get(stateAtom));
  const kept = current.filter(([key]) => !isGone(key));
  if (kept.length === current.length) return false;
  appAtomRegistry.set(stateAtom, Object.fromEntries(kept));
  return true;
}

/** Only a paired computer has comments, as composerDrafts.ts keeps drafts. */
function dropRemovedComputers(): boolean {
  const paired = readSavedComputers();
  if (paired === null) return false;
  return dropComments((key) => ![...paired].some((id) => belongsToEnvironment(key, id)));
}

function save(): Promise<boolean> {
  const launch = generation;
  // After the read, so a save never drops comments the file holds.
  writes = writes
    .then(() => (launch === generation ? load() : false))
    .then(async (read) => {
      if (launch !== generation) return false;
      if (!read) throw new Error("The saved review comments could not be read.");
      dropRemovedComputers();
      const comments = Object.fromEntries(
        Object.entries(appAtomRegistry.get(stateAtom)).flatMap(([key, items]) =>
          items.length === 0 ? [] : [[key, items.map((item) => item.record)] as const],
        ),
      );
      await t3Platform().writeDocumentFile(COMMENTS_FILE, encodeDocument({ version: 1, comments }));
      if (launch !== generation) return false;
      unsaved = false;
      return true;
    })
    // A failed write leaves the comments in memory; the next edit or flush writes again.
    .catch(() => {
      if (launch === generation) unsaved = true;
      return false;
    });
  return writes;
}

/** Resolves whether the comments are on disk, after writing them again if the last write failed. */
export function flushReviewComments(): Promise<boolean> {
  return unsaved ? save() : writes;
}

function readPending(key: string): ReadonlyArray<PendingReviewComment> {
  return appAtomRegistry.get(stateAtom)[key] ?? EMPTY;
}

function setPending(key: string, next: ReadonlyArray<PendingReviewComment>): void {
  void load();
  const current = appAtomRegistry.get(stateAtom);
  if (next.length === 0) {
    if (!(key in current)) return;
    const { [key]: _removed, ...rest } = current;
    appAtomRegistry.set(stateAtom, rest);
  } else {
    appAtomRegistry.set(stateAtom, { ...current, [key]: next });
  }
  void save();
}

/** Resolves once saved review comments have been read into memory, or false when they could not be. */
export function waitForReviewCommentsLoaded(): Promise<boolean> {
  return load();
}

export function readPendingReviewComments(
  ref: ScopedThreadRef,
): ReadonlyArray<PendingReviewComment> {
  return readPending(threadKey(ref));
}

/** Moves `from`'s pending review comments onto an empty `to`, e.g. when a thread moves to another machine. */
export function moveReviewComments(from: ScopedThreadRef, to: ScopedThreadRef): void {
  const fromKey = threadKey(from);
  const toKey = threadKey(to);
  if (fromKey === toKey) return;
  const comments = readPending(fromKey);
  if (comments.length === 0) return;
  const current = appAtomRegistry.get(stateAtom);
  const { [fromKey]: _removed, ...rest } = current;
  appAtomRegistry.set(stateAtom, { ...rest, [toKey]: comments });
  void save();
}

/** The review comments the thread's next message carries, as apps/mobile adds them to its draft. */
export function pendingReviewCommentsAtom(ref: ScopedThreadRef) {
  void load();
  return pendingFamily(threadKey(ref));
}

const isReviewCommentContextRecord = Schema.is(ReviewCommentContextRecord);

/** Adds a comment on `target`; false when the draft already holds as many records as a message can. */
export function addReviewComment(
  ref: ScopedThreadRef,
  target: ReviewCommentTarget,
  comment: string,
): boolean {
  const key = threadKey(ref);
  const current = readPending(key);
  if (current.length + (inFlight.get(key)?.count ?? 0) >= COMPOSER_CONTEXT_MAX_RECORDS) {
    return false;
  }
  const baseRecord = buildReviewCommentContextRecord(target, comment);
  if (!isReviewCommentContextRecord(baseRecord)) return false;
  const { text, context } = reidentifyComposerContext(
    formatComposerContextReference(baseRecord),
    [baseRecord],
    randomUUID,
  );
  const record = context.records[0];
  if (!record || !isReviewCommentContextRecord(record)) return false;
  setPending(key, [...current, { reference: text.trim(), record }]);
  return true;
}

/** Adds a pull request's context chip once; false when the draft already holds as many as it can. */
export function addPullRequestContext(
  ref: ScopedThreadRef,
  record: ReviewCommentContextRecord,
): boolean {
  const key = threadKey(ref);
  const current = readPending(key);
  const attached = current.some(
    ({ record: existing }) =>
      existing.pullRequest?.url === record.pullRequest?.url &&
      existing.filePath === record.filePath,
  );
  if (attached) return true;
  if (current.length + (inFlight.get(key)?.count ?? 0) >= COMPOSER_CONTEXT_MAX_RECORDS) {
    return false;
  }
  setPending(key, [...current, { reference: formatComposerContextReference(record), record }]);
  return true;
}

/** Moves pending comments on `sectionId` onto the lines they quote in refreshed `files`. */
export function relocateReviewComments(
  ref: ScopedThreadRef,
  sectionId: string,
  files: ReadonlyArray<{
    readonly path: string;
    readonly rows: Parameters<typeof relocateReviewComment>[1];
  }>,
): void {
  const key = threadKey(ref);
  const current = readPending(key);
  let moved = false;
  const next = current.map((comment) => {
    if (comment.record.sectionId !== sectionId || comment.record.pullRequest !== undefined) {
      return comment;
    }
    const file = files.find((candidate) => candidate.path === comment.record.filePath);
    const record = file && relocateReviewComment(comment.record, file.rows);
    if (!record) return comment;
    moved = true;
    return { reference: formatComposerContextReference(record), record };
  });
  if (moved) setPending(key, next);
}

export function removeReviewComment(ref: ScopedThreadRef, contextId: string): void {
  const key = threadKey(ref);
  const current = readPending(key);
  const next = current.filter((comment) => comment.record.contextId !== contextId);
  if (next.length === current.length) return;
  setPending(key, next);
}

export function clearReviewComments(ref: ScopedThreadRef): void {
  const key = threadKey(ref);
  inFlight.delete(key);
  if (!loaded) {
    clearedBeforeLoad.add(key);
    void save();
  }
  setPending(key, EMPTY);
}

/**
 * Drops pending comments that `records` of a saved message carry too: the app closed after that
 * message was saved and before its comments had left their own file.
 */
export async function dropCarriedReviewComments(
  ref: ScopedThreadRef,
  records: OrchestrationMessageContext["records"],
): Promise<void> {
  if (records.length === 0 || !(await load())) return;
  const carried = new Set(records.map((record) => record.contextId));
  const key = threadKey(ref);
  const current = readPending(key);
  const next = current.filter((comment) => !carried.has(comment.record.contextId));
  if (next.length < current.length) setPending(key, next);
}

/**
 * The pending comments as a send carries them: the text with their chips after it, and their
 * records. When `contextIds` is given, only those captured comments are included. They stay pending
 * until `take`, which is for when the message that carries them is saved. `restore` then puts them
 * back when the send fails.
 */
export function prepareReviewComments(
  ref: ScopedThreadRef,
  text: string,
  contextIds?: ReadonlySet<ComposerContextId>,
  otherRecordCount = 0,
) {
  const key = threadKey(ref);
  // Loading the saved draft can uncover more accepted comments than one message can hold.
  const available = Math.max(0, COMPOSER_CONTEXT_MAX_RECORDS - otherRecordCount);
  const comments = readPending(key)
    .filter((item) => !contextIds || contextIds.has(item.record.contextId))
    .slice(0, available);
  if (comments.length === 0) {
    return { text, context: undefined, take: () => {}, restore: () => {}, commit: () => {} };
  }
  let reservation: { count: number } | undefined;
  const finish = () => {
    if (!reservation || inFlight.get(key) !== reservation) return false;
    reservation.count -= comments.length;
    if (reservation.count === 0) inFlight.delete(key);
    reservation = undefined;
    return true;
  };
  const context: OrchestrationMessageContext = {
    version: 1,
    records: comments.map((comment) => comment.record),
  };
  return {
    text: [text, ...comments.map((comment) => comment.reference)]
      .filter((part) => part.length > 0)
      .join("\n\n"),
    context,
    take: () => {
      reservation = inFlight.get(key) ?? { count: 0 };
      reservation.count += comments.length;
      inFlight.set(key, reservation);
      const taken = new Set(comments.map((comment) => comment.record.contextId));
      setPending(
        key,
        readPending(key).filter((item) => !taken.has(item.record.contextId)),
      );
    },
    restore: () => {
      if (!finish()) return;
      const merged = [...comments, ...readPending(key)];
      const byId = new Map(merged.map((item) => [item.record.contextId, item]));
      setPending(key, [...byId.values()]);
    },
    commit: finish,
  };
}

/** {@linkcode prepareReviewComments}, taken at once: for text that is not sent from a saved draft. */
export function takeReviewComments(...send: Parameters<typeof prepareReviewComments>) {
  const comments = prepareReviewComments(...send);
  comments.take();
  return comments;
}

clearWhenEnvironmentRemoved(async (environmentId) => {
  await load();
  for (const key of inFlight.keys()) {
    if (belongsToEnvironment(key, environmentId)) inFlight.delete(key);
  }
  if (dropComments((key) => belongsToEnvironment(key, environmentId))) await save();
});
