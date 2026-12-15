// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Runs inside the server browser's Playwright-side promise work, like the downloads it copies.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { PROVIDER_SEND_TURN_MAX_FILE_BYTES, type PreviewSavedDownload } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { attachmentFileExtension, createAttachmentId } from "../../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../../attachmentPaths.ts";
import { ServerBrowserOperationError } from "../../preview/ServerBrowserPage.ts";

/** A completed download the server browser retains for a tab, as it recorded it. */
interface RetainedDownload {
  readonly id: string;
  readonly fileName: string;
  readonly path: string;
  readonly sizeBytes: number;
}

const isOperationError = Schema.is(ServerBrowserOperationError);
const notSaved = (message: string, cause?: unknown) =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message,
    ...(cause === undefined ? {} : { cause }),
  });

/**
 * Copies a retained tab download into the thread's attachments. The tab keeps its own copy,
 * which tab close and the next server start delete; the attachment outlives both.
 * Only a download the server recorded in `downloadsDir` qualifies, so no caller-supplied path
 * is ever read. A file that changed size since it was recorded is refused.
 */
export const promoteRetainedDownload = async (input: {
  readonly attachmentsDir: string;
  readonly downloadsDir: string;
  readonly threadId: string;
  readonly tabId: string;
  readonly download: RetainedDownload;
}): Promise<PreviewSavedDownload> => {
  const { download } = input;
  if (download.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES)
    throw notSaved("The download is larger than the 50 MiB thread attachment limit.");
  if (NodePath.dirname(NodePath.resolve(download.path)) !== NodePath.resolve(input.downloadsDir))
    throw notSaved("The download is not in this tab's download folder.");
  const source = await NodeFSP.lstat(download.path).catch(() => null);
  if (!source?.isFile() || source.size !== download.sizeBytes)
    throw notSaved("The download is no longer available. Read preview_status downloads again.");

  const extension = attachmentFileExtension(download.fileName);
  const id = createAttachmentId(input.threadId, extension);
  const path =
    id === null
      ? null
      : resolveAttachmentRelativePath({
          attachmentsDir: input.attachmentsDir,
          relativePath: `${id}${extension}`,
        });
  if (id === null || path === null) throw notSaved("This thread cannot hold attachments.");

  // `.part` names the stale-upload sweep removes, should the copy be interrupted.
  const staged = `${path}.part`;
  try {
    await NodeFSP.mkdir(input.attachmentsDir, { recursive: true });
    await NodeFSP.copyFile(download.path, staged, NodeFSP.constants.COPYFILE_EXCL);
    await NodeFSP.chmod(staged, 0o600);
    if ((await NodeFSP.stat(staged)).size !== download.sizeBytes)
      throw notSaved("The download changed while it was being saved.");
    await NodeFSP.rename(staged, path);
  } catch (cause) {
    await NodeFSP.rm(staged, { force: true }).catch(() => undefined);
    throw isOperationError(cause)
      ? cause
      : notSaved("The download could not be saved to this thread.", cause);
  }
  return {
    id,
    tabId: input.tabId,
    downloadId: download.id,
    fileName: download.fileName,
    path,
    sizeBytes: download.sizeBytes,
    createdAt: new Date().toISOString(),
  };
};
