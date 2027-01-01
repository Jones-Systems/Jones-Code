// oxlint-disable effecttsgo/node-builtin-import -- Runs inside the server browser's Playwright-side promise work, like the downloads it copies.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { PreviewSavedDownload } from "@t3tools/contracts/jones/previewDownloads";
import * as Schema from "effect/Schema";

import { resolveAttachmentRelativePath } from "../../attachmentPaths.ts";
import { attachmentFileExtension, toSafeThreadAttachmentSegment } from "../../attachmentStore.ts";
import { ServerBrowserOperationError } from "../../preview/ServerBrowserPage.ts";

/** A finished download as the server browser recorded it. `id` is a UUID the server made. */
interface CompleteDownload {
  readonly id: string;
  readonly fileName: string;
  readonly path: string;
  readonly sizeBytes: number;
}

interface UnfinishedDownload {
  readonly id: string;
  readonly fileName: string;
  readonly url: string;
  readonly state: "running" | "failed";
  readonly error?: string;
}

interface UnfinishedEntry {
  readonly download: UnfinishedDownload;
  /** Whether private sign-in overlapped it, so agents must never hear of it. */
  readonly wasPrivate: () => boolean;
}

const UNFINISHED_LIMIT = 20;

const isOperationError = Schema.is(ServerBrowserOperationError);
const notSaved = (message: string, cause?: unknown) =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message,
    ...(cause === undefined ? {} : { cause }),
  });

/** The downloads of one tab that have no usable file, so an agent can tell why. */
export class UnfinishedDownloads {
  private readonly entries = new Map<string, UnfinishedEntry>();

  start(download: Omit<UnfinishedDownload, "state" | "error">, wasPrivate: () => boolean) {
    this.entries.set(download.id, { download: { ...download, state: "running" }, wasPrivate });
    for (const id of this.entries.keys()) {
      if (this.entries.size <= UNFINISHED_LIMIT) break;
      this.entries.delete(id);
    }
  }

  fail(id: string, error: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    // It is over, so a later private sign-in is none of its business.
    const wasPrivate = entry.wasPrivate();
    this.entries.set(id, {
      download: { ...entry.download, state: "failed", error: error.slice(0, 200) },
      wasPrivate: () => wasPrivate,
    });
  }

  complete(id: string) {
    this.entries.delete(id);
  }

  list(): ReadonlyArray<UnfinishedDownload> {
    return [...this.entries.values()].flatMap(({ download, wasPrivate }) =>
      wasPrivate() ? [] : [download],
    );
  }

  /** Why `id` cannot be saved, when the tab has no complete download with that id. */
  refusal(id: string) {
    const entry = this.list().find((download) => download.id === id);
    if (entry?.state === "running")
      return notSaved(
        "This download is still running. Save it once preview_status reports it complete.",
      );
    if (entry?.state === "failed")
      return notSaved(
        `This download did not finish (${entry.error}), so there is no file to save. A stopped download or a lost connection shows as canceled. Download it again if you still need it.`,
      );
    return notSaved(
      "This tab has no download with that id. Closing a tab or restarting the server removes its downloads, and a tab keeps only its newest ones. Read preview_status downloads.",
    );
  }
}

/**
 * Copies a tab's finished download into its thread's attachments, which outlive the tab and the
 * server. The file is opened once, without following links, and must be the one the server
 * recorded directly inside `tabDir`; the copy appears under its final name only when whole.
 * Saving again replaces the same attachment, so repeats take no extra space.
 */
export const saveDownloadToThread = async (input: {
  readonly attachmentsDir: string;
  readonly downloadsRoot: string;
  readonly tabDir: string;
  readonly threadId: string;
  readonly download: CompleteDownload;
}): Promise<PreviewSavedDownload> => {
  const { attachmentsDir, download, tabDir } = input;
  const limitMiB = PROVIDER_SEND_TURN_MAX_FILE_BYTES / (1024 * 1024);
  if (download.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES)
    throw notSaved(
      `This download is too large to save: ${Math.ceil(download.sizeBytes / (1024 * 1024))} MiB, and a thread attachment holds at most ${limitMiB} MiB. The tab keeps it until it closes.`,
    );
  const extension = attachmentFileExtension(download.fileName);
  const segment = toSafeThreadAttachmentSegment(input.threadId);
  const id = `${segment}-${download.id}-${extension.slice(1)}`;
  const path = resolveAttachmentRelativePath({
    attachmentsDir,
    relativePath: `${id}${extension}`,
  });
  if (segment === null || path === null) throw notSaved("This thread cannot hold attachments.");

  // `.part` names the stale-upload sweep removes, should the server stop during the copy.
  // Concurrent saves must each rename the same file they hashed.
  const staged = `${path}.${NodeCrypto.randomUUID()}.part`;
  let source: NodeFSP.FileHandle | undefined;
  try {
    const expected = NodePath.join(
      await NodeFSP.realpath(input.downloadsRoot),
      NodePath.relative(input.downloadsRoot, tabDir),
      NodePath.basename(download.path),
    );
    // A link at the file or at any folder below the root resolves elsewhere.
    if ((await NodeFSP.realpath(download.path)) !== expected) throw new Error("Not a plain file.");
    // Windows has no O_NOFOLLOW; the check above covers it there.
    source = await NodeFSP.open(
      expected,
      NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
    );
    const { size } = await source.stat().then((stat) => {
      if (!stat.isFile()) throw new Error("Not a plain file.");
      return stat;
    });
    if (size !== download.sizeBytes) throw new Error("The size changed.");
  } catch (cause) {
    await source?.close();
    throw notSaved(
      "This download's file is gone or was changed after it finished, so it was not saved.",
      cause,
    );
  }
  try {
    await NodeFSP.mkdir(attachmentsDir, { recursive: true });
    const hash = NodeCrypto.createHash("sha256");
    async function* hashedChunks(stream: AsyncIterable<Uint8Array>) {
      for await (const chunk of stream) {
        hash.update(chunk);
        yield chunk;
      }
    }
    await NodeFSP.writeFile(staged, hashedChunks(source.createReadStream({ autoClose: false })), {
      flag: "wx",
      mode: 0o600,
    });
    if ((await NodeFSP.stat(staged)).size !== download.sizeBytes)
      throw notSaved("This download changed while it was being copied, so it was not saved.");
    await NodeFSP.rename(staged, path);
    return {
      id,
      path,
      fileName: download.fileName,
      sizeBytes: download.sizeBytes,
      sha256: hash.digest("hex"),
    };
  } catch (cause) {
    await NodeFSP.rm(staged, { force: true }).catch(() => undefined);
    throw isOperationError(cause)
      ? cause
      : notSaved("The download could not be copied to this thread's attachments.", cause);
  } finally {
    await source.close();
  }
};
