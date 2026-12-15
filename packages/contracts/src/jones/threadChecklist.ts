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
export const THREAD_CHECKLIST_MAX_ITEMS = 200;
const THREAD_CHECKLIST_MAX_ITEM_ID_LENGTH = 128;

export const ThreadChecklistItemStatus = Schema.Literals(["open", "done", "waiting", "blocked"]);
export type ThreadChecklistItemStatus = typeof ThreadChecklistItemStatus.Type;

export const ThreadChecklistItemId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEM_ID_LENGTH),
);
export type ThreadChecklistItemId = typeof ThreadChecklistItemId.Type;

export const ThreadChecklistTitle = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_CHECKLIST_MAX_TITLE_LENGTH),
);

export const ThreadChecklistItemText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEM_TEXT_LENGTH),
);

export const ThreadChecklistSection = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_CHECKLIST_MAX_SECTION_LENGTH),
);

export const ThreadChecklistNote = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_CHECKLIST_MAX_NOTE_LENGTH),
);

export const ThreadChecklistItem = Schema.Struct({
  id: ThreadChecklistItemId,
  text: ThreadChecklistItemText,
  status: ThreadChecklistItemStatus,
  section: Schema.NullOr(ThreadChecklistSection),
  note: Schema.NullOr(ThreadChecklistNote),
  position: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
export type ThreadChecklistItem = typeof ThreadChecklistItem.Type;

export const ThreadChecklist = Schema.Struct({
  threadId: ThreadId,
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
  waiting: NonNegativeInt,
  blocked: NonNegativeInt,
});
export type ThreadChecklistSummary = typeof ThreadChecklistSummary.Type;

export function summarizeThreadChecklist(
  checklist: Pick<ThreadChecklist, "items"> | null | undefined,
): ThreadChecklistSummary {
  if (!checklist || checklist.items.length === 0) {
    return { total: 0, done: 0, open: 0, waiting: 0, blocked: 0 };
  }
  let done = 0;
  let open = 0;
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
      case "waiting":
        waiting += 1;
        break;
      case "blocked":
        blocked += 1;
        break;
    }
  }
  return { total: checklist.items.length, done, open, waiting, blocked };
}

export const ThreadChecklistEvent = Schema.Struct({
  type: Schema.Literal("snapshot"),
  threadId: ThreadId,
  checklist: Schema.NullOr(ThreadChecklist),
});
export type ThreadChecklistEvent = typeof ThreadChecklistEvent.Type;

export const ThreadChecklistGetInput = Schema.Struct({
  threadId: ThreadId,
});
export type ThreadChecklistGetInput = typeof ThreadChecklistGetInput.Type;

export const ThreadChecklistGetResult = Schema.Struct({
  threadId: ThreadId,
  checklist: Schema.NullOr(ThreadChecklist),
});
export type ThreadChecklistGetResult = typeof ThreadChecklistGetResult.Type;

export const ThreadChecklistItemDraft = Schema.Struct({
  id: Schema.optionalKey(ThreadChecklistItemId),
  text: ThreadChecklistItemText,
  status: Schema.optionalKey(ThreadChecklistItemStatus),
  section: Schema.optionalKey(Schema.NullOr(ThreadChecklistSection)),
  note: Schema.optionalKey(Schema.NullOr(ThreadChecklistNote)),
});
export type ThreadChecklistItemDraft = typeof ThreadChecklistItemDraft.Type;

export const ThreadChecklistToolItemDraft = Schema.Struct({
  id: Schema.optionalKey(ThreadChecklistItemId),
  text: ThreadChecklistItemText,
  status: Schema.optionalKey(ThreadChecklistItemStatus),
  checked: Schema.optionalKey(Schema.Boolean),
  section: Schema.optionalKey(Schema.NullOr(ThreadChecklistSection)),
  note: Schema.optionalKey(Schema.NullOr(ThreadChecklistNote)),
});
export type ThreadChecklistToolItemDraft = typeof ThreadChecklistToolItemDraft.Type;

export const ThreadChecklistToolResult = Schema.Struct({
  threadId: ThreadId,
  checklist: Schema.NullOr(ThreadChecklist),
  summary: ThreadChecklistSummary,
  cleared: Schema.optionalKey(Schema.Boolean),
});
export type ThreadChecklistToolResult = typeof ThreadChecklistToolResult.Type;

export const ThreadChecklistUpsertInput = Schema.Struct({
  threadId: ThreadId,
  title: Schema.optionalKey(ThreadChecklistTitle),
  items: Schema.Array(ThreadChecklistItemDraft).check(
    Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEMS),
  ),
  preserveExistingState: Schema.optionalKey(Schema.Boolean),
});
export type ThreadChecklistUpsertInput = typeof ThreadChecklistUpsertInput.Type;

export const ThreadChecklistAddItemInput = Schema.Struct({
  threadId: ThreadId,
  title: Schema.optionalKey(ThreadChecklistTitle),
  id: Schema.optionalKey(ThreadChecklistItemId),
  text: ThreadChecklistItemText,
  status: Schema.optionalKey(ThreadChecklistItemStatus),
  section: Schema.optionalKey(Schema.NullOr(ThreadChecklistSection)),
  note: Schema.optionalKey(Schema.NullOr(ThreadChecklistNote)),
  position: Schema.optionalKey(NonNegativeInt),
});
export type ThreadChecklistAddItemInput = typeof ThreadChecklistAddItemInput.Type;

export const ThreadChecklistUpdateItemInput = Schema.Struct({
  threadId: ThreadId,
  itemId: ThreadChecklistItemId,
  text: Schema.optionalKey(ThreadChecklistItemText),
  status: Schema.optionalKey(ThreadChecklistItemStatus),
  section: Schema.optionalKey(Schema.NullOr(ThreadChecklistSection)),
  note: Schema.optionalKey(Schema.NullOr(ThreadChecklistNote)),
});
export type ThreadChecklistUpdateItemInput = typeof ThreadChecklistUpdateItemInput.Type;

export const ThreadChecklistRemoveItemInput = Schema.Struct({
  threadId: ThreadId,
  itemId: ThreadChecklistItemId,
});
export type ThreadChecklistRemoveItemInput = typeof ThreadChecklistRemoveItemInput.Type;

export const ThreadChecklistReorderEntry = Schema.Struct({
  itemId: ThreadChecklistItemId,
  section: Schema.optionalKey(Schema.NullOr(ThreadChecklistSection)),
});
export type ThreadChecklistReorderEntry = typeof ThreadChecklistReorderEntry.Type;

export const ThreadChecklistReorderItemsInput = Schema.Struct({
  threadId: ThreadId,
  order: Schema.Array(ThreadChecklistReorderEntry).check(
    Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEMS),
  ),
});
export type ThreadChecklistReorderItemsInput = typeof ThreadChecklistReorderItemsInput.Type;

export const ThreadChecklistSetTitleInput = Schema.Struct({
  threadId: ThreadId,
  title: ThreadChecklistTitle,
});
export type ThreadChecklistSetTitleInput = typeof ThreadChecklistSetTitleInput.Type;

export const ThreadChecklistClearInput = Schema.Struct({
  threadId: ThreadId,
});
export type ThreadChecklistClearInput = typeof ThreadChecklistClearInput.Type;

export const ThreadChecklistClearResult = Schema.Struct({
  threadId: ThreadId,
  cleared: Schema.Boolean,
});
export type ThreadChecklistClearResult = typeof ThreadChecklistClearResult.Type;

export const ThreadChecklistErrorCode = Schema.Literals([
  "thread_not_found",
  "checklist_not_found",
  "item_not_found",
  "duplicate_item_id",
  "max_items_exceeded",
  "invalid_input",
  "storage_unavailable",
]);
export type ThreadChecklistErrorCode = typeof ThreadChecklistErrorCode.Type;

const ERROR_MESSAGES: Record<ThreadChecklistErrorCode, string> = {
  thread_not_found: "Thread was not found.",
  checklist_not_found: "Checklist was not found for this thread.",
  item_not_found: "Checklist item was not found.",
  duplicate_item_id: "Checklist item IDs must be unique within a thread.",
  max_items_exceeded: "Checklist item limit exceeded.",
  invalid_input: "Checklist input is invalid.",
  storage_unavailable: "Checklist storage is unavailable.",
};

export class ThreadChecklistError extends Schema.TaggedError<ThreadChecklistError>()(
  "ThreadChecklistError",
  {
    code: ThreadChecklistErrorCode,
  },
) {
  override get message(): string {
    return ERROR_MESSAGES[this.code];
  }
}
