import { numberDraftPictures } from "@t3tools/client-runtime/jones/picture-numbers";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import { imageMimeType } from "@t3tools/shared/image";
import { withLastPictureNumber } from "@t3tools/shared/jones/pictureNumbers";

import type { DraftComposerAttachment } from "../../lib/composerImages";

interface NumberedDraft {
  readonly text: string;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly lastPictureNumber?: number | undefined;
}

/** The attachments a message sends as pictures, also when the file picker typed one as a file. */
const isPicture = (attachment: DraftComposerAttachment) =>
  attachment.type === "image" ||
  (attachment.sizeBytes <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES &&
    imageMimeType(attachment) !== null);

/**
 * `next` with the pictures its drafts gained since `current` numbered. Every write of the drafts
 * passes through here, so none can hold a picture without a number for long.
 */
export function numberChangedDrafts<D extends NumberedDraft>(
  current: Readonly<Record<string, D>>,
  next: Record<string, D>,
): Record<string, D> {
  let numbered = next;
  for (const [key, draft] of Object.entries(next)) {
    if (draft === current[key]) continue;
    const result = numberDraft(key, draft, current[key]);
    if (result === draft) continue;
    if (numbered === next) numbered = { ...next };
    numbered[key] = result;
  }
  return numbered;
}

/** Numbers pictures that waited for one added earlier. Returns `drafts` when none did. */
export function numberWaitingDrafts<D extends NumberedDraft>(
  drafts: Record<string, D>,
): Record<string, D> {
  let numbered = drafts;
  for (const [key, draft] of Object.entries(drafts)) {
    const result = numberDraft(key, draft, draft);
    if (result.attachments === draft.attachments) continue;
    if (numbered === drafts) numbered = { ...drafts };
    numbered[key] = result;
  }
  return numbered;
}

function numberDraft<D extends NumberedDraft>(key: string, draft: D, before: D | undefined): D {
  // An empty composer counts as cleared, so its next picture is number 1 again.
  const cleared = !draft.text.trim() && draft.attachments.length === 0;
  const started = before !== undefined && Boolean(before.text.trim() || before.attachments.length);
  const { attachments, last } = numberDraftPictures({
    draftKey: key,
    attachments: draft.attachments,
    isPicture,
    held: before?.attachments ?? [],
    last: started ? (before.lastPictureNumber ?? 0) : 0,
    countFrom: draft.lastPictureNumber,
  });
  const lastPictureNumber = cleared || last === 0 ? undefined : last;
  return attachments === draft.attachments && lastPictureNumber === draft.lastPictureNumber
    ? draft
    : { ...draft, attachments, lastPictureNumber };
}

/** The draft's context as a message carries it, with the numbers of removed pictures used up. */
export function sentDraftContext(draft: NumberedDraft): OrchestrationMessageContext | undefined {
  return withLastPictureNumber(draft.context, draft.lastPictureNumber, draft.attachments);
}
