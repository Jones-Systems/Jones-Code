/**
 * View model for a destructive-action batch awaiting approval: items to remove, each optionally
 * made of members approved one by one, with a live count and removal size for the selection.
 * These types are the card's own input shape, not the wire contract.
 */
import { mFallback, msg, type M } from "gt-i18n";

/**
 * `other` is a channel the card has no word of its own for, such as a scheduled task, another
 * agent or an unattested sender; its pill shows only the server's label, never `Manual`.
 */
export type DestructiveOriginKind = "voice" | "manual" | "mobile" | "other";

export interface DestructiveOrigin {
  readonly kind: DestructiveOriginKind;
  /**
   * Where the request came from, as the server labels it: a device such as `MacBook`, or a label
   * that already names the kind, such as `Manual` or `Voice · MacBook`.
   */
  readonly device: string;
  /** What was said, for a voice request. Shown only on demand. */
  readonly transcriptExcerpt?: string | undefined;
}

export interface DestructiveBatchMember {
  readonly id: string;
  readonly label: string;
  /** Expected removal size in bytes; null when it cannot be known beforehand. */
  readonly sizeBytes: number | null;
  /** A short secondary line, such as the branch or path. */
  readonly meta?: string | undefined;
  /** `false` starts the member skipped; anything else starts it approved. */
  readonly defaultSelected?: boolean | undefined;
}

export interface DestructiveBatchItem {
  readonly id: string;
  readonly label: string;
  /** Expected removal size of the whole item in bytes; null when unknown. */
  readonly sizeBytes: number | null;
  /** Display text for the size when bytes are unknown, such as `12 files`. */
  readonly sizeSummary?: string | undefined;
  /** One sentence under the label, so the user can decide without expanding. */
  readonly description?: string | undefined;
  /** A short flag that sets the item apart, such as `Unpushed` or `Irreversible`. */
  readonly riskLabel?: string | undefined;
  readonly expandedExplanation?: string | undefined;
  readonly bullets?: ReadonlyArray<string> | undefined;
  readonly members?: ReadonlyArray<DestructiveBatchMember> | undefined;
}

export interface DestructiveBatchView {
  readonly id: string;
  /** Short name for the queue bar pill. */
  readonly shortTitle: string;
  readonly origin: DestructiveOrigin;
  readonly items: ReadonlyArray<DestructiveBatchItem>;
}

/**
 * What is approved, per item: `true`/`false` for an item without members, or the set of approved
 * member ids for one with members.
 */
export type DestructiveSelection = ReadonlyMap<string, boolean | ReadonlySet<string>>;

export type ItemCheckState = "checked" | "unchecked" | "indeterminate";

export function itemHasDetails(item: DestructiveBatchItem): boolean {
  return (
    (item.expandedExplanation ?? "").trim().length > 0 ||
    (item.bullets?.length ?? 0) > 0 ||
    (item.members?.length ?? 0) > 0
  );
}

/**
 * Everything starts approved, except members the proposal marks as not selected by default; the
 * user skips what they do not want removed.
 */
export function initialDestructiveSelection(
  items: ReadonlyArray<DestructiveBatchItem>,
): DestructiveSelection {
  return new Map(
    items.map((item) => [
      item.id,
      item.members !== undefined && item.members.length > 0
        ? new Set(
            item.members
              .filter((member) => member.defaultSelected !== false)
              .map((member) => member.id),
          )
        : true,
    ]),
  );
}

export function itemCheckState(
  item: DestructiveBatchItem,
  selection: DestructiveSelection,
): ItemCheckState {
  const selected = selection.get(item.id);
  if (item.members === undefined || item.members.length === 0) {
    return selected === true ? "checked" : "unchecked";
  }
  const ids = selected instanceof Set ? selected : new Set<string>();
  const count = item.members.filter((member) => ids.has(member.id)).length;
  return count === 0 ? "unchecked" : count === item.members.length ? "checked" : "indeterminate";
}

/** A group checkbox approves everything when it is not fully checked, and clears it otherwise. */
export function toggleDestructiveItem(
  items: ReadonlyArray<DestructiveBatchItem>,
  selection: DestructiveSelection,
  itemId: string,
): DestructiveSelection {
  const item = items.find((candidate) => candidate.id === itemId);
  if (item === undefined) return selection;
  const next = new Map(selection);
  const approveAll = itemCheckState(item, selection) !== "checked";
  next.set(
    item.id,
    item.members !== undefined && item.members.length > 0
      ? new Set(approveAll ? item.members.map((member) => member.id) : [])
      : approveAll,
  );
  return next;
}

export function toggleDestructiveMember(
  items: ReadonlyArray<DestructiveBatchItem>,
  selection: DestructiveSelection,
  itemId: string,
  memberId: string,
): DestructiveSelection {
  const item = items.find((candidate) => candidate.id === itemId);
  if (item?.members === undefined || !item.members.some((member) => member.id === memberId)) {
    return selection;
  }
  const current = selection.get(itemId);
  const ids = new Set(current instanceof Set ? current : []);
  if (ids.has(memberId)) ids.delete(memberId);
  else ids.add(memberId);
  return new Map(selection).set(itemId, ids);
}

export interface DestructiveSelectionSummary {
  /** Items with anything approved; a partly approved item counts as selected. */
  readonly selectedCount: number;
  readonly skippedCount: number;
  readonly totalCount: number;
  /** Bytes the approved parts are expected to remove; null when none of it has a known size. */
  readonly selectedBytes: number | null;
  /** Some approved part has no known size, so `selectedBytes` is a lower bound. */
  readonly sizeIsPartial: boolean;
}

export function itemSelectedBytes(
  item: DestructiveBatchItem,
  selection: DestructiveSelection,
): { readonly bytes: number; readonly known: boolean; readonly unknownParts: number } {
  if (item.members !== undefined && item.members.length > 0) {
    const selected = selection.get(item.id);
    const ids = selected instanceof Set ? selected : new Set<string>();
    let bytes = 0;
    let known = false;
    let unknownParts = 0;
    for (const member of item.members) {
      if (!ids.has(member.id)) continue;
      if (member.sizeBytes === null) unknownParts += 1;
      else {
        bytes += member.sizeBytes;
        known = true;
      }
    }
    return { bytes, known, unknownParts };
  }
  if (selection.get(item.id) !== true) return { bytes: 0, known: false, unknownParts: 0 };
  return item.sizeBytes === null
    ? { bytes: 0, known: false, unknownParts: 1 }
    : { bytes: item.sizeBytes, known: true, unknownParts: 0 };
}

export function summarizeDestructiveSelection(
  items: ReadonlyArray<DestructiveBatchItem>,
  selection: DestructiveSelection,
): DestructiveSelectionSummary {
  let selectedCount = 0;
  let bytes = 0;
  let known = false;
  let unknownParts = 0;
  for (const item of items) {
    if (itemCheckState(item, selection) === "unchecked") continue;
    selectedCount += 1;
    const sized = itemSelectedBytes(item, selection);
    bytes += sized.bytes;
    known ||= sized.known;
    unknownParts += sized.unknownParts;
  }
  return {
    selectedCount,
    skippedCount: items.length - selectedCount,
    totalCount: items.length,
    selectedBytes: known ? bytes : null,
    sizeIsPartial: unknownParts > 0,
  };
}

const SIZE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** `1.78 GB`, `412 MB`: three significant figures at most. The caller adds any `~`. */
export function formatDestructiveBytes(bytes: number): string {
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${SIZE_UNITS[unit]}`;
}

/** The English word the server's generic origin labels use for each kind, such as `Manual`. */
const SERVER_KIND_WORD: Readonly<Record<Exclude<DestructiveOriginKind, "other">, string>> = {
  voice: "Voice",
  manual: "Manual",
  mobile: "Mobile",
};

const LABEL_SEPARATOR = /\s*[·•|]\s*/u;

const sameWord = (left: string, right: string) =>
  left.localeCompare(right, undefined, { sensitivity: "accent" }) === 0;

/**
 * `Manual · MacBook`: the kind, then the server's label. The server's label can already name the
 * kind (`Manual` for a typed request, `Voice · MacBook`, `Mobile Dispatcher`), so the kind is not
 * repeated; a label that starts with it has that word localized. An `other` origin shows only the
 * server's label, or nothing when there is none.
 */
export function originPillLabel(origin: DestructiveOrigin, resolve: M = mFallback): string {
  const device = origin.device.trim();
  if (origin.kind === "other") return device;
  const kind =
    origin.kind === "voice"
      ? resolve(msg("Voice"))
      : origin.kind === "mobile"
        ? resolve(msg("Mobile"))
        : resolve(msg("Manual"));
  if (device.length === 0) return kind;
  const names = [SERVER_KIND_WORD[origin.kind], kind];
  const isKind = (word: string) => names.some((name) => sameWord(name, word));
  const parts = device.split(LABEL_SEPARATOR).filter((part) => part.length > 0);
  if (parts.length > 0 && isKind(parts[0]!)) return [kind, ...parts.slice(1)].join(" · ");
  const firstWord = device.split(/\s+/u)[0] ?? "";
  if (isKind(firstWord) || parts.some(isKind)) return device;
  return `${kind} · ${device}`;
}

/** The transcript toggle exists only for a voice request that has an excerpt to show. */
export function hasTranscriptExcerpt(origin: DestructiveOrigin): boolean {
  return origin.kind === "voice" && (origin.transcriptExcerpt ?? "").trim().length > 0;
}

/** `Approve 2 of 4`, with `& Send` once the user has typed a note to send along. */
export function approveButtonLabel(
  summary: Pick<DestructiveSelectionSummary, "selectedCount" | "totalCount">,
  noteText: string,
  resolve: M = mFallback,
): string {
  const selected = summary.selectedCount;
  const total = summary.totalCount;
  return noteText.trim().length > 0
    ? resolve(msg`Approve ${{ selected }} of ${{ total }} & Send`)
    : resolve(msg`Approve ${{ selected }} of ${{ total }}`);
}

export interface DestructiveDecision {
  readonly approvedItemIds: ReadonlyArray<string>;
  readonly approvedMemberIds: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly skippedItemIds: ReadonlyArray<string>;
  readonly note: string | null;
}

/** What the card hands to its approve handler: exactly what was ticked, and any note. */
export function buildDestructiveDecision(
  items: ReadonlyArray<DestructiveBatchItem>,
  selection: DestructiveSelection,
  noteText: string,
): DestructiveDecision {
  const approvedItemIds: string[] = [];
  const skippedItemIds: string[] = [];
  const approvedMemberIds: Record<string, ReadonlyArray<string>> = {};
  for (const item of items) {
    if (itemCheckState(item, selection) === "unchecked") {
      skippedItemIds.push(item.id);
      continue;
    }
    approvedItemIds.push(item.id);
    if (item.members !== undefined && item.members.length > 0) {
      const selected = selection.get(item.id);
      const ids = selected instanceof Set ? selected : new Set<string>();
      approvedMemberIds[item.id] = item.members
        .filter((member) => ids.has(member.id))
        .map((member) => member.id);
    }
  }
  const note = noteText.trim();
  return {
    approvedItemIds,
    approvedMemberIds,
    skippedItemIds,
    note: note.length > 0 ? note : null,
  };
}
