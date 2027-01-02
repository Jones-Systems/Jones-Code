import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  summarizeThreadChecklist,
  THREAD_CHECKLIST_MAX_CHECKLISTS,
  THREAD_CHECKLIST_MAX_ITEMS,
  type ThreadChecklist,
  ThreadChecklistDetails,
  ThreadChecklistError,
  ThreadChecklistId,
  type ThreadChecklistItemDraft,
  ThreadChecklistItemId,
  ThreadChecklistItemStatus,
  ThreadChecklistItemText,
  ThreadChecklistNote,
  ThreadChecklistReorderEntry,
  ThreadChecklistSection,
  ThreadChecklistTitle,
  ThreadChecklistToolItemDraft,
  ThreadChecklistToolResult,
} from "@t3tools/contracts/jones/threadChecklist";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { McpInvocationContext, requireMcpCapability } from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ThreadChecklistService } from "./ThreadChecklistService.ts";

const ThreadChecklistMcpReadInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  checklistId: Schema.optionalKey(ThreadChecklistId),
  showInChat: Schema.optionalKey(Schema.Boolean),
});

const ThreadChecklistMcpItemUpdate = Schema.Struct({
  itemId: ThreadChecklistItemId,
  text: Schema.optionalKey(ThreadChecklistItemText),
  status: Schema.optionalKey(ThreadChecklistItemStatus),
  checked: Schema.optionalKey(Schema.Boolean),
  section: Schema.optionalKey(Schema.NullOr(ThreadChecklistSection)),
  note: Schema.optionalKey(Schema.NullOr(ThreadChecklistNote)),
  parentId: Schema.optionalKey(Schema.NullOr(ThreadChecklistItemId)),
  details: Schema.optionalKey(Schema.NullOr(ThreadChecklistDetails)),
});

const ThreadChecklistMcpUpdateInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  checklistId: Schema.optionalKey(ThreadChecklistId),
  action: Schema.Literals([
    "set",
    "add_items",
    "update_items",
    "remove_items",
    "reorder",
    "set_title",
    "create_checklist",
    "clear",
  ]),
  showInChat: Schema.optionalKey(Schema.Boolean),
  title: Schema.optionalKey(ThreadChecklistTitle),
  preserveExistingState: Schema.optionalKey(Schema.Boolean),
  items: Schema.optionalKey(
    Schema.Array(ThreadChecklistToolItemDraft).check(
      Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEMS),
    ),
  ),
  updates: Schema.optionalKey(
    Schema.Array(ThreadChecklistMcpItemUpdate).check(
      Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEMS),
    ),
  ),
  itemIds: Schema.optionalKey(
    Schema.Array(ThreadChecklistItemId).check(Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEMS)),
  ),
  order: Schema.optionalKey(
    Schema.Array(ThreadChecklistReorderEntry).check(Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEMS)),
  ),
});

const readTool = Tool.make("t3_thread_checklist_read", {
  description:
    "Read a persistent checklist and the thread’s checklist index. Defaults to the current thread and primary list. Outside callers must pass local threadId. Select by checklistId. Returns items (open, needs_you, waiting, blocked, done), parentId for subtasks, sections, notes, details, revision and progress, or null if absent. showInChat displays a live card.",
  parameters: ThreadChecklistMcpReadInput,
  success: ThreadChecklistToolResult,
  failure: Schema.Union([McpCapabilityUnavailableError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [McpInvocationContext, ThreadChecklistService],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const updateTool = Tool.make("t3_thread_checklist_update", {
  description:
    "Manage a persistent checklist on the current or specified local thread (outside callers must pass threadId). checklistId defaults to primary. set replaces items. Keep preserveExistingState true (default) and omit status/checked to preserve checkoffs. add_items appends. set_title renames. These three create missing lists. update_items patches by itemId. Use needs_you for owner input, waiting for async work, blocked for a snag. Keep note short. details accepts 4000 characters or null to clear. Start bullets with a dash and space. Set parentId on items or updates to nest under a top-level item in this list, null to detach. Subtasks inherit section, not status. Omit parentId to preserve nesting. remove_items cascades and returns removedItemIds. reorder takes order or itemIds. Done sorts last among siblings. create_checklist requires title, optionally checklistId and items. clear deletes that list. showInChat displays a live card synced with the panel.",
  parameters: ThreadChecklistMcpUpdateInput,
  success: ThreadChecklistToolResult,
  failure: Schema.Union([McpCapabilityUnavailableError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [McpInvocationContext, ThreadManagementService, ThreadChecklistService],
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const ThreadChecklistToolkit = Toolkit.make(readTool, updateTool);

export const decodeThreadChecklistReadArguments = Schema.decodeUnknownEffect(
  Schema.toCodecJson(readTool.parametersSchema),
  { onExcessProperty: "error" },
);

export const decodeThreadChecklistUpdateArguments = Schema.decodeUnknownEffect(
  Schema.toCodecJson(updateTool.parametersSchema),
  { onExcessProperty: "error" },
);

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const mapChecklistError = Effect.fn("ThreadChecklistTools.mapChecklistError")(function* (
  service: Context.Service.Shape<typeof ThreadChecklistService>,
  threadId: ThreadId,
  checklistId: string | undefined,
  error: ThreadChecklistError,
  requestedItemIds?: ReadonlyArray<string>,
) {
  switch (error.code) {
    case "thread_not_found":
      return new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: `Thread '${threadId}' was not found on this environment. Checklists only cover threads hosted on this environment.`,
      });
    case "checklist_not_found": {
      if (checklistId === undefined) {
        return new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `No checklist exists for thread '${threadId}' yet. Use action='set' or action='add_items' to create one.`,
        });
      }
      const existing = yield* service.list(threadId).pipe(Effect.orElseSucceed(() => []));
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Checklist '${checklistId}' was not found on thread '${threadId}'. ${describeChecklistIds(existing)}`,
      });
    }
    case "duplicate_checklist_id":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Thread '${threadId}' already has a checklist '${checklistId}'. Pick another checklistId or omit it.`,
      });
    case "max_checklists_exceeded":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Thread checklist limit (${THREAD_CHECKLIST_MAX_CHECKLISTS}) reached. Delete a checklist with action='clear' first.`,
      });
    case "item_not_found": {
      if (requestedItemIds && requestedItemIds.length > 0) {
        const current = yield* service
          .get(threadId, checklistId)
          .pipe(Effect.orElseSucceed(() => null));
        if (current !== null) {
          const existingIds = new Set(current.items.map((item) => item.id));
          const missing = [...new Set(requestedItemIds.filter((id) => !existingIds.has(id)))];
          const available = current.items.slice(0, 10).map((item) => item.id);
          const availableSuffix =
            available.length > 0
              ? ` Available item IDs: ${available.join(", ")}${current.items.length > available.length ? ", ..." : ""}.`
              : " The checklist currently has no items.";
          if (missing.length > 0) {
            return new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Checklist item(s) not found: ${missing.join(", ")}.${availableSuffix}`,
            });
          }
        }
      }
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "Checklist item was not found. Call t3_thread_checklist_read to inspect current item IDs.",
      });
    }
    case "duplicate_item_id":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Duplicate checklist item ID in request or already present in this checklist on thread '${threadId}'.`,
      });
    case "max_items_exceeded":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Checklist item limit (${THREAD_CHECKLIST_MAX_ITEMS}) exceeded.`,
      });
    case "invalid_input":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    case "storage_unavailable":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  }
});

const describeChecklistIds = (checklists: ReadonlyArray<ThreadChecklist>) =>
  checklists.length === 0
    ? "The thread has no checklists."
    : `Available checklists: ${checklists
        .map((checklist) => `${checklist.checklistId} ("${checklist.title}")`)
        .join(", ")}.`;

/**
 * An update reply keeps every item so callers see IDs, order and statuses, but leaves out
 * details (up to 4,000 characters each) and restore placement. A read returns both.
 */
const withoutItemDetails = (checklist: ThreadChecklist) => {
  const detailsOmittedItemIds: Array<ThreadChecklistItemId> = [];
  const items = checklist.items.map(({ details, restorePlacement: _restorePlacement, ...item }) => {
    if (details !== undefined && details !== null) detailsOmittedItemIds.push(item.id);
    return item;
  });
  return { checklist: { ...checklist, items }, detailsOmittedItemIds };
};

const buildToolResult = Effect.fn("ThreadChecklistTools.buildToolResult")(function* (
  service: Context.Service.Shape<typeof ThreadChecklistService>,
  threadId: ThreadId,
  checklist: ThreadChecklist | null,
  options: { readonly showInChat?: boolean | undefined; readonly omitDetails?: boolean },
) {
  const checklists = yield* service.list(threadId).pipe(Effect.orElseSucceed(() => []));
  const slim =
    options.omitDetails === true && checklist !== null ? withoutItemDetails(checklist) : undefined;
  return {
    threadId,
    checklist: slim?.checklist ?? checklist,
    summary: summarizeThreadChecklist(checklist),
    checklists: checklists.map((entry, index) => ({
      checklistId: entry.checklistId,
      title: entry.title,
      primary: index === 0,
      revision: entry.revision,
      summary: summarizeThreadChecklist(entry),
    })),
    ...(options.showInChat === true && checklist !== null
      ? { threadChecklistCard: { threadId, checklistId: checklist.checklistId } }
      : {}),
    ...(slim !== undefined && slim.detailsOmittedItemIds.length > 0
      ? { detailsOmittedItemIds: slim.detailsOmittedItemIds }
      : {}),
  };
});

const resolveTargetThreadId = Effect.fn("ThreadChecklistTools.resolveTargetThreadId")(function* (
  explicitThreadId: ThreadId | undefined,
) {
  const caller = yield* requireMcpCapability("orchestration");
  const threadId = explicitThreadId ?? caller.thread?.threadId;
  if (threadId === undefined) {
    return yield* invalidRequest("Pass threadId; this client is not a T3 thread.");
  }
  return threadId;
});

const resolveStatusAndChecked = (
  status: ThreadChecklistItemStatus | undefined,
  checked: boolean | undefined,
): Effect.Effect<ThreadChecklistItemStatus | undefined, OrchestratorMcpFailure> => {
  if (status !== undefined && checked !== undefined) {
    return Effect.fail(
      invalidRequest("Specify either 'status' or 'checked' on a checklist item, not both."),
    );
  }
  if (status !== undefined) {
    return Effect.succeed(status);
  }
  if (checked !== undefined) {
    return Effect.succeed(checked ? "done" : "open");
  }
  return Effect.undefined;
};

const normalizeDraftItems = (
  items: ReadonlyArray<ThreadChecklistToolItemDraft>,
): Effect.Effect<ReadonlyArray<ThreadChecklistItemDraft>, OrchestratorMcpFailure> =>
  Effect.forEach(items, (draft) =>
    Effect.map(resolveStatusAndChecked(draft.status, draft.checked), (resolvedStatus) => ({
      ...(draft.id !== undefined ? { id: draft.id } : {}),
      text: draft.text,
      ...(resolvedStatus !== undefined ? { status: resolvedStatus } : {}),
      ...(draft.section !== undefined ? { section: draft.section } : {}),
      ...(draft.note !== undefined ? { note: draft.note } : {}),
      ...(draft.parentId !== undefined ? { parentId: draft.parentId } : {}),
      ...(draft.details !== undefined ? { details: draft.details } : {}),
    })),
  );

export const layer = McpToolAccess.toLayer(ThreadChecklistToolkit, {
  t3_thread_checklist_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const threadId = yield* resolveTargetThreadId(input.threadId);
      const service = yield* ThreadChecklistService;
      const checklist = yield* (
        input.threadId !== undefined
          ? service.getForExistingThread(threadId, input.checklistId)
          : service.get(threadId, input.checklistId)
      ).pipe(
        Effect.catch((error) =>
          mapChecklistError(service, threadId, input.checklistId, error).pipe(
            Effect.flatMap(Effect.fail),
          ),
        ),
      );
      if (checklist === null && input.checklistId !== undefined) {
        return yield* mapChecklistError(
          service,
          threadId,
          input.checklistId,
          new ThreadChecklistError({ code: "checklist_not_found" }),
        ).pipe(Effect.flatMap(Effect.fail));
      }
      return yield* buildToolResult(service, threadId, checklist, {
        showInChat: input.showInChat,
      });
    }),
  ),
  t3_thread_checklist_update: McpToolAccess.writesThreads(
    (input) => (input.threadId === undefined ? [] : [input.threadId]),
    (input) =>
      Effect.gen(function* () {
        const threadId = yield* resolveTargetThreadId(input.threadId);
        const service = yield* ThreadChecklistService;
        const checklistId = input.checklistId;
        const target = checklistId !== undefined ? { checklistId } : {};
        const mapError = (requestedItemIds?: ReadonlyArray<string>) =>
          Effect.catch((error: ThreadChecklistError) =>
            mapChecklistError(service, threadId, checklistId, error, requestedItemIds).pipe(
              Effect.flatMap(Effect.fail),
            ),
          );
        const result = (checklist: ThreadChecklist | null) =>
          buildToolResult(service, threadId, checklist, {
            showInChat: input.showInChat,
            omitDetails: true,
          });

        switch (input.action) {
          case "set": {
            if (input.items === undefined) {
              return yield* invalidRequest("Action 'set' requires an 'items' array.");
            }
            const normalizedItems = yield* normalizeDraftItems(input.items);
            const checklist = yield* service
              .upsert({
                threadId,
                ...target,
                ...(input.title !== undefined ? { title: input.title } : {}),
                items: normalizedItems,
                preserveExistingState: input.preserveExistingState ?? true,
              })
              .pipe(mapError());
            return yield* result(checklist);
          }
          case "add_items": {
            if (!input.items || input.items.length === 0) {
              return yield* invalidRequest(
                "Action 'add_items' requires a non-empty 'items' array.",
              );
            }
            const normalizedItems = yield* normalizeDraftItems(input.items);
            const checklist = yield* service
              .addItems({
                threadId,
                ...target,
                ...(input.title !== undefined ? { title: input.title } : {}),
                items: normalizedItems,
              })
              .pipe(mapError());
            return yield* result(checklist);
          }
          case "update_items": {
            if (!input.updates || input.updates.length === 0) {
              return yield* invalidRequest(
                "Action 'update_items' requires a non-empty 'updates' array.",
              );
            }
            const patches = yield* Effect.forEach(input.updates, (patch) =>
              Effect.map(resolveStatusAndChecked(patch.status, patch.checked), (status) => ({
                itemId: patch.itemId,
                ...(patch.text !== undefined ? { text: patch.text } : {}),
                ...(status !== undefined ? { status } : {}),
                ...(patch.section !== undefined ? { section: patch.section } : {}),
                ...(patch.note !== undefined ? { note: patch.note } : {}),
                ...(patch.parentId !== undefined ? { parentId: patch.parentId } : {}),
                ...(patch.details !== undefined ? { details: patch.details } : {}),
              })),
            );
            const checklist = yield* service
              .updateItems({ threadId, ...target, updates: patches })
              .pipe(mapError(patches.map((patch) => patch.itemId)));
            return yield* result(checklist);
          }
          case "remove_items": {
            if (!input.itemIds || input.itemIds.length === 0) {
              return yield* invalidRequest(
                "Action 'remove_items' requires a non-empty 'itemIds' array.",
              );
            }
            const { checklist, removedItemIds } = yield* service
              .removeItems({ threadId, ...target, itemIds: input.itemIds })
              .pipe(mapError(input.itemIds));
            return { ...(yield* result(checklist)), removedItemIds };
          }
          case "reorder": {
            const order = input.order ?? input.itemIds?.map((itemId) => ({ itemId })) ?? undefined;
            if (!order || order.length === 0) {
              return yield* invalidRequest("Action 'reorder' requires 'order' or 'itemIds'.");
            }
            const checklist = yield* service
              .reorderItems({ threadId, ...target, order })
              .pipe(mapError(order.map((entry) => entry.itemId)));
            return yield* result(checklist);
          }
          case "set_title": {
            if (input.title === undefined) {
              return yield* invalidRequest("Action 'set_title' requires 'title'.");
            }
            const checklist = yield* service
              .setTitle({ threadId, ...target, title: input.title })
              .pipe(mapError());
            return yield* result(checklist);
          }
          case "create_checklist": {
            if (input.title === undefined) {
              return yield* invalidRequest("Action 'create_checklist' requires 'title'.");
            }
            const normalizedItems =
              input.items === undefined ? undefined : yield* normalizeDraftItems(input.items);
            const checklist = yield* service
              .create({
                threadId,
                ...target,
                title: input.title,
                ...(normalizedItems !== undefined ? { items: normalizedItems } : {}),
              })
              .pipe(mapError());
            return yield* result(checklist);
          }
          case "clear": {
            const cleared = yield* service.clear(threadId, checklistId).pipe(mapError());
            if (!cleared.cleared && checklistId !== undefined) {
              return yield* mapChecklistError(
                service,
                threadId,
                checklistId,
                new ThreadChecklistError({ code: "checklist_not_found" }),
              ).pipe(Effect.flatMap(Effect.fail));
            }
            const remaining = yield* result(null);
            return {
              ...remaining,
              cleared: cleared.cleared,
              ...(cleared.checklistId !== undefined
                ? { clearedChecklistId: cleared.checklistId }
                : {}),
            };
          }
        }
      }),
    { allowUnattachedConversation: true },
  ),
});
