import {
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  summarizeThreadChecklist,
  THREAD_CHECKLIST_MAX_ITEMS,
  type ThreadChecklistError,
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
  ThreadId,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { McpInvocationContext, requireMcpCapability } from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ThreadChecklistService } from "./ThreadChecklistService.ts";

const ThreadChecklistMcpReadInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
});

const ThreadChecklistMcpItemUpdate = Schema.Struct({
  itemId: ThreadChecklistItemId,
  text: Schema.optionalKey(ThreadChecklistItemText),
  status: Schema.optionalKey(ThreadChecklistItemStatus),
  checked: Schema.optionalKey(Schema.Boolean),
  section: Schema.optionalKey(Schema.NullOr(ThreadChecklistSection)),
  note: Schema.optionalKey(Schema.NullOr(ThreadChecklistNote)),
});

const ThreadChecklistMcpUpdateInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  action: Schema.Literals([
    "set",
    "add_items",
    "update_items",
    "remove_items",
    "reorder",
    "set_title",
    "clear",
  ]),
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
    "Read the persistent checklist attached to the current thread (or a specified local threadId; outside clients must pass threadId). Returns checklist items, sections, statuses (open, done, waiting, blocked), notes, revision, and progress summary, or null when the thread has no checklist yet.",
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
    "Create or update the persistent checklist attached to the current thread (or a specified local threadId; outside clients must pass threadId). Use this instead of throwaway HTML checklists for actionable task lists the user checks off over time. Actions: 'set' creates or replaces items (preserveExistingState defaults to true; omit status/checked on 'set' items to preserve existing checkoffs and use 'update_items' to change state); 'add_items' appends items; 'update_items' patches item text/status/checked/section/note by itemId; 'remove_items' removes itemIds; 'reorder' reorders items via order or itemIds; 'set_title' renames the checklist; 'clear' removes the checklist.",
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
  error: ThreadChecklistError,
  requestedItemIds?: ReadonlyArray<string>,
) {
  switch (error.code) {
    case "thread_not_found":
      return new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: `Thread '${threadId}' was not found on this environment. Checklists only cover threads hosted on this environment.`,
      });
    case "checklist_not_found":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `No checklist exists for thread '${threadId}' yet. Use action='set' or action='add_items' to create one.`,
      });
    case "item_not_found": {
      if (requestedItemIds && requestedItemIds.length > 0) {
        const current = yield* service.get(threadId).pipe(Effect.orElseSucceed(() => null));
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
        message: `Duplicate checklist item ID in request or already present on thread '${threadId}'.`,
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
    })),
  );

export const layer = McpToolAccess.toLayer(ThreadChecklistToolkit, {
  t3_thread_checklist_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const threadId = yield* resolveTargetThreadId(input.threadId);
      const service = yield* ThreadChecklistService;
      const checklist = yield* (
        input.threadId !== undefined
          ? service.getForExistingThread(threadId)
          : service.get(threadId)
      ).pipe(
        Effect.catch((error) =>
          mapChecklistError(service, threadId, error).pipe(Effect.flatMap(Effect.fail)),
        ),
      );
      return {
        threadId,
        checklist,
        summary: summarizeThreadChecklist(checklist),
      };
    }),
  ),
  t3_thread_checklist_update: McpToolAccess.writesThreads(
    (input) => (input.threadId === undefined ? [] : [input.threadId]),
    (input) =>
      Effect.gen(function* () {
        const threadId = yield* resolveTargetThreadId(input.threadId);
        const service = yield* ThreadChecklistService;
        const mapError = (requestedItemIds?: ReadonlyArray<string>) =>
          Effect.catch((error: ThreadChecklistError) =>
            mapChecklistError(service, threadId, error, requestedItemIds).pipe(
              Effect.flatMap(Effect.fail),
            ),
          );

        switch (input.action) {
          case "set": {
            if (input.items === undefined) {
              return yield* invalidRequest("Action 'set' requires an 'items' array.");
            }
            const normalizedItems = yield* normalizeDraftItems(input.items);
            const checklist = yield* service
              .upsert({
                threadId,
                ...(input.title !== undefined ? { title: input.title } : {}),
                items: normalizedItems,
                preserveExistingState: input.preserveExistingState ?? true,
              })
              .pipe(mapError());
            return {
              threadId,
              checklist,
              summary: summarizeThreadChecklist(checklist),
            };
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
                ...(input.title !== undefined ? { title: input.title } : {}),
                items: normalizedItems,
              })
              .pipe(mapError());
            return {
              threadId,
              checklist,
              summary: summarizeThreadChecklist(checklist),
            };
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
              })),
            );
            const checklist = yield* service
              .updateItems({ threadId, updates: patches })
              .pipe(mapError(patches.map((patch) => patch.itemId)));
            return {
              threadId,
              checklist,
              summary: summarizeThreadChecklist(checklist),
            };
          }
          case "remove_items": {
            if (!input.itemIds || input.itemIds.length === 0) {
              return yield* invalidRequest(
                "Action 'remove_items' requires a non-empty 'itemIds' array.",
              );
            }
            const checklist = yield* service
              .removeItems({ threadId, itemIds: input.itemIds })
              .pipe(mapError(input.itemIds));
            return {
              threadId,
              checklist,
              summary: summarizeThreadChecklist(checklist),
            };
          }
          case "reorder": {
            const order = input.order ?? input.itemIds?.map((itemId) => ({ itemId })) ?? undefined;
            if (!order || order.length === 0) {
              return yield* invalidRequest("Action 'reorder' requires 'order' or 'itemIds'.");
            }
            const checklist = yield* service
              .reorderItems({ threadId, order })
              .pipe(mapError(order.map((entry) => entry.itemId)));
            return {
              threadId,
              checklist,
              summary: summarizeThreadChecklist(checklist),
            };
          }
          case "set_title": {
            if (input.title === undefined) {
              return yield* invalidRequest("Action 'set_title' requires 'title'.");
            }
            const checklist = yield* service
              .setTitle({ threadId, title: input.title })
              .pipe(mapError());
            return {
              threadId,
              checklist,
              summary: summarizeThreadChecklist(checklist),
            };
          }
          case "clear": {
            const result = yield* service.clear(threadId).pipe(mapError());
            return {
              threadId,
              checklist: null,
              summary: summarizeThreadChecklist(null),
              cleared: result.cleared,
            };
          }
        }
      }),
    { allowUnattachedConversation: true },
  ),
});
