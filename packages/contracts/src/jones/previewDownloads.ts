import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import { PreviewTabId } from "../preview.ts";

/** Only a "complete" download has a `path` and can be saved. */
export const PreviewDownloadState = Schema.Literals(["running", "complete", "failed"]);
export type PreviewDownloadState = typeof PreviewDownloadState.Type;

export const PreviewSaveDownloadInput = Schema.Struct({
  tabId: Schema.optional(PreviewTabId),
  downloadId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)).annotate({
    description: "`id` of a `preview_status` download.",
  }),
});
export type PreviewSaveDownloadInput = typeof PreviewSaveDownloadInput.Type;

/** A tab's download, copied into the thread's attachments. `id` is the attachment's id. */
export const PreviewSavedDownload = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  fileName: Schema.String,
  sizeBytes: Schema.Int,
  sha256: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
});
export type PreviewSavedDownload = typeof PreviewSavedDownload.Type;
