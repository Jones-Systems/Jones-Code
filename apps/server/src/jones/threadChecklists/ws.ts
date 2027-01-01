import {
  type ThreadChecklist,
  type ThreadChecklistAddItemInput,
  type ThreadChecklistEvent,
  type ThreadChecklistClearInput,
  type ThreadChecklistCreateInput,
  ThreadChecklistError,
  type ThreadChecklistGetInput,
  type ThreadChecklistRemoveItemInput,
  type ThreadChecklistReorderItemsInput,
  type ThreadChecklistSetTitleInput,
  type ThreadChecklistUpdateItemInput,
  type ThreadChecklistUpsertInput,
} from "@t3tools/contracts/jones/threadChecklist";
import { THREAD_CHECKLIST_RPC_METHODS } from "@t3tools/contracts/jones/threadChecklistRpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { legacyChecklistStatus, ThreadChecklistService } from "./ThreadChecklistService.ts";

// Project only at the RPC boundary. Legacy clients see owner requests as unfinished work.
const checklistForClient =
  (input: ThreadChecklistGetInput) =>
  (list: ThreadChecklist): ThreadChecklist =>
    input.acceptsEnhancedChecklist
      ? list
      : {
          ...list,
          items: list.items.map(({ details: _details, ...item }) => ({
            ...item,
            status: legacyChecklistStatus(item.status),
          })),
        };

const snapshotForClient =
  (input: ThreadChecklistGetInput) =>
  (event: ThreadChecklistEvent): ThreadChecklistEvent => {
    if (input.acceptsEnhancedChecklist) return event;
    const project = checklistForClient(input);
    const checklists = event.checklists?.map(project);
    return {
      ...event,
      checklist: checklists?.[0] ?? (event.checklist && project(event.checklist)),
      ...(checklists ? { checklists } : {}),
    };
  };

/**
 * Reduced server fixtures may share the RPC group without providing checklist persistence.
 */
export const threadChecklistRpcHandlers = Effect.fn("threadChecklistRpcHandlers")(function* () {
  const service = Option.getOrUndefined(yield* Effect.serviceOption(ThreadChecklistService));
  const unavailable = Effect.fail(new ThreadChecklistError({ code: "storage_unavailable" }));

  return {
    [THREAD_CHECKLIST_RPC_METHODS.get]: (input: ThreadChecklistGetInput) =>
      service === undefined
        ? unavailable
        : service.list(input.threadId).pipe(
            Effect.map((lists) => lists.map(checklistForClient(input))),
            Effect.map((checklists) => ({
              threadId: input.threadId,
              checklist: checklists[0] ?? null,
              checklists,
            })),
          ),
    [THREAD_CHECKLIST_RPC_METHODS.subscribe]: (input: ThreadChecklistGetInput) =>
      service === undefined
        ? Stream.fromEffect(unavailable)
        : service.subscribe(input.threadId).pipe(Stream.map(snapshotForClient(input))),
    [THREAD_CHECKLIST_RPC_METHODS.upsert]: (input: ThreadChecklistUpsertInput) =>
      service
        ?.upsert(input, { protectNesting: true })
        .pipe(Effect.map(checklistForClient(input))) ?? unavailable,
    [THREAD_CHECKLIST_RPC_METHODS.addItem]: (input: ThreadChecklistAddItemInput) =>
      service
        ?.addItem(input, { legacyUndo: !input.acceptsEnhancedChecklist })
        .pipe(Effect.map(checklistForClient(input))) ?? unavailable,
    [THREAD_CHECKLIST_RPC_METHODS.updateItem]: (input: ThreadChecklistUpdateItemInput) =>
      service?.updateItem(input).pipe(Effect.map(checklistForClient(input))) ?? unavailable,
    [THREAD_CHECKLIST_RPC_METHODS.removeItem]: (input: ThreadChecklistRemoveItemInput) =>
      service
        ?.removeItem(input, { legacyUndo: !input.acceptsEnhancedChecklist })
        .pipe(Effect.map(checklistForClient(input))) ?? unavailable,
    [THREAD_CHECKLIST_RPC_METHODS.reorderItems]: (input: ThreadChecklistReorderItemsInput) =>
      service?.reorderItems(input).pipe(Effect.map(checklistForClient(input))) ?? unavailable,
    [THREAD_CHECKLIST_RPC_METHODS.setTitle]: (input: ThreadChecklistSetTitleInput) =>
      service?.setTitle(input).pipe(Effect.map(checklistForClient(input))) ?? unavailable,
    [THREAD_CHECKLIST_RPC_METHODS.clear]: (input: ThreadChecklistClearInput) =>
      service?.clear(input.threadId, input.checklistId) ?? unavailable,
    [THREAD_CHECKLIST_RPC_METHODS.create]: (input: ThreadChecklistCreateInput) =>
      service?.create(input).pipe(Effect.map(checklistForClient(input))) ?? unavailable,
  };
});
