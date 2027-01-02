import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";

export const THREAD_CHECKLIST_MAX_TITLE_LENGTH = 160;
export const THREAD_CHECKLIST_MAX_ITEM_TEXT_LENGTH = 500;
export const THREAD_CHECKLIST_MAX_SECTION_LENGTH = 120;
export const THREAD_CHECKLIST_MAX_NOTE_LENGTH = 1000;
export const THREAD_CHECKLIST_MAX_DETAILS_LENGTH = 4000;
export const THREAD_CHECKLIST_MAX_ITEMS = 200;
/** Named checklists one thread may hold at once. */
export const THREAD_CHECKLIST_MAX_CHECKLISTS = 20;
/**
 * The checklist ID that single-checklist storage migrated to, and that a write without a
 * `checklistId` creates when the thread has no checklist yet.
 */
export const THREAD_CHECKLIST_DEFAULT_ID = "default";
const THREAD_CHECKLIST_MAX_ITEM_ID_LENGTH = 128;
const THREAD_CHECKLIST_MAX_CHECKLIST_ID_LENGTH = 128;

export const ThreadChecklistItemStatus = Schema.Literals([
  "open",
  "needs_you",
  "waiting",
  "blocked",
  "done",
]);
export type ThreadChecklistItemStatus = typeof ThreadChecklistItemStatus.Type;

export const ThreadChecklistItemId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEM_ID_LENGTH),
);
export type ThreadChecklistItemId = typeof ThreadChecklistItemId.Type;

export const ThreadChecklistId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_CHECKLIST_MAX_CHECKLIST_ID_LENGTH),
);
export type ThreadChecklistId = typeof ThreadChecklistId.Type;

export const ThreadChecklistTitle = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_CHECKLIST_MAX_TITLE_LENGTH),
);

export const ThreadChecklistItemText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEM_TEXT_LENGTH),
);

export const ThreadChecklistSection = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_CHECKLIST_MAX_SECTION_LENGTH),
);

export const ThreadChecklistDetails = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_CHECKLIST_MAX_DETAILS_LENGTH),
);

export const ThreadChecklistNote = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_CHECKLIST_MAX_NOTE_LENGTH),
);

/**
 * Where a completed item sat in its section before it moved to the bottom, so unchecking can put
 * it back. `afterItemId` is the item that preceded it in the section (null when it was first);
 * `index` is its index within the section, used when that neighbour is gone or moved away.
 */
export const ThreadChecklistRestorePlacement = Schema.Struct({
  afterItemId: Schema.NullOr(ThreadChecklistItemId),
  index: NonNegativeInt,
});
export type ThreadChecklistRestorePlacement = typeof ThreadChecklistRestorePlacement.Type;

export const ThreadChecklistItem = Schema.Struct({
  id: ThreadChecklistItemId,
  text: ThreadChecklistItemText,
  status: ThreadChecklistItemStatus,
  section: Schema.NullOr(ThreadChecklistSection),
  note: Schema.NullOr(ThreadChecklistNote),
  parentId: Schema.optionalKey(Schema.NullOr(ThreadChecklistItemId)),
  details: Schema.optionalKey(Schema.NullOr(ThreadChecklistDetails)),
  position: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  /** Remembered pre-completion placement of a done item. Absent from servers before multi-list support. */
  restorePlacement: Schema.optionalKey(Schema.NullOr(ThreadChecklistRestorePlacement)),
});
export type ThreadChecklistItem = typeof ThreadChecklistItem.Type;

export const ThreadChecklist = Schema.Struct({
  threadId: ThreadId,
  /** Servers that kept one checklist per thread omit this; theirs is the default checklist. */
  checklistId: ThreadChecklistId.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(THREAD_CHECKLIST_DEFAULT_ID)),
  ),
  title: ThreadChecklistTitle,
  items: Schema.Array(ThreadChecklistItem),
  revision: PositiveInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ThreadChecklist = typeof ThreadChecklist.Type;

export const ThreadChecklistSummary = Schema.Struct({
  total: NonNegativeInt,
  done: NonNegativeInt,
  open: NonNegativeInt,
  needsYou: NonNegativeInt.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  waiting: NonNegativeInt,
  blocked: NonNegativeInt,
});
export type ThreadChecklistSummary = typeof ThreadChecklistSummary.Type;

export function summarizeThreadChecklist(
  checklist: Pick<ThreadChecklist, "items"> | null | undefined,
): ThreadChecklistSummary {
  if (!checklist || checklist.items.length === 0) {
    return { total: 0, done: 0, open: 0, needsYou: 0, waiting: 0, blocked: 0 };
  }
  let done = 0;
  let open = 0;
  let needsYou = 0;
  let waiting = 0;
  let blocked = 0;
  for (const item of checklist.items) {
    switch (item.status) {
      case "done":
        done += 1;
        break;
      case "open":
        open += 1;
        break;
      case "needs_you":
        needsYou += 1;
        break;
      case "waiting":
        waiting += 1;
        break;
      case "blocked":
        blocked += 1;
        break;
    }
  }
  return { total: checklist.items.length, done, open, needsYou, waiting, blocked };
}

/** Combined progress over every checklist on a thread. */
export function summarizeThreadChecklists(
  checklists: ReadonlyArray<Pick<ThreadChecklist, "items">>,
): ThreadChecklistSummary {
  const total = { total: 0, done: 0, open: 0, needsYou: 0, waiting: 0, blocked: 0 };
  for (const checklist of checklists) {
    const summary = summarizeThreadChecklist(checklist);
    total.total += summary.total;
    total.done += summary.done;
    total.open += summary.open;
    total.needsYou += summary.needsYou;
    total.waiting += summary.waiting;
    total.blocked += summary.blocked;
  }
  return total;
}

/**
 * The checklists a snapshot carries, first (primary) first. Servers before multi-list support
 * send only `checklist`.
 */
export function threadChecklistsFromSnapshot(snapshot: {
  readonly checklist: ThreadChecklist | null;
  readonly checklists?: ReadonlyArray<ThreadChecklist> | undefined;
}): ReadonlyArray<ThreadChecklist> {
  if (snapshot.checklists !== undefined) return snapshot.checklists;
  return snapshot.checklist === null ? [] : [snapshot.checklist];
}

export const ThreadChecklistEvent = Schema.Struct({
  type: Schema.Literal("snapshot"),
  threadId: ThreadId,
  /** The thread's primary (first) checklist, kept for clients that show one checklist. */
  checklist: Schema.NullOr(ThreadChecklist),
  /** Every checklist on the thread in display order. */
  checklists: Schema.optionalKey(Schema.Array(ThreadChecklist)),
});
export type ThreadChecklistEvent = typeof ThreadChecklistEvent.Type;

// Old clients reject unknown statuses even on successful write replies.
const checklistResponseOptions = {
  acceptsEnhancedChecklist: Schema.optionalKey(Schema.Boolean),
};

export const ThreadChecklistGetInput = Schema.Struct({
  ...checklistResponseOptions,
  threadId: ThreadId,
});
export type ThreadChecklistGetInput = typeof ThreadChecklistGetInput.Type;

export const ThreadChecklistGetResult = Schema.Struct({
  threadId: ThreadId,
  checklist: Schema.NullOr(ThreadChecklist),
  checklists: Schema.optionalKey(Schema.Array(ThreadChecklist)),
});
export type ThreadChecklistGetResult = typeof ThreadChecklistGetResult.Type;

export const ThreadChecklistItemDraft = Schema.Struct({
  id: Schema.optionalKey(ThreadChecklistItemId),
  text: ThreadChecklistItemText,
  status: Schema.optionalKey(ThreadChecklistItemStatus),
  section: Schema.optionalKey(Schema.NullOr(ThreadChecklistSection)),
  note: Schema.optionalKey(Schema.NullOr(ThreadChecklistNote)),
  parentId: Schema.optionalKey(Schema.NullOr(ThreadChecklistItemId)),
  details: Schema.optionalKey(Schema.NullOr(ThreadChecklistDetails)),
});
export type ThreadChecklistItemDraft = typeof ThreadChecklistItemDraft.Type;

export const ThreadChecklistToolItemDraft = Schema.Struct({
  id: Schema.optionalKey(ThreadChecklistItemId),
  text: ThreadChecklistItemText,
  status: Schema.optionalKey(ThreadChecklistItemStatus),
  checked: Schema.optionalKey(Schema.Boolean),
  section: Schema.optionalKey(Schema.NullOr(ThreadChecklistSection)),
  note: Schema.optionalKey(Schema.NullOr(ThreadChecklistNote)),
  parentId: Schema.optionalKey(Schema.NullOr(ThreadChecklistItemId)),
  details: Schema.optionalKey(Schema.NullOr(ThreadChecklistDetails)),
});
export type ThreadChecklistToolItemDraft = typeof ThreadChecklistToolItemDraft.Type;

/** One line of the checklist index MCP tools return beside the selected checklist. */
export const ThreadChecklistIndexEntry = Schema.Struct({
  checklistId: ThreadChecklistId,
  title: ThreadChecklistTitle,
  primary: Schema.Boolean,
  revision: PositiveInt,
  summary: ThreadChecklistSummary,
});
export type ThreadChecklistIndexEntry = typeof ThreadChecklistIndexEntry.Type;

/** Present on tool results an agent asked to show in the chat as a live checklist card. */
export const ThreadChecklistChatCard = Schema.Struct({
  threadId: ThreadId,
  checklistId: ThreadChecklistId,
});
export type ThreadChecklistChatCard = typeof ThreadChecklistChatCard.Type;

export const ThreadChecklistToolResult = Schema.Struct({
  threadId: ThreadId,
  checklist: Schema.NullOr(ThreadChecklist),
  summary: ThreadChecklistSummary,
  removedItemIds: Schema.optionalKey(Schema.Array(ThreadChecklistItemId)),
  cleared: Schema.optionalKey(Schema.Boolean),
  /** The checklist a `clear` deleted. */
  clearedChecklistId: Schema.optionalKey(ThreadChecklistId),
  /** Every checklist on the thread, primary first. */
  checklists: Schema.optionalKey(Schema.Array(ThreadChecklistIndexEntry)),
  threadChecklistCard: Schema.optionalKey(ThreadChecklistChatCard),
  /**
   * Update replies leave out item `details` and `restorePlacement`; this lists the items whose
   * details were left out. A read returns them. Absent from reads and from older servers.
   */
  detailsOmittedItemIds: Schema.optionalKey(Schema.Array(ThreadChecklistItemId)),
});
export type ThreadChecklistToolResult = typeof ThreadChecklistToolResult.Type;

export const ThreadChecklistUpsertInput = Schema.Struct({
  ...checklistResponseOptions,
  threadId: ThreadId,
  checklistId: Schema.optionalKey(ThreadChecklistId),
  title: Schema.optionalKey(ThreadChecklistTitle),
  items: Schema.Array(ThreadChecklistItemDraft).check(
    Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEMS),
  ),
  preserveExistingState: Schema.optionalKey(Schema.Boolean),
});
export type ThreadChecklistUpsertInput = typeof ThreadChecklistUpsertInput.Type;

export const ThreadChecklistAddItemInput = Schema.Struct({
  ...checklistResponseOptions,
  threadId: ThreadId,
  checklistId: Schema.optionalKey(ThreadChecklistId),
  title: Schema.optionalKey(ThreadChecklistTitle),
  id: Schema.optionalKey(ThreadChecklistItemId),
  text: ThreadChecklistItemText,
  status: Schema.optionalKey(ThreadChecklistItemStatus),
  section: Schema.optionalKey(Schema.NullOr(ThreadChecklistSection)),
  note: Schema.optionalKey(Schema.NullOr(ThreadChecklistNote)),
  parentId: Schema.optionalKey(Schema.NullOr(ThreadChecklistItemId)),
  details: Schema.optionalKey(Schema.NullOr(ThreadChecklistDetails)),
  position: Schema.optionalKey(NonNegativeInt),
});
export type ThreadChecklistAddItemInput = typeof ThreadChecklistAddItemInput.Type;

export const ThreadChecklistUpdateItemInput = Schema.Struct({
  ...checklistResponseOptions,
  threadId: ThreadId,
  checklistId: Schema.optionalKey(ThreadChecklistId),
  itemId: ThreadChecklistItemId,
  text: Schema.optionalKey(ThreadChecklistItemText),
  status: Schema.optionalKey(ThreadChecklistItemStatus),
  section: Schema.optionalKey(Schema.NullOr(ThreadChecklistSection)),
  note: Schema.optionalKey(Schema.NullOr(ThreadChecklistNote)),
  parentId: Schema.optionalKey(Schema.NullOr(ThreadChecklistItemId)),
  details: Schema.optionalKey(Schema.NullOr(ThreadChecklistDetails)),
});
export type ThreadChecklistUpdateItemInput = typeof ThreadChecklistUpdateItemInput.Type;

export const ThreadChecklistRemoveItemInput = Schema.Struct({
  /** A stale or legacy client must never remove unseen subtasks. */
  expectedSubtaskIds: Schema.optionalKey(
    Schema.Array(ThreadChecklistItemId).check(Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEMS)),
  ),
  ...checklistResponseOptions,
  threadId: ThreadId,
  checklistId: Schema.optionalKey(ThreadChecklistId),
  itemId: ThreadChecklistItemId,
});
export type ThreadChecklistRemoveItemInput = typeof ThreadChecklistRemoveItemInput.Type;

export const ThreadChecklistReorderEntry = Schema.Struct({
  itemId: ThreadChecklistItemId,
  section: Schema.optionalKey(Schema.NullOr(ThreadChecklistSection)),
});
export type ThreadChecklistReorderEntry = typeof ThreadChecklistReorderEntry.Type;

export const ThreadChecklistReorderItemsInput = Schema.Struct({
  ...checklistResponseOptions,
  threadId: ThreadId,
  checklistId: Schema.optionalKey(ThreadChecklistId),
  order: Schema.Array(ThreadChecklistReorderEntry).check(
    Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEMS),
  ),
});
export type ThreadChecklistReorderItemsInput = typeof ThreadChecklistReorderItemsInput.Type;

export const ThreadChecklistSetTitleInput = Schema.Struct({
  ...checklistResponseOptions,
  threadId: ThreadId,
  checklistId: Schema.optionalKey(ThreadChecklistId),
  title: ThreadChecklistTitle,
});
export type ThreadChecklistSetTitleInput = typeof ThreadChecklistSetTitleInput.Type;

export const ThreadChecklistClearInput = Schema.Struct({
  threadId: ThreadId,
  checklistId: Schema.optionalKey(ThreadChecklistId),
});
export type ThreadChecklistClearInput = typeof ThreadChecklistClearInput.Type;

export const ThreadChecklistClearResult = Schema.Struct({
  threadId: ThreadId,
  cleared: Schema.Boolean,
  checklistId: Schema.optionalKey(ThreadChecklistId),
});
export type ThreadChecklistClearResult = typeof ThreadChecklistClearResult.Type;

export const ThreadChecklistCreateInput = Schema.Struct({
  ...checklistResponseOptions,
  threadId: ThreadId,
  /** Omit to have the server assign an ID. */
  checklistId: Schema.optionalKey(ThreadChecklistId),
  title: ThreadChecklistTitle,
  items: Schema.optionalKey(
    Schema.Array(ThreadChecklistItemDraft).check(Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEMS)),
  ),
});
export type ThreadChecklistCreateInput = typeof ThreadChecklistCreateInput.Type;

export const ThreadChecklistErrorCode = Schema.Literals([
  "thread_not_found",
  "checklist_not_found",
  "item_not_found",
  "duplicate_item_id",
  "max_items_exceeded",
  "invalid_input",
  "storage_unavailable",
  "duplicate_checklist_id",
  "max_checklists_exceeded",
]);
export type ThreadChecklistErrorCode = typeof ThreadChecklistErrorCode.Type;

const ERROR_MESSAGES: Record<ThreadChecklistErrorCode, string> = {
  thread_not_found: "Thread was not found.",
  checklist_not_found: "Checklist was not found for this thread.",
  item_not_found: "Checklist item was not found.",
  duplicate_item_id: "Checklist item IDs must be unique within a checklist.",
  max_items_exceeded: "Checklist item limit exceeded.",
  invalid_input: "Checklist input is invalid.",
  storage_unavailable: "Checklist storage is unavailable.",
  duplicate_checklist_id: "A checklist with this ID already exists on this thread.",
  max_checklists_exceeded: "Thread checklist limit exceeded.",
};

export class ThreadChecklistError extends Schema.TaggedError<ThreadChecklistError>()(
  "ThreadChecklistError",
  {
    code: ThreadChecklistErrorCode,
    reason: Schema.optionalKey(
      Schema.Literals(["missing_parent", "self_parent", "nested_parent", "subtasks_changed"]),
    ),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "missing_parent":
        return "Choose an existing parent in this checklist.";
      case "self_parent":
        return "An item cannot be its own parent.";
      case "nested_parent":
        return "A subtask cannot have subtasks of its own.";
      case "subtasks_changed":
        return "Review the subtasks in an updated client before removing them.";
      default:
        return ERROR_MESSAGES[this.code];
    }
  }
}
