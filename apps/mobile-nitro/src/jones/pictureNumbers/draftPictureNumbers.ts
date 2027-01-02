import { numberDraftPictures } from "@t3tools/client-runtime/jones/picture-numbers";

import type { SavedDraftAttachment } from "../../state/attachmentCache.ts";
import {
  isEmptyComposerDraft,
  readComposerDraft,
  setLastPictureNumber,
} from "../../state/composerDrafts.ts";

/** `files` with the pictures the draft gained since it held `held` numbered. */
export function numberDraftFiles<File extends typeof SavedDraftAttachment.Type>(
  key: string,
  files: ReadonlyArray<File>,
  held: ReadonlyArray<File>,
): ReadonlyArray<File> {
  const draft = readComposerDraft(key);
  const emptyText = isEmptyComposerDraft(draft);
  // An empty composer counts as cleared, so its next picture is number 1 again.
  const last = emptyText && held.length === 0 ? 0 : (draft.lastPictureNumber ?? 0);
  const numbered = numberDraftPictures({
    draftKey: key,
    attachments: files,
    isPicture: ({ kind }) => kind === "image",
    held,
    last,
  });
  const cleared = emptyText && files.length === 0;
  setLastPictureNumber(key, cleared || numbered.last === 0 ? undefined : numbered.last);
  return numbered.attachments;
}

/** Counts on from `last`, the highest number content put back into this draft has used. */
export function raiseLastPictureNumber(key: string, last: number | undefined): void {
  if (last !== undefined && last > (readComposerDraft(key).lastPictureNumber ?? 0))
    setLastPictureNumber(key, last);
}
