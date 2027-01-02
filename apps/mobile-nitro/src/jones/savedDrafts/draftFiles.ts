import { mergeSavedDraftAttachments } from "@t3tools/client-runtime/state/saved-drafts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import type { SavedDraftAttachment } from "../../state/attachmentCache.ts";
import { appAtomRegistry } from "../../state/registry.ts";

type Files = ReadonlyArray<typeof SavedDraftAttachment.Type>;

/**
 * The files each draft holds, by draft key. They are kept nowhere else in memory, so a file is in
 * one draft at a time: composerAttachments.ts changes them, and composerDrafts.ts reads them from
 * disk and saves them together with the text.
 */
export const draftFilesAtom = Atom.make<
  Readonly<Record<string, { readonly environmentId: EnvironmentId; readonly attachments: Files }>>
>({}).pipe(Atom.keepAlive);

/**
 * Drafts whose files were read back from disk, until their server says the thread still exists
 * (deletedThreadDrafts.ts). Only a send uploads their files before that.
 */
export const uncheckedDraftKeysAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
);

export function readDraftFiles(key: string): Files {
  return appAtomRegistry.get(draftFilesAtom)[key]?.attachments ?? [];
}

/** Files held by a send are still saved until the send settles. */
export const sendingFiles = new Map<string, Files>();

export function savedThreadFiles(key: string) {
  const live = appAtomRegistry.get(draftFilesAtom)[key];
  const sending = sendingFiles.get(key);
  if (!sending) return live;
  return {
    environmentId: live?.environmentId ?? EnvironmentId.make(key.slice(0, key.indexOf(":"))),
    attachments: mergeSavedDraftAttachments(sending, live?.attachments ?? []),
  };
}

/** Whether the draft still has these files, so it neither moved with its thread nor lost one. */
export function holdsDraftFiles(key: string, files: Files): boolean {
  const held = new Set(readDraftFiles(key).map((file) => file.id));
  return files.every((file) => held.has(file.id));
}

/** Puts the saved files back in their drafts, ahead of any added before they were read. */
export function restoreDraftFiles(saved: ReadonlyMap<string, Files>): void {
  const drafts = { ...appAtomRegistry.get(draftFilesAtom) };
  for (const [key, files] of saved) {
    drafts[key] = {
      // Draft keys start with their environment.
      environmentId: EnvironmentId.make(key.slice(0, key.indexOf(":"))),
      attachments: mergeSavedDraftAttachments(files, drafts[key]?.attachments ?? []),
    };
  }
  appAtomRegistry.set(uncheckedDraftKeysAtom, new Set(saved.keys()));
  appAtomRegistry.set(draftFilesAtom, drafts);
}

/** Takes the files out of the drafts `isGone` names, and returns them. */
export function dropDraftFiles(isGone: (key: string) => boolean): Files {
  const sending: Array<Files[number]> = [];
  for (const [key, files] of sendingFiles) {
    if (!isGone(key)) continue;
    sending.push(...files);
    sendingFiles.delete(key);
  }
  const drafts = Object.entries(appAtomRegistry.get(draftFilesAtom));
  const gone = drafts.filter(([key]) => isGone(key));
  if (gone.length > 0) {
    const kept = drafts.filter(([key]) => !isGone(key));
    appAtomRegistry.set(draftFilesAtom, Object.fromEntries(kept));
  }
  return sending.concat(gone.flatMap(([, { attachments }]) => attachments));
}

/** Resets module-level draft file state to simulate a fresh app launch in tests. */
export function resetDraftFilesForTest(): void {
  sendingFiles.clear();
  appAtomRegistry.set(uncheckedDraftKeysAtom, new Set());
  appAtomRegistry.set(draftFilesAtom, {});
}
