import {
  THREAD_CHECKLIST_RPC_METHODS,
  type ThreadChecklistAddItemInput,
  type ThreadChecklistClearInput,
  ThreadChecklistError,
  type ThreadChecklistGetInput,
  type ThreadChecklistRemoveItemInput,
  type ThreadChecklistReorderItemsInput,
  type ThreadChecklistSetTitleInput,
  type ThreadChecklistUpdateItemInput,
  type ThreadChecklistUpsertInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ThreadChecklistService } from "./ThreadChecklistService.ts";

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
        : service.get(input.threadId).pipe(
            Effect.map((checklist) => ({
              threadId: input.threadId,
              checklist,
            })),
          ),
    [THREAD_CHECKLIST_RPC_METHODS.subscribe]: (input: ThreadChecklistGetInput) =>
      service === undefined ? Stream.fromEffect(unavailable) : service.subscribe(input.threadId),
    [THREAD_CHECKLIST_RPC_METHODS.upsert]: (input: ThreadChecklistUpsertInput) =>
      service?.upsert(input) ?? unavailable,
    [THREAD_CHECKLIST_RPC_METHODS.addItem]: (input: ThreadChecklistAddItemInput) =>
      service?.addItem(input) ?? unavailable,
    [THREAD_CHECKLIST_RPC_METHODS.updateItem]: (input: ThreadChecklistUpdateItemInput) =>
      service?.updateItem(input) ?? unavailable,
    [THREAD_CHECKLIST_RPC_METHODS.removeItem]: (input: ThreadChecklistRemoveItemInput) =>
      service?.removeItem(input) ?? unavailable,
    [THREAD_CHECKLIST_RPC_METHODS.reorderItems]: (input: ThreadChecklistReorderItemsInput) =>
      service?.reorderItems(input) ?? unavailable,
    [THREAD_CHECKLIST_RPC_METHODS.setTitle]: (input: ThreadChecklistSetTitleInput) =>
      service?.setTitle(input) ?? unavailable,
    [THREAD_CHECKLIST_RPC_METHODS.clear]: (input: ThreadChecklistClearInput) =>
      service?.clear(input.threadId) ?? unavailable,
  };
});
