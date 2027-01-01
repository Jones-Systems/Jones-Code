import {
  applyOptimisticThreadChecklistStatuses,
  indexChecklistSubtasks,
  nextToggledChecklistStatus,
} from "@t3tools/client-runtime/jones/thread-checklist";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  THREAD_CHECKLIST_MAX_ITEM_TEXT_LENGTH,
  type ThreadChecklist,
  type ThreadChecklistItem,
  type ThreadChecklistItemStatus,
} from "@t3tools/contracts/jones/threadChecklist";
import { useGT } from "gt-react";
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  PlusIcon,
  ClockIcon,
  UserRoundIcon,
} from "lucide-react";
import { type Ref, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { useThreadChecklistActions } from "./atoms";

/** `checklistId: null` targets the thread's primary checklist (creating it when there is none). */
export interface ThreadChecklistCallbacks {
  readonly onAddItem: (input: {
    readonly checklistId: string | null;
    readonly id?: string;
    readonly parentId?: string;
    readonly text: string;
    readonly status: ThreadChecklistItemStatus;
    readonly section?: string;
    readonly note?: string;
    readonly details?: string;
    readonly position?: number;
  }) => Promise<boolean>;
  readonly onUpdateItem: (input: {
    readonly checklistId: string | null;
    readonly itemId: string;
    readonly text?: string;
    readonly status?: ThreadChecklistItemStatus;
    readonly section?: string | null;
    readonly note?: string | null;
    readonly details?: string | null;
  }) => Promise<boolean>;
  readonly onRemoveItem: (input: {
    readonly expectedSubtaskIds?: readonly string[];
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
            : item.status === "needs_you"
              ? "border-warning/60 bg-warning/5 hover:border-warning"
              : item.status === "waiting"
                ? "border-info/60 bg-info/5 hover:border-info"
                : "border-muted-foreground/45 bg-background hover:border-foreground/70",
        disabled && "cursor-default opacity-70",
      )}
    >
      {isDone ? <CheckIcon aria-hidden className="size-3" strokeWidth={2.75} /> : null}
    </button>
  );
}

export const statusTone: Record<ThreadChecklistItemStatus, string> = {
  needs_you: "text-warning-foreground",
  blocked: "text-destructive-foreground",
  waiting: "text-info-foreground",
  open: "text-muted-foreground",
  done: "text-success-foreground",
};

export function useChecklistStatusLabels(): Record<ThreadChecklistItemStatus, string> {
  const gt = useGT();
  return {
    open: gt`To do`,
    needs_you: gt`Needs you`,
    waiting: gt`Waiting`,
    blocked: gt`Blocked`,
    done: gt`Done`,
  };
}

export function ChecklistStatusBadge({ status }: { readonly status: ThreadChecklistItemStatus }) {
  const labels = useChecklistStatusLabels();
  if (status === "open" || status === "done") return null;
  const Icon =
    status === "blocked" ? AlertCircleIcon : status === "waiting" ? ClockIcon : UserRoundIcon;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-3xs font-medium",
        statusTone[status],
        status === "blocked"
          ? "bg-destructive/15"
          : status === "waiting"
            ? "bg-info/15"
            : "bg-warning/15",
      )}
    >
      <Icon aria-hidden className="size-2.5" />
      {labels[status]}
    </span>
  );
}

/** Keep plain lines together and render each contiguous run of bullets as a list. */
export function ChecklistNotes({ text }: { readonly text: string }) {
  const blocks: Array<{
    bullet: boolean;
    lines: Array<{ text: string; lineNumber: number }>;
    start: number;
  }> = [];
  for (const [index, line] of text
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .split("\n")
    .entries()) {
    const match = /^\s*[-*•]\s+(.+)$/.exec(line);
    const bullet = match !== null;
    const last = blocks.at(-1);
    const value = { text: match?.[1] ?? line, lineNumber: index };
    if (last && last.bullet === bullet) last.lines.push(value);
    else blocks.push({ bullet, lines: [value], start: index });
  }
  return (
    <div className="space-y-0.5 text-2xs leading-4 text-muted-foreground wrap-anywhere">
      {blocks.map(({ bullet, lines, start }) =>
        bullet ? (
          <ul key={start} className="list-disc space-y-0.5 pl-4 marker:text-muted-foreground/70">
            {lines.map((line) => (
              <li key={line.lineNumber}>{line.text}</li>
            ))}
          </ul>
        ) : (
          <p key={start} className="whitespace-pre-wrap">
            {lines.map((line) => line.text).join("\n")}
          </p>
        ),
      )}
    </div>
  );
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
  enhancedSupported: boolean,
): ThreadChecklistCallbacks {
  const gt = useGT();
  const actions = useThreadChecklistActions();
  const environmentId = threadRef.environmentId;
  const threadId = threadRef.threadId;

  // Servers without multi-list support reject nothing but understand only the primary list.
  const target = (checklistId: string | null) => ({
    ...(multipleSupported && checklistId !== null ? { checklistId } : {}),
    ...(enhancedSupported ? { acceptsEnhancedChecklist: true } : {}),
  });

  // Nothing here cancels a command. An interrupted one was cut off by a reconnect, so the server
  // may never have got it.
  const failed = (result: { readonly _tag: string }, title: string) => {
    if (result._tag !== "Failure") return false;
    toastManager.add({ type: "error", title });
    return true;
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
    onRemoveItem: async ({ checklistId, ...input }) => {
      const result = await actions.removeItem({
        environmentId,
        input: { threadId, ...target(checklistId), ...input },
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
      const result = await actions.create({
        environmentId,
        input: { threadId, ...target(null), title },
      });
      if (failed(result, gt`Could not create checklist`)) return null;
      return result._tag === "Success" ? result.value.checklistId : null;
    },
  };
}

/** Only roots are grouped in the full view. A status filter matches individual rows. */
export function useChecklistSubtasks(items: readonly ThreadChecklistItem[], checklistId: string) {
  const { children, byId } = indexChecklistSubtasks(items);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const key = (id: string) => JSON.stringify([checklistId, id]);
  const isCollapsed = (id: string) => collapsed.has(key(id));
  const expand = (roots: readonly ThreadChecklistItem[]) =>
    roots.flatMap((root) =>
      isCollapsed(root.id) ? [root] : [root, ...(children.get(root.id) ?? [])],
    );
  const controls = (item: ThreadChecklistItem) => ({
    subtasks: children.get(item.id) ?? [],
    collapsed: isCollapsed(item.id),
    setCollapsed: (value: boolean) =>
      setCollapsed((previous) => {
        const next = new Set(previous);
        if (value) next.add(key(item.id));
        else next.delete(key(item.id));
        return next;
      }),
  });
  return { children, byId, expand, controls };
}

export function SubtaskActions(props: {
  readonly item: ThreadChecklistItem;
  readonly subtasks: readonly ThreadChecklistItem[];
  readonly collapsed: boolean;
  readonly setCollapsed: (value: boolean) => void;
  readonly onAdd?: ((text: string) => Promise<boolean>) | undefined;
  readonly filtered?: boolean;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setDraft(null);
    requestAnimationFrame(() => trigger.current?.focus());
  };
  const { item, subtasks, onAdd } = props;
  const done = subtasks.filter((child) => child.status === "done").length;
  if (item.parentId != null || (!subtasks.length && !onAdd)) return null;
  return (
    <div
      className="flex max-w-full flex-wrap items-center gap-1"
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {subtasks.length > 0 && !props.filtered ? (
        <button
          type="button"
          aria-expanded={!props.collapsed}
          aria-label={gt`Subtasks for ${item.text}, ${{ done }} of ${{ total: subtasks.length }} done`}
          className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-2xs font-medium text-muted-foreground tabular-nums hover:bg-muted hover:text-foreground"
          onClick={() => props.setCollapsed(!props.collapsed)}
        >
          <ChevronDownIcon aria-hidden className={cn("size-3", props.collapsed && "-rotate-90")} />
          {done}/{subtasks.length}
        </button>
      ) : null}
      {onAdd ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                ref={trigger}
                type="button"
                aria-label={gt`Add subtask to ${item.text}`}
                className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                aria-expanded={draft !== null}
                onClick={() => (draft === null ? setDraft("") : close())}
                disabled={saving}
              />
            }
          >
            <PlusIcon aria-hidden className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup>{gt`Add subtask`}</TooltipPopup>
        </Tooltip>
      ) : null}
      {draft !== null && onAdd ? (
        <form
          className="flex w-full min-w-0 items-center gap-1"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !saving) {
              event.preventDefault();
              close();
            }
          }}
          onSubmit={async (event) => {
            event.preventDefault();
            if (!draft.trim() || saving) return;
            setSaving(true);
            const ok = await onAdd(draft.trim()).catch(() => false);
            setSaving(false);
            if (ok) {
              props.setCollapsed(false);
              close();
            }
          }}
        >
          <Input
            autoFocus
            size="sm"
            className="min-w-0 flex-1"
            value={draft}
            disabled={saving}
            aria-label={gt`Subtask for ${item.text}`}
            placeholder={gt`Add subtask…`}
            maxLength={THREAD_CHECKLIST_MAX_ITEM_TEXT_LENGTH}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button type="submit" size="xs" disabled={!draft.trim() || saving}>{gt`Add`}</Button>
        </form>
      ) : null}
    </div>
  );
}
