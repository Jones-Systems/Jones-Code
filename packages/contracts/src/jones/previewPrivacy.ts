import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import { PreviewTabId } from "../preview.ts";

/**
 * "private" while a person signs in on a server browser tab: agents get only its id and
 * control in `preview_status`, and every other preview operation on it is refused.
 * Agents can enter it; only the person releasing control in the browser panel ends it.
 * Servers that predate it, and tabs in ordinary use, omit the field.
 */
export const PreviewPrivacyMode = Schema.Literals(["normal", "private"]);
export type PreviewPrivacyMode = typeof PreviewPrivacyMode.Type;

/** Served by the server browser only; a host that does not list them is never sent them. */
export const JONES_PREVIEW_AUTOMATION_SERVER_OPERATIONS = [
  "privateSignIn",
  "saveDownload",
] as const;

export const PreviewPrivateSignInInput = Schema.Struct({
  tabId: Schema.optional(PreviewTabId),
});
export type PreviewPrivateSignInInput = typeof PreviewPrivateSignInInput.Type;

export const PreviewSaveDownloadInput = Schema.Struct({
  tabId: Schema.optional(PreviewTabId),
  downloadId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)).annotate({
    description: "`id` of a `preview_status` download.",
  }),
});
export type PreviewSaveDownloadInput = typeof PreviewSaveDownloadInput.Type;

/** A tab download copied into this thread's attachments, where it outlives the tab. */
export const PreviewSavedDownload = Schema.Struct({
  id: TrimmedNonEmptyString,
  tabId: PreviewTabId,
  downloadId: TrimmedNonEmptyString,
  fileName: Schema.String,
  path: Schema.String,
  sizeBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  createdAt: Schema.String,
});
export type PreviewSavedDownload = typeof PreviewSavedDownload.Type;
