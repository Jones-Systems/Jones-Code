import {
  applyOptimisticThreadChecklistStatuses,
  nextToggledChecklistStatus,
} from "@t3tools/client-runtime/jones/thread-checklist";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  ThreadChecklist,
  ThreadChecklistItem,
  ThreadChecklistItemStatus,
} from "@t3tools/contracts/jones/threadChecklist";
import { useGT } from "gt-react";
import { AlertCircleIcon, CheckIcon, ClockIcon } from "lucide-react";
import { type Ref, useState } from "react";

import { toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { useThreadChecklistActions } from "./atoms";

/** `checklistId: null` targets the thread's primary checklist (creating it when there is none). */
export interface ThreadChecklistCallbacks {
  readonly onAddItem: (input: {
    readonly checklistId: string | null;
    readonly id?: string;
    readonly text: string;
    readonly status: ThreadChecklistItemStatus;
    readonly section?: string;
    readonly note?: string;
    readonly position?: number;
  }) => Promise<boolean>;
  readonly onUpdateItem: (input: {
    readonly checklistId: string | null;
    readonly itemId: string;
    readonly text?: string;
    readonly status?: ThreadChecklistItemStatus;
    readonly section?: string | null;
    readonly note?: string | null;
  }) => Promise<boolean>;
  readonly onRemoveItem: (input: {
    readonly checklistId: string | null;
    readonly itemId: string;
  }) => Promise<boolean>;
  readonly onReorderItems: (input: {
    readonly checklistId: string | null;
    readonly order: ReadonlyArray<{ readonly itemId: string; readonly section: string | null }>;
  }) => Promise<boolean>;
  readonly onSetTitle: (input: {
    readonly checklistId: string | null;
    readonly title: string;
  }) => Promise<boolean>;
  readonly onClear: (input: { readonly checklistId: string | null }) => Promise<boolean>;
  /** Resolves to the new checklist's ID, or null when it could not be created. */
  readonly onCreateChecklist: (input: { readonly title: string }) => Promise<string | null>;
}

/**
 * Soft Surface checkbox: a checked box is a neutral filled surface with a foreground check,
 * never a coloured fill. Waiting and blocked items keep a tinted outline while unchecked.
 */
export function ChecklistCheckbox({
  item,
  disabled,
  onToggle,
  ref,
}: {
  readonly item: Pick<ThreadChecklistItem, "text" | "status">;
  readonly disabled: boolean;
  readonly onToggle: () => void;
  readonly ref?: Ref<HTMLButtonElement>;
}) {
  const gt = useGT();
  const isDone = item.status === "done";
  return (
    <button
      ref={ref}
      type="button"
      role="checkbox"
      aria-checked={isDone}
      aria-label={isDone ? gt`Mark "${item.text}" as open` : gt`Mark "${item.text}" as done`}
      data-checklist-checkbox={isDone ? "checked" : "unchecked"}
      disabled={disabled}
      onClick={onToggle}
      className={cn(
        "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        isDone
          ? "border-border bg-secondary text-foreground hover:border-foreground/40"
          : item.status === "blocked"
            ? "border-destructive/60 bg-destructive/5 hover:border-destructive"
            : item.status === "waiting"
              ? "border-warning/60 bg-warning/5 hover:border-warning"
              : "border-muted-foreground/45 bg-background hover:border-foreground/70",
        disabled && "cursor-default opacity-70",
      )}
    >
      {isDone ? <CheckIcon aria-hidden className="size-3" strokeWidth={2.75} /> : null}
    </button>
  );
}

export function ChecklistStatusBadge({ status }: { readonly status: ThreadChecklistItemStatus }) {
  const gt = useGT();
  if (status === "waiting") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-1.5 py-0.5 text-3xs font-medium text-warning">
        <ClockIcon aria-hidden className="size-2.5" />
        {gt`Waiting`}
      </span>
    );
  }
  if (status === "blocked") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-destructive/15 px-1.5 py-0.5 text-3xs font-medium text-destructive">
        <AlertCircleIcon aria-hidden className="size-2.5" />
        {gt`Blocked`}
      </span>
    );
  }
  return null;
}

interface OptimisticStatusEntry {
  readonly status: ThreadChecklistItemStatus;
  readonly baseUpdatedAt: string;
}

/**
 * Items with pending check/uncheck choices applied using the server's ordering rules, so a
 * checked item drops to the bottom of its section at once and an unchecked one returns to its
 * remembered place. A choice is dropped once the synced item changes.
 */
export function useOptimisticChecklistItems(
  checklist: ThreadChecklist | null,
  onUpdateItem: ThreadChecklistCallbacks["onUpdateItem"],
) {
  const [pending, setPending] = useState<Readonly<Record<string, OptimisticStatusEntry>>>({});
  const checklistKey = checklist?.checklistId ?? "";
  const rawItems = checklist?.items ?? [];
  const overrides = new Map<string, ThreadChecklistItemStatus>();
  for (const item of rawItems) {
    const entry = pending[`${checklistKey}:${item.id}`];
    if (entry !== undefined && entry.baseUpdatedAt === item.updatedAt) {
      overrides.set(item.id, entry.status);
    }
  }
  const items =
    overrides.size === 0 ? rawItems : applyOptimisticThreadChecklistStatuses(rawItems, overrides);

  const toggle = async (item: ThreadChecklistItem, checklistId: string | null) => {
    const key = `${checklistKey}:${item.id}`;
    const nextStatus = nextToggledChecklistStatus(item.status);
    const base = rawItems.find((entry) => entry.id === item.id);
    setPending((previous) => ({
      ...previous,
      [key]: { status: nextStatus, baseUpdatedAt: base?.updatedAt ?? item.updatedAt },
    }));
    const ok = await onUpdateItem({ checklistId, itemId: item.id, status: nextStatus }).catch(
      () => false,
    );
    if (!ok) {
      setPending((previous) => {
        const next = { ...previous };
        delete next[key];
        return next;
      });
    }
    return ok;
  };

  return { rawItems, items, toggle };
}

/** RPC-backed callbacks for a thread's checklists, shared by the side panel and chat cards. */
export function useThreadChecklistCallbacks(
  threadRef: ScopedThreadRef,
  multipleSupported: boolean,
): ThreadChecklistCallbacks {
  const gt = useGT();
  const actions = useThreadChecklistActions();
  const environmentId = threadRef.environmentId;
  const threadId = threadRef.threadId;

  // Servers without multi-list support reject nothing but understand only the primary list.
  const target = (checklistId: string | null) =>
    multipleSupported && checklistId !== null ? { checklistId } : {};

  const failed = (result: Parameters<typeof isAtomCommandInterrupted>[0], title: string) => {
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({ type: "error", title });
      return true;
    }
    return false;
  };

  return {
    onAddItem: async ({ checklistId, ...input }) => {
      const result = await actions.addItem({
        environmentId,
        input: { threadId, ...target(checklistId), ...input },
      });
      return !failed(result, gt`Could not add checklist item`);
    },
    onUpdateItem: async ({ checklistId, ...input }) => {
      const result = await actions.updateItem({
        environmentId,
        input: { threadId, ...target(checklistId), ...input },
      });
      return !failed(result, gt`Could not update checklist item`);
    },
    onRemoveItem: async ({ checklistId, itemId }) => {
      const result = await actions.removeItem({
        environmentId,
        input: { threadId, ...target(checklistId), itemId },
      });
      return !failed(result, gt`Could not remove checklist item`);
    },
    onReorderItems: async ({ checklistId, order }) => {
      const result = await actions.reorderItems({
        environmentId,
        input: { threadId, ...target(checklistId), order },
      });
      return !failed(result, gt`Could not reorder checklist items`);
    },
    onSetTitle: async ({ checklistId, title }) => {
      const result = await actions.setTitle({
        environmentId,
        input: { threadId, ...target(checklistId), title },
      });
      return !failed(result, gt`Could not rename checklist`);
    },
    onClear: async ({ checklistId }) => {
      const result = await actions.clear({
        environmentId,
        input: { threadId, ...target(checklistId) },
      });
      return !failed(result, gt`Could not delete checklist`);
    },
    onCreateChecklist: async ({ title }) => {
      if (!multipleSupported) return null;
      const result = await actions.create({ environmentId, input: { threadId, title } });
      if (failed(result, gt`Could not create checklist`)) return null;
      return result._tag === "Success" ? result.value.checklistId : null;
    },
  };
}
