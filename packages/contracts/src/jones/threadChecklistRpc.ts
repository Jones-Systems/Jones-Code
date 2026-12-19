import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  ThreadChecklist,
  ThreadChecklistAddItemInput,
  ThreadChecklistClearInput,
  ThreadChecklistClearResult,
  ThreadChecklistCreateInput,
  ThreadChecklistError,
  ThreadChecklistEvent,
  ThreadChecklistGetInput,
  ThreadChecklistGetResult,
  ThreadChecklistRemoveItemInput,
  ThreadChecklistReorderItemsInput,
  ThreadChecklistSetTitleInput,
  ThreadChecklistUpdateItemInput,
  ThreadChecklistUpsertInput,
} from "./threadChecklist.ts";

export const THREAD_CHECKLIST_RPC_METHODS = {
  get: "threadChecklist.get",
  subscribe: "threadChecklist.subscribe",
  upsert: "threadChecklist.upsert",
  addItem: "threadChecklist.addItem",
  updateItem: "threadChecklist.updateItem",
  removeItem: "threadChecklist.removeItem",
  reorderItems: "threadChecklist.reorderItems",
  setTitle: "threadChecklist.setTitle",
  clear: "threadChecklist.clear",
  create: "threadChecklist.create",
} as const;

const checklistError = Schema.Union([ThreadChecklistError, EnvironmentAuthorizationError]);

export const ThreadChecklistGetRpc = Rpc.make(THREAD_CHECKLIST_RPC_METHODS.get, {
  payload: ThreadChecklistGetInput,
  success: ThreadChecklistGetResult,
  error: checklistError,
});

export const ThreadChecklistSubscribeRpc = Rpc.make(THREAD_CHECKLIST_RPC_METHODS.subscribe, {
  payload: ThreadChecklistGetInput,
  success: ThreadChecklistEvent,
  error: checklistError,
  stream: true,
});

export const ThreadChecklistUpsertRpc = Rpc.make(THREAD_CHECKLIST_RPC_METHODS.upsert, {
  payload: ThreadChecklistUpsertInput,
  success: ThreadChecklist,
  error: checklistError,
});

export const ThreadChecklistAddItemRpc = Rpc.make(THREAD_CHECKLIST_RPC_METHODS.addItem, {
  payload: ThreadChecklistAddItemInput,
  success: ThreadChecklist,
  error: checklistError,
});

export const ThreadChecklistUpdateItemRpc = Rpc.make(THREAD_CHECKLIST_RPC_METHODS.updateItem, {
  payload: ThreadChecklistUpdateItemInput,
  success: ThreadChecklist,
  error: checklistError,
});

export const ThreadChecklistRemoveItemRpc = Rpc.make(THREAD_CHECKLIST_RPC_METHODS.removeItem, {
  payload: ThreadChecklistRemoveItemInput,
  success: ThreadChecklist,
  error: checklistError,
});

export const ThreadChecklistReorderItemsRpc = Rpc.make(THREAD_CHECKLIST_RPC_METHODS.reorderItems, {
  payload: ThreadChecklistReorderItemsInput,
  success: ThreadChecklist,
  error: checklistError,
});

export const ThreadChecklistSetTitleRpc = Rpc.make(THREAD_CHECKLIST_RPC_METHODS.setTitle, {
  payload: ThreadChecklistSetTitleInput,
  success: ThreadChecklist,
  error: checklistError,
});

export const ThreadChecklistClearRpc = Rpc.make(THREAD_CHECKLIST_RPC_METHODS.clear, {
  payload: ThreadChecklistClearInput,
  success: ThreadChecklistClearResult,
  error: checklistError,
});

export const ThreadChecklistCreateRpc = Rpc.make(THREAD_CHECKLIST_RPC_METHODS.create, {
  payload: ThreadChecklistCreateInput,
  success: ThreadChecklist,
  error: checklistError,
});
