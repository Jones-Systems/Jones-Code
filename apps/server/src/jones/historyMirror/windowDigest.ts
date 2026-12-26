// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 window digests.
import * as NodeCrypto from "node:crypto";
import type { HistoryMirrorItem } from "@t3tools/contracts/jones/historyMirror";

/** The exported fields of an item, as either side holds them. */
export type DigestItem = Omit<
  HistoryMirrorItem,
  "itemId" | "messageId" | "runId" | "role" | "attachments"
> & {
  readonly itemId: string;
  readonly messageId: string;
  readonly runId: string | null;
  readonly role: string;
  readonly attachments: ReadonlyArray<{
    readonly id: string;
    readonly type: string;
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
  }>;
};

/** SQLite stores text as UTF-8, which turns an unpaired surrogate into U+FFFD. */
export const storedText = (text: string) => (text.isWellFormed() ? text : text.toWellFormed());
/** Ids and attachment fields also lose edge whitespace when the mirror decodes them. */
const storedId = (id: string) => storedText(id).trim();

/**
 * Digest of a thread's whole exported window, in position order. The source computes it over what
 * it exports and the mirror over what it would hold, so any difference shows, including one no
 * timestamp reveals. Both sides must agree on this exact form: if it ever changes, a mirror and a
 * source on different builds fall back to whole threads.
 */
export const windowDigest = (items: ReadonlyArray<DigestItem>) => {
  const hash = NodeCrypto.createHash("sha256");
  for (const item of items.toSorted((left, right) => left.position - right.position))
    hash.update(
      `${JSON.stringify([
        item.position,
        storedId(item.messageId),
        storedId(item.itemId),
        item.runId === null ? null : storedId(item.runId),
        item.role,
        item.textTruncated,
        item.createdBy === null ? null : storedText(item.createdBy),
        item.creationSource === null ? null : storedText(item.creationSource),
        item.createdAt,
        item.updatedAt,
        item.attachments.map((attachment) => [
          storedId(attachment.id),
          storedId(attachment.type),
          storedId(attachment.name),
          storedId(attachment.mimeType),
          attachment.sizeBytes,
        ]),
        storedText(item.text),
      ])}\n`,
    );
  return hash.digest("hex");
};

/** The items' positions as inclusive `[first, last]` ranges, in order. */
export const positionRanges = (items: ReadonlyArray<{ readonly position: number }>) => {
  const ranges: Array<[number, number]> = [];
  for (const position of items.map((item) => item.position).toSorted((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last !== undefined && position <= last[1] + 1) last[1] = position;
    else ranges.push([position, position]);
  }
  return ranges;
};
