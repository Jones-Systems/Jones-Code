import { numberDraftPictures as numberPicturesOfDraft } from "@t3tools/client-runtime/jones/picture-numbers";
import { numberPictures } from "@t3tools/shared/jones/pictureNumbers";

interface Picture {
  readonly id: string;
  readonly name: string;
  readonly pictureNumber?: number | undefined;
}

interface PictureDraft<P extends Picture = Picture> {
  readonly images: P[];
  readonly lastPictureNumber?: number | undefined;
}

// A page annotation's screenshot shows inside its chip, not as a picture of its own.
const isPicture = ({ name }: Picture) => !/^preview-annotation-.+\.png$/.test(name);

/**
 * Numbers the pictures `draft` gained since `before`. Without a `before` the draft was empty, so
 * counting starts again at 1, or after the pictures of the queued message being edited.
 */
export function numberDraftPictures<P extends Picture, D extends PictureDraft<P>>(
  draftKey: string,
  draft: D & PictureDraft<P>,
  before: PictureDraft | undefined,
): D {
  const { attachments, last } = numberPicturesOfDraft({
    draftKey,
    attachments: draft.images,
    isPicture,
    held: before?.images ?? [],
    last: before?.lastPictureNumber ?? 0,
  });
  return {
    ...draft,
    images: attachments as P[],
    lastPictureNumber: last === 0 ? undefined : last,
  };
}

/** Numbers pictures that waited for one added earlier. Returns `drafts` when none did. */
export function numberWaitingPictures<D extends PictureDraft>(
  drafts: Record<string, D>,
): Record<string, D> {
  let next = drafts;
  for (const [key, draft] of Object.entries(drafts)) {
    if (!draft.images.some((image) => image.pictureNumber === undefined && isPicture(image)))
      continue;
    const numbered = numberDraftPictures(key, draft, draft) as D;
    if (numbered.images === draft.images) continue;
    if (next === drafts) next = { ...drafts };
    next[key] = numbered;
  }
  return next;
}

/** Saved pictures with their numbers. A draft saved before numbering is numbered in its order. */
export function numberSavedPictures<P extends Picture>(
  attachments: ReadonlyArray<P>,
  saved: number | undefined,
): { attachments: P[]; lastPictureNumber?: number } {
  const numbered = numberPictures({
    attachments,
    isPicture,
    held: attachments,
    last: savedPictureNumber(saved) ?? 0,
  });
  return {
    attachments: [...numbered.attachments],
    ...(numbered.last === 0 ? {} : { lastPictureNumber: numbered.last }),
  };
}

export function savedPictureNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** `attachments` as saved with the draft, each with the number its picture has now. */
export function withDraftPictureNumbers<A extends Picture>(
  attachments: ReadonlyArray<A>,
  images: ReadonlyArray<Picture>,
): A[] {
  const numbers = new Map(images.map(({ id, pictureNumber }) => [id, pictureNumber]));
  return attachments.map((attachment) => {
    const pictureNumber = numbers.get(attachment.id) ?? attachment.pictureNumber;
    return pictureNumber === attachment.pictureNumber
      ? attachment
      : { ...attachment, pictureNumber };
  });
}

/** The highest number either copy of a draft has used. */
export function laterPictureNumber(
  left: PictureNumbers | undefined,
  right: PictureNumbers | undefined,
): PictureNumbers {
  const last = Math.max(left?.lastPictureNumber ?? 0, right?.lastPictureNumber ?? 0);
  return last === 0 ? {} : { lastPictureNumber: last };
}

interface PictureNumbers {
  readonly lastPictureNumber?: number | undefined;
}
