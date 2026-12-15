import {
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  summarizeThreadChecklist,
  THREAD_CHECKLIST_MAX_ITEMS,
  ThreadChecklist,
  type ThreadChecklistError,
  ThreadChecklistItemDraft,
  ThreadChecklistItemId,
  ThreadChecklistItemStatus,
  ThreadChecklistItemText,
  ThreadChecklistNote,
  ThreadChecklistReorderEntry,
  ThreadChecklistSection,
  ThreadChecklistSummary,
  ThreadChecklistTitle,
  ThreadId,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  hiddenFromOutsideClients,
  McpInvocationContext,
  requireMcpCapability,
  requireThreadScope,
} from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ThreadChecklistService } from "./ThreadChecklistService.ts";

const ThreadChecklistMcpReadInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
});

const ThreadChecklistMcpResult = Schema.Struct({
  threadId: ThreadId,
  checklist: Schema.NullOr(ThreadChecklist),
  summary: ThreadChecklistSummary,
  cleared: Schema.optionalKey(Schema.Boolean),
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
    Schema.Array(ThreadChecklistItemDraft).check(Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEMS)),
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
    "Read the persistent checklist attached to the current thread (or a specified local threadId). Returns the checklist items, sections, statuses (open, done, waiting, blocked), notes, revision, and progress summary, or null when the thread has no checklist yet.",
  parameters: ThreadChecklistMcpReadInput,
  success: ThreadChecklistMcpResult,
  failure: Schema.Union([McpCapabilityUnavailableError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [McpInvocationContext, ThreadChecklistService],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients);

const updateTool = Tool.make("t3_thread_checklist_update", {
  description:
    "Create or update the persistent checklist attached to the current thread (or a specified local threadId). Use this instead of throwaway HTML checklists for actionable task lists the user checks off over time. Actions: 'set' creates or replaces items (preserveExistingState defaults to true so user checkoffs are kept when IDs or text match); 'add_items' appends items; 'update_items' patches item text/status/checked/section/note by itemId; 'remove_items' removes itemIds; 'reorder' reorders items via order or itemIds; 'set_title' renames the checklist; 'clear' removes the checklist.",
  parameters: ThreadChecklistMcpUpdateInput,
  success: ThreadChecklistMcpResult,
  failure: Schema.Union([McpCapabilityUnavailableError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [McpInvocationContext, ThreadManagementService, ThreadChecklistService],
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients);

export const ThreadChecklistToolkit = Toolkit.make(readTool, updateTool);

const toMcpFailure = (error: ThreadChecklistError): OrchestratorMcpFailure => {
  switch (error.code) {
    case "thread_not_found":
      return new OrchestratorMcpFailure({ code: "thread_not_found", message: error.message });
    case "checklist_not_found":
    case "item_not_found":
    case "duplicate_item_id":
    case "max_items_exceeded":
    case "invalid_input":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    case "storage_unavailable":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  }
};

const resolveTargetThreadId = Effect.fn("ThreadChecklistTools.resolveTargetThreadId")(function* (
  toolName: string,
  explicitThreadId: ThreadId | undefined,
) {
  const caller = yield* requireMcpCapability("orchestration");
  if (explicitThreadId !== undefined) {
    return explicitThreadId;
  }
  const scope = yield* requireThreadScope(caller, toolName);
  return scope.thread.threadId;
});

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const layer = McpToolAccess.toLayer(ThreadChecklistToolkit, {
  t3_thread_checklist_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const threadId = yield* resolveTargetThreadId("t3_thread_checklist_read", input.threadId);
      const service = yield* ThreadChecklistService;
      const checklist = yield* service.get(threadId).pipe(Effect.mapError(toMcpFailure));
      return {
        threadId,
        checklist,
        summary: summarizeThreadChecklist(checklist),
      };
    }),
  ),
  t3_thread_checklist_update: McpToolAccess.actsAsCaller(
    (input) =>
      Effect.gen(function* () {
        const threadId = yield* resolveTargetThreadId("t3_thread_checklist_update", input.threadId);
        const service = yield* ThreadChecklistService;

        switch (input.action) {
          case "set": {
            if (input.items === undefined) {
              return yield* invalidRequest("Action 'set' requires an 'items' array.");
            }
            const checklist = yield* service
              .upsert({
                threadId,
                ...(input.title !== undefined ? { title: input.title } : {}),
                items: input.items,
                preserveExistingState: input.preserveExistingState ?? true,
              })
              .pipe(Effect.mapError(toMcpFailure));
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
            const checklist = yield* service
              .addItems({
                threadId,
                ...(input.title !== undefined ? { title: input.title } : {}),
                items: input.items,
              })
              .pipe(Effect.mapError(toMcpFailure));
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
            const patches = input.updates.map((patch) => {
              const status =
                patch.status ??
                (patch.checked !== undefined ? (patch.checked ? "done" : "open") : undefined);
              return {
                itemId: patch.itemId,
                ...(patch.text !== undefined ? { text: patch.text } : {}),
                ...(status !== undefined ? { status } : {}),
                ...(patch.section !== undefined ? { section: patch.section } : {}),
                ...(patch.note !== undefined ? { note: patch.note } : {}),
              };
            });
            const checklist = yield* service
              .updateItems({ threadId, updates: patches })
              .pipe(Effect.mapError(toMcpFailure));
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
              .pipe(Effect.mapError(toMcpFailure));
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
              .pipe(Effect.mapError(toMcpFailure));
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
              .pipe(Effect.mapError(toMcpFailure));
            return {
              threadId,
              checklist,
              summary: summarizeThreadChecklist(checklist),
            };
          }
          case "clear": {
            const result = yield* service.clear(threadId).pipe(Effect.mapError(toMcpFailure));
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
