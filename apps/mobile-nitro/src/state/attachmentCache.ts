import { PastedTextAttachmentSource } from "@t3tools/contracts/chatAttachment";
import { PictureNumberFields } from "@t3tools/contracts/jones/pictureNumbers";
import type { PickedAttachment } from "app-t3uikit";
import * as Schema from "effect/Schema";

import { t3Platform } from "../platform/native.ts";
import { whenLaunchSettled } from "../platform/startupTrace.ts";

export const SavedDraftAttachment = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["image", "video", "file"]),
  path: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  ...PictureNumberFields,
  width: Schema.Number,
  height: Schema.Number,
  thumbnailPath: Schema.String,
  source: Schema.optionalKey(PastedTextAttachmentSource),
});

const kept = new Map<string, Promise<void>>();

/**
 * Copies the files of attachments that a saved draft or queued chat names out of the cache, which
 * the OS can purge. Their saved paths stay valid. Files only memory names stay in the cache: nothing
 * could find them again after a relaunch, so anywhere else they would never be deleted.
 */
export async function keepAttachmentFiles(
  attachments: ReadonlyArray<PickedAttachment>,
): Promise<void> {
  const paths = new Set(attachments.flatMap(({ path, thumbnailPath }) => [path, thumbnailPath]));
  paths.delete("");
  const missing = [...paths].filter((path) => !kept.has(path));
  if (missing.length > 0) {
    // A concurrent outbox write must await a draft's copy, too. A failed copy is retryable.
    const writing: Promise<void> = whenLaunchSettled()
      .then(async () => {
        // A draft can be discarded while the first Chats rows are drawing.
        const pending = missing.filter((path) => kept.get(path) === writing);
        if (pending.length > 0) await t3Platform().keepCacheFiles(pending);
      })
      .catch((error) => {
        for (const path of missing) if (kept.get(path) === writing) kept.delete(path);
        throw error;
      });
    for (const path of missing) kept.set(path, writing);
  }
  await Promise.all([...paths].map((path) => kept.get(path)));
}

/** Deletes the attachments' files. */
export function discardAttachmentFiles(attachments: ReadonlyArray<PickedAttachment>): void {
  for (const attachment of attachments) {
    kept.delete(attachment.path);
    kept.delete(attachment.thumbnailPath);
    void t3Platform()
      .removeCacheFiles(attachment.path)
      .catch(() => undefined);
    if (attachment.thumbnailPath !== "") {
      void t3Platform()
        .removeCacheFiles(attachment.thumbnailPath)
        .catch(() => undefined);
    }
  }
}

/** Clears the in-memory copy cache to simulate a fresh app launch in tests. */
export function resetAttachmentCacheForTest(): void {
  kept.clear();
}
