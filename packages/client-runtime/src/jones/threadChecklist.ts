import {
  THREAD_CHECKLIST_RPC_METHODS,
  ThreadChecklistError,
  type ExecutionEnvironmentDescriptor,
  type ThreadChecklist,
  type ThreadChecklistItem,
  type ThreadChecklistItemStatus,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { requestGuarded } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createEnvironmentRpcCommand } from "../state/runtime.ts";
import { createLiveEnvironmentRpcSubscriptionAtomFamily } from "./liveSubscription.ts";

export const supportsThreadChecklists = (
  environment: Pick<ExecutionEnvironmentDescriptor, "capabilities"> | null | undefined,
): boolean => environment?.capabilities?.supportsThreadChecklists === true;

const unavailable = () => new ThreadChecklistError({ code: "storage_unavailable" });

const validateSession = (session: RpcSession) =>
  session.initialConfig.pipe(
    Effect.mapError(unavailable),
    Effect.flatMap(({ environment }) =>
      supportsThreadChecklists(environment) ? Effect.void : Effect.fail(unavailable()),
    ),
  );

export type ThreadChecklistFilter = "all" | "remaining" | "attention" | "done";

export interface ThreadChecklistSectionGroup {
  readonly key: string;
  readonly section: string | null;
  readonly items: ReadonlyArray<ThreadChecklistItem>;
  readonly doneCount: number;
}

export function nextToggledChecklistStatus(
  status: ThreadChecklistItemStatus,
): ThreadChecklistItemStatus {
  return status === "done" ? "open" : "done";
}

export function filterThreadChecklistItems(
  items: ReadonlyArray<ThreadChecklistItem>,
  filter: ThreadChecklistFilter,
): ReadonlyArray<ThreadChecklistItem> {
  switch (filter) {
    case "all":
      return items;
    case "remaining":
      return items.filter((item) => item.status !== "done");
    case "attention":
      return items.filter((item) => item.status === "waiting" || item.status === "blocked");
    case "done":
      return items.filter((item) => item.status === "done");
  }
}

export function groupThreadChecklistItems(
  items: ReadonlyArray<ThreadChecklistItem>,
): ReadonlyArray<ThreadChecklistSectionGroup> {
  const groups = new Map<string, { section: string | null; items: Array<ThreadChecklistItem> }>();
  for (const item of items) {
    const key = item.section === null ? "__unsectioned__" : `section:${item.section}`;
    const existing = groups.get(key);
    if (existing !== undefined) {
      existing.items.push(item);
    } else {
      groups.set(key, { section: item.section, items: [item] });
    }
  }
  const result: Array<ThreadChecklistSectionGroup> = [];
  for (const [key, group] of groups) {
    result.push({
      key,
      section: group.section,
      items: group.items,
      doneCount: group.items.filter((item) => item.status === "done").length,
    });
  }
  return result;
}

export function distinctChecklistSections(
  items: ReadonlyArray<ThreadChecklistItem>,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const sections: Array<string> = [];
  for (const item of items) {
    if (item.section !== null && !seen.has(item.section)) {
      seen.add(item.section);
      sections.push(item.section);
    }
  }
  return sections;
}

export function createThreadChecklistAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    subscription: createLiveEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "jones:thread-checklist:subscribe",
      tag: THREAD_CHECKLIST_RPC_METHODS.subscribe,
      idleTtlMs: 30_000,
      transform: (events) =>
        events.pipe(Stream.map((event): ThreadChecklist | null => event.checklist)),
    }),
    addItem: createEnvironmentRpcCommand(runtime, {
      label: "jones:thread-checklist:add-item",
      tag: THREAD_CHECKLIST_RPC_METHODS.addItem,
      execute: (input) =>
        requestGuarded(THREAD_CHECKLIST_RPC_METHODS.addItem, input, { validateSession }),
    }),
    updateItem: createEnvironmentRpcCommand(runtime, {
      label: "jones:thread-checklist:update-item",
      tag: THREAD_CHECKLIST_RPC_METHODS.updateItem,
      execute: (input) =>
        requestGuarded(THREAD_CHECKLIST_RPC_METHODS.updateItem, input, { validateSession }),
    }),
    removeItem: createEnvironmentRpcCommand(runtime, {
      label: "jones:thread-checklist:remove-item",
      tag: THREAD_CHECKLIST_RPC_METHODS.removeItem,
      execute: (input) =>
        requestGuarded(THREAD_CHECKLIST_RPC_METHODS.removeItem, input, { validateSession }),
    }),
    reorderItems: createEnvironmentRpcCommand(runtime, {
      label: "jones:thread-checklist:reorder-items",
      tag: THREAD_CHECKLIST_RPC_METHODS.reorderItems,
      execute: (input) =>
        requestGuarded(THREAD_CHECKLIST_RPC_METHODS.reorderItems, input, { validateSession }),
    }),
    setTitle: createEnvironmentRpcCommand(runtime, {
      label: "jones:thread-checklist:set-title",
      tag: THREAD_CHECKLIST_RPC_METHODS.setTitle,
      execute: (input) =>
        requestGuarded(THREAD_CHECKLIST_RPC_METHODS.setTitle, input, { validateSession }),
    }),
    clear: createEnvironmentRpcCommand(runtime, {
      label: "jones:thread-checklist:clear",
      tag: THREAD_CHECKLIST_RPC_METHODS.clear,
      execute: (input) =>
        requestGuarded(THREAD_CHECKLIST_RPC_METHODS.clear, input, { validateSession }),
    }),
  };
}
