import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ThreadTimelineAttachment } from "@t3tools/contracts/jones/threadTimelineMetadata";

function displayName({ id, name }: ChatAttachment): string {
  if (/^(?:[a-z][a-z\d+.-]*:\/\/|data:|blob:|file:|mailto:)/i.test(name)) return id;
  return (
    name
      .replace(/^[a-z]:/i, "")
      .split(/[\\/]/)
      .at(-1)
      ?.trim() || id
  );
}

export function projectThreadTimelineAttachments(
  source: ReadonlyArray<ChatAttachment> | undefined,
  maxBytes: number,
): {
  readonly attachments?: ReadonlyArray<ThreadTimelineAttachment>;
  readonly attachmentsTruncated?: true;
} {
  if (!source?.length) return {};
  const attachments: ThreadTimelineAttachment[] = [];
  let bytes = 0;
  for (const attachment of source) {
    const { id, type, sizeBytes } = attachment;
    const mediaType = attachment.mimeType.split(";", 1)[0]?.trim() ?? "";
    const metadata = {
      id,
      type: /^[a-z\d][a-z\d._-]*$/i.test(type) ? type : "unknown",
      name: displayName(attachment),
      mimeType: /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(mediaType)
        ? mediaType
        : "application/octet-stream",
      sizeBytes,
    };
    bytes += Buffer.byteLength(JSON.stringify(metadata), "utf8") + 1;
    if (bytes > maxBytes) return { attachments, attachmentsTruncated: true };
    attachments.push(metadata);
  }
  return { attachments };
}
