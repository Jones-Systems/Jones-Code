import { numberPictures } from "@t3tools/shared/jones/pictureNumbers";

import { addAttachmentAdditionEndListener, waitsForEarlierAddition } from "../state/attachments.ts";

/** By the draft that edits a queued message: the highest number the message has already used. */
const queuedEditLastNumbers = new Map<string, number>();

/** Makes an edit of a queued message count on from the pictures the message already has. */
export function startQueuedEditPictureNumbers(draftKey: string, last: number): void {
  queuedEditLastNumbers.set(draftKey, last);
}

export function queuedEditLastPictureNumber(draftKey: string): number {
  return queuedEditLastNumbers.get(draftKey) ?? 0;
}

/** {@linkcode numberPictures} for one composer draft. */
export function numberDraftPictures<
  T extends { readonly id: string; readonly pictureNumber?: number | undefined },
>({
  draftKey,
  ...input
}: Omit<Parameters<typeof numberPictures<T>>[0], "waits"> & { readonly draftKey: string }) {
  return numberPictures({
    ...input,
    last: Math.max(input.last, queuedEditLastPictureNumber(draftKey)),
    waits: ({ id }) => waitsForEarlierAddition(id),
  });
}

/** Runs when pictures that waited for one added before them can be numbered. */
export const onWaitingPicturesReady = addAttachmentAdditionEndListener;
