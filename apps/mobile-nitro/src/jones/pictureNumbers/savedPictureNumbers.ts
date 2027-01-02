import { numberPictures } from "@t3tools/shared/jones/pictureNumbers";

import type { SavedDraftAttachment } from "../../state/attachmentCache.ts";
import type { ComposerDraft } from "../../state/composerDrafts.ts";
import { readDraftFiles } from "../savedDrafts/draftFiles.ts";

type Files = ReadonlyArray<typeof SavedDraftAttachment.Type>;

/**
 * Saved drafts whose pictures all have a number. One saved before pictures were numbered gets them
 * in its order, and a picture added before the drafts were read counts on from the saved ones.
 */
export function numberSavedDrafts(
  files: ReadonlyMap<string, Files>,
  drafts: Readonly<Record<string, ComposerDraft>>,
): { readonly files: ReadonlyMap<string, Files>; readonly drafts: Record<string, ComposerDraft> } {
  const numbered = { files: new Map<string, Files>(), drafts: { ...drafts } };
  for (const [key, saved] of files) {
    const savedIds = new Set(saved.map(({ id }) => id));
    const draft = drafts[key];
    const { attachments, last } = numberPictures({
      attachments: [...saved, ...readDraftFiles(key).filter(({ id }) => !savedIds.has(id))],
      isPicture: ({ kind }) => kind === "image",
      held: saved,
      last: draft?.lastPictureNumber ?? 0,
    });
    numbered.files.set(key, attachments);
    if (last > 0)
      numbered.drafts[key] = { ...(draft ?? { text: "", records: [] }), lastPictureNumber: last };
  }
  return numbered;
}
