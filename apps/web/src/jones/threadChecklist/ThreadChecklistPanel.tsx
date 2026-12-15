import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  distinctChecklistSections,
  filterThreadChecklistItems,
  groupThreadChecklistItems,
  nextToggledChecklistStatus,
  type ThreadChecklistFilter,
} from "@t3tools/client-runtime/jones/thread-checklist";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  summarizeThreadChecklist,
  THREAD_CHECKLIST_MAX_ITEM_TEXT_LENGTH,
  THREAD_CHECKLIST_MAX_NOTE_LENGTH,
  THREAD_CHECKLIST_MAX_SECTION_LENGTH,
  THREAD_CHECKLIST_MAX_TITLE_LENGTH,
  type ScopedThreadRef,
  type ThreadChecklistItem,
  type ThreadChecklistItemStatus,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  AlertCircleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  GripVerticalIcon,
  ListChecksIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  WifiOffIcon,
  XIcon,
} from "lucide-react";
import { type FormEvent, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { ScrollArea } from "../../components/ui/scroll-area";
import { Textarea } from "../../components/ui/textarea";
import { toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import {
  useThreadChecklist,
  useThreadChecklistActions,
  type ThreadChecklistViewState,
} from "./atoms";

const STATUS_OPTIONS: ReadonlyArray<ThreadChecklistItemStatus> = [
  "open",
  "waiting",
  "blocked",
  "done",
];

function StatusPicker(props: {
  readonly value: ThreadChecklistItemStatus;
  readonly onChange: (status: ThreadChecklistItemStatus) => void;
}) {
  const gt = useGT();
  const statusLabels: Record<ThreadChecklistItemStatus, string> = {
    open: gt`Open`,
    waiting: gt`Waiting`,
    blocked: gt`Blocked`,
    done: gt`Done`,
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {STATUS_OPTIONS.map((status) => (
        <button
          key={status}
          type="button"
          onClick={() => props.onChange(status)}
          className={cn(
            "rounded-md border px-2 py-0.5 text-2xs font-medium transition-colors",
            props.value === status
              ? status === "blocked"
                ? "border-destructive/50 bg-destructive/15 text-destructive"
                : status === "waiting"
                  ? "border-warning/50 bg-warning/15 text-warning"
                  : status === "done"
                    ? "border-success/50 bg-success/15 text-success-foreground"
                    : "border-primary/40 bg-primary/10 text-foreground"
              : "border-border/70 bg-background text-muted-foreground hover:text-foreground",
          )}
        >
          {statusLabels[status]}
        </button>
      ))}
    </div>
  );
}

function StatusBadge({ status }: { readonly status: ThreadChecklistItemStatus }) {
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

interface ItemEditSnapshot {
  readonly text: string;
  readonly status: ThreadChecklistItemStatus;
  readonly section: string | null;
  readonly note: string | null;
}

interface ItemEditPatch {
  readonly text?: string;
  readonly status?: ThreadChecklistItemStatus;
  readonly section?: string | null;
  readonly note?: string | null;
}

interface SortableChecklistItemRowProps {
  readonly item: ThreadChecklistItem;
  readonly canEdit: boolean;
  readonly canDrag: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly editing: boolean;
  readonly onToggle: () => void;
  readonly onStartEdit: () => void;
  readonly onCancelEdit: () => void;
  readonly onSaveEdit: (patch: ItemEditPatch) => Promise<boolean>;
  readonly onRemove: () => void;
  readonly onMove: (direction: -1 | 1) => void;
}

function SortableChecklistItemRow(props: SortableChecklistItemRowProps) {
  const gt = useGT();
  const { item, canEdit, canDrag, editing } = props;
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: item.id,
    disabled: !canDrag || editing,
  });

  const [editText, setEditText] = useState(item.text);
  const [editStatus, setEditStatus] = useState<ThreadChecklistItemStatus>(item.status);
  const [editSection, setEditSection] = useState(item.section ?? "");
  const [editNote, setEditNote] = useState(item.note ?? "");
  const [initialEdit, setInitialEdit] = useState<ItemEditSnapshot | null>(null);
  const [saving, setSaving] = useState(false);
  const checkboxRef = useRef<HTMLButtonElement>(null);

  const restoreCheckboxFocus = () => {
    requestAnimationFrame(() => {
      checkboxRef.current?.focus();
    });
  };

  const startEditing = () => {
    setEditText(item.text);
    setEditStatus(item.status);
    setEditSection(item.section ?? "");
    setEditNote(item.note ?? "");
    setInitialEdit({
      text: item.text,
      status: item.status,
      section: item.section,
      note: item.note,
    });
    props.onStartEdit();
  };

  const cancelEditing = () => {
    props.onCancelEdit();
    restoreCheckboxFocus();
  };

  const handleSave = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = editText.trim();
    if (!trimmed || saving) return;

    const nextSection = editSection.trim() || null;
    const nextNote = editNote.trim() || null;
    const baseline = initialEdit ?? {
      text: item.text,
      status: item.status,
      section: item.section,
      note: item.note,
    };

    // Send only fields modified since editing began so concurrent agent updates are preserved.
    const patch: {
      text?: string;
      status?: ThreadChecklistItemStatus;
      section?: string | null;
      note?: string | null;
    } = {};
    if (trimmed !== baseline.text) patch.text = trimmed;
    if (editStatus !== baseline.status) patch.status = editStatus;
    if (nextSection !== baseline.section) patch.section = nextSection;
    if (nextNote !== baseline.note) patch.note = nextNote;

    if (
      patch.text === undefined &&
      patch.status === undefined &&
      patch.section === undefined &&
      patch.note === undefined
    ) {
      cancelEditing();
      return;
    }

    setSaving(true);
    // Avoid try/finally so React Compiler optimizes this component cleanly.
    const ok = await props.onSaveEdit(patch).catch(() => false);
    setSaving(false);
    if (ok) {
      cancelEditing();
    }
  };

  const isDone = item.status === "done";

  return (
    <li
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
      }}
      data-checklist-item-id={item.id}
      className={cn(
        "group relative rounded-lg border border-transparent px-2 py-1.5 transition-colors",
        !editing && "hover:border-border/60 hover:bg-muted/35",
        editing && "border-border bg-muted/40 p-2.5",
        isDragging && "z-20 border-border bg-card shadow-sm opacity-90",
      )}
    >
      {editing ? (
        <form
          onSubmit={(event) => void handleSave(event)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              cancelEditing();
            }
          }}
          className="flex flex-col gap-2"
        >
          <Input
            aria-label={gt`Item text`}
            value={editText}
            maxLength={THREAD_CHECKLIST_MAX_ITEM_TEXT_LENGTH}
            onChange={(event) => setEditText(event.target.value)}
            size="sm"
            autoFocus
          />
          <StatusPicker value={editStatus} onChange={setEditStatus} />
          <div className="grid grid-cols-1 gap-1.5">
            <Input
              aria-label={gt`Section`}
              placeholder={gt`Section (optional)`}
              list="jones-checklist-section-suggestions"
              value={editSection}
              maxLength={THREAD_CHECKLIST_MAX_SECTION_LENGTH}
              onChange={(event) => setEditSection(event.target.value)}
              size="sm"
            />
            <Textarea
              aria-label={gt`Status note`}
              placeholder={gt`Status note (e.g., waiting on CI, blocked by PR #42)`}
              value={editNote}
              maxLength={THREAD_CHECKLIST_MAX_NOTE_LENGTH}
              onChange={(event) => setEditNote(event.target.value)}
              rows={2}
              className="min-h-14"
            />
          </div>
          <div className="flex items-center justify-between gap-2 pt-0.5">
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-xs"
                disabled={!props.canMoveUp || saving}
                aria-label={gt`Move item up`}
                onClick={() => props.onMove(-1)}
              >
                <ArrowUpIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-xs"
                disabled={!props.canMoveDown || saving}
                aria-label={gt`Move item down`}
                onClick={() => props.onMove(1)}
              >
                <ArrowDownIcon className="size-3.5" />
              </Button>
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={saving}
                onClick={cancelEditing}
              >
                {gt`Cancel`}
              </Button>
              <Button type="submit" size="xs" disabled={saving || editText.trim().length === 0}>
                {gt`Save`}
              </Button>
            </div>
          </div>
        </form>
      ) : (
        <div className="flex items-start gap-2">
          {canDrag ? (
            <button
              type="button"
              {...attributes}
              {...listeners}
              aria-label={gt`Drag to reorder`}
              className="mt-0.5 -ml-1 flex size-4 shrink-0 cursor-grab items-center justify-center rounded text-muted-foreground/40 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 active:cursor-grabbing hover:text-muted-foreground"
            >
              <GripVerticalIcon className="size-3.5" />
            </button>
          ) : null}
          <button
            ref={checkboxRef}
            type="button"
            role="checkbox"
            aria-checked={isDone}
            aria-label={isDone ? gt`Mark "${item.text}" as open` : gt`Mark "${item.text}" as done`}
            disabled={!canEdit}
            onClick={props.onToggle}
            className={cn(
              "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              isDone
                ? "border-success bg-success text-success-foreground"
                : item.status === "blocked"
                  ? "border-destructive/60 bg-destructive/5 hover:border-destructive"
                  : item.status === "waiting"
                    ? "border-warning/60 bg-warning/5 hover:border-warning"
                    : "border-muted-foreground/45 bg-background hover:border-foreground/70",
              !canEdit && "cursor-default opacity-70",
            )}
          >
            {isDone ? <CheckIcon aria-hidden className="size-3" strokeWidth={2.5} /> : null}
          </button>
          <div
            className="min-w-0 flex-1"
            onDoubleClick={() => {
              if (canEdit) startEditing();
            }}
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={cn(
                  "text-xs leading-5 wrap-anywhere",
                  isDone ? "text-muted-foreground line-through" : "text-foreground",
                )}
              >
                {item.text}
              </span>
              <StatusBadge status={item.status} />
            </div>
            {item.note ? (
              <p
                className={cn(
                  "mt-0.5 text-2xs leading-4 wrap-anywhere",
                  item.status === "blocked"
                    ? "text-destructive/90"
                    : item.status === "waiting"
                      ? "text-warning/90"
                      : "text-muted-foreground",
                )}
              >
                {item.note}
              </p>
            ) : null}
          </div>
          {canEdit ? (
            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`Edit item`}
                onClick={startEditing}
              >
                <PencilIcon className="size-3" />
              </Button>
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`Remove item`}
                onClick={props.onRemove}
              >
                <Trash2Icon className="size-3" />
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </li>
  );
}

export interface ThreadChecklistPanelCallbacks {
  readonly onAddItem: (input: {
    readonly id?: string;
    readonly text: string;
    readonly status: ThreadChecklistItemStatus;
    readonly section?: string;
    readonly note?: string;
    readonly position?: number;
  }) => Promise<boolean>;
  readonly onUpdateItem: (input: {
    readonly itemId: string;
    readonly text?: string;
    readonly status?: ThreadChecklistItemStatus;
    readonly section?: string | null;
    readonly note?: string | null;
  }) => Promise<boolean>;
  readonly onRemoveItem: (itemId: string) => Promise<boolean>;
  readonly onReorderItems: (
    order: ReadonlyArray<{ readonly itemId: string; readonly section: string | null }>,
  ) => Promise<boolean>;
  readonly onSetTitle: (title: string) => Promise<boolean>;
  readonly onClear: () => Promise<boolean>;
}

interface OptimisticStatusEntry {
  readonly status: ThreadChecklistItemStatus;
  readonly baseUpdatedAt: string;
}

const matchesFilter = (
  status: ThreadChecklistItemStatus,
  filter: ThreadChecklistFilter,
): boolean => {
  switch (filter) {
    case "all":
      return true;
    case "remaining":
      return status !== "done";
    case "attention":
      return status === "waiting" || status === "blocked";
    case "done":
      return status === "done";
  }
};

export function ThreadChecklistPanelView(props: {
  readonly state: ThreadChecklistViewState;
  readonly callbacks: ThreadChecklistPanelCallbacks;
}) {
  const gt = useGT();
  const { state, callbacks } = props;

  const [filter, setFilter] = useState<ThreadChecklistFilter>("all");
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmClear, setConfirmClear] = useState(false);
  const [optimisticStatuses, setOptimisticStatuses] = useState<
    Readonly<Record<string, OptimisticStatusEntry>>
  >({});

  const [newText, setNewText] = useState("");
  const [newSection, setNewSection] = useState("");
  const [newStatus, setNewStatus] = useState<ThreadChecklistItemStatus>("open");
  const [newNote, setNewNote] = useState("");
  const [showAddDetails, setShowAddDetails] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const addInputRef = useRef<HTMLInputElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  if (!state.capabilityKnown) {
    return (
      <div className="flex h-full items-center justify-center gap-1.5 p-6 text-xs text-muted-foreground">
        {state.reconnecting ? (
          <>
            <WifiOffIcon aria-hidden className="size-3.5" />
            <span>{gt`Reconnecting…`}</span>
          </>
        ) : (
          <span>{gt`Loading checklist…`}</span>
        )}
      </div>
    );
  }

  if (!state.supported) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <ListChecksIcon className="size-7 text-muted-foreground/50" />
        <p className="text-sm font-medium text-foreground">{gt`Checklist unavailable`}</p>
        <p className="max-w-xs text-xs text-muted-foreground">
          {gt`Update this environment's server to use persistent thread checklists.`}
        </p>
      </div>
    );
  }

  if (state.noAccess) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <ListChecksIcon className="size-7 text-muted-foreground/50" />
        <p className="text-sm font-medium text-foreground">{gt`No access`}</p>
        <p className="max-w-xs text-xs text-muted-foreground">
          {gt`This connection does not have permission to read this thread's checklist.`}
        </p>
      </div>
    );
  }

  const checklist = state.checklist;
  const rawItems = checklist?.items ?? [];
  const items = rawItems.map((item) => {
    const pending = optimisticStatuses[item.id];
    if (pending !== undefined && pending.baseUpdatedAt === item.updatedAt) {
      return { ...item, status: pending.status };
    }
    return item;
  });
  const summary = checklist === null ? state.summary : summarizeThreadChecklist({ items });
  const { total, done, waiting, blocked } = summary;
  const attentionCount = waiting + blocked;
  const remainingCount = total - done;
  const progressPct = total === 0 ? 0 : Math.round((done / total) * 100);
  const title = checklist?.title ?? gt`Checklist`;

  // Never trap the user on an empty hidden Waiting/Blocked filter after resolving the last item.
  const effectiveFilter: ThreadChecklistFilter =
    filter === "attention" && attentionCount === 0 ? "all" : filter;

  const sections = distinctChecklistSections(items);
  // Build visual section-grouped order so move/drag operations match what is shown on screen.
  const allGroups = groupThreadChecklistItems(items);
  const visualOrder = allGroups.flatMap((group) => group.items);
  const visualIndexById = new Map(visualOrder.map((item, index) => [item.id, index] as const));

  const filteredItems = filterThreadChecklistItems(items, effectiveFilter);
  const groups = groupThreadChecklistItems(filteredItems);
  const visibleSortableIds = groups.flatMap((group) =>
    collapsedSections.has(group.key) ? [] : group.items.map((item) => item.id),
  );

  const handleAddItem = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = newText.trim();
    if (!trimmed || !state.canEdit || submitting) return;
    const trimmedSection = newSection.trim();
    const trimmedNote = newNote.trim();

    let sectionInsertPosition: number | undefined;
    if (trimmedSection) {
      for (let index = rawItems.length - 1; index >= 0; index -= 1) {
        if (rawItems[index]!.section === trimmedSection) {
          sectionInsertPosition = index + 1;
          break;
        }
      }
    }

    setSubmitting(true);
    // Avoid try/finally so React Compiler optimizes this component cleanly.
    const ok = await callbacks
      .onAddItem({
        text: trimmed,
        status: newStatus,
        ...(trimmedSection ? { section: trimmedSection } : {}),
        ...(trimmedNote ? { note: trimmedNote } : {}),
        ...(sectionInsertPosition !== undefined ? { position: sectionInsertPosition } : {}),
      })
      .catch(() => false);
    setSubmitting(false);
    if (!ok) return;
    if (!matchesFilter(newStatus, effectiveFilter)) {
      setFilter("all");
    }
    setNewText("");
    setNewStatus("open");
    setNewNote("");
    addInputRef.current?.focus();
  };

  const handleToggleItem = async (item: ThreadChecklistItem) => {
    if (!state.canEdit) return;
    const nextStatus = nextToggledChecklistStatus(item.status);
    setOptimisticStatuses((previous) => ({
      ...previous,
      [item.id]: { status: nextStatus, baseUpdatedAt: item.updatedAt },
    }));
    const ok = await callbacks
      .onUpdateItem({
        itemId: item.id,
        status: nextStatus,
      })
      .catch(() => false);
    if (!ok) {
      setOptimisticStatuses((previous) => {
        const next = { ...previous };
        delete next[item.id];
        return next;
      });
    }
  };

  const handleSaveItem = async (itemId: string, patch: ItemEditPatch): Promise<boolean> => {
    if (!state.canEdit) return false;
    return callbacks.onUpdateItem({
      itemId,
      ...patch,
    });
  };

  const restoreRemovedItems = async (removed: ReadonlyArray<ThreadChecklistItem>) => {
    const ordered = [...removed].toSorted((a, b) => a.position - b.position);
    for (const entry of ordered) {
      const ok = await callbacks
        .onAddItem({
          id: entry.id,
          text: entry.text,
          status: entry.status,
          ...(entry.section !== null ? { section: entry.section } : {}),
          ...(entry.note !== null ? { note: entry.note } : {}),
          position: entry.position,
        })
        .catch(() => false);
      if (!ok) return;
    }
  };

  const handleRemoveItem = async (item: ThreadChecklistItem) => {
    if (!state.canEdit) return;
    const ok = await callbacks.onRemoveItem(item.id);
    if (!ok) return;
    if (editingItemId === item.id) {
      setEditingItemId(null);
    }
    toastManager.add({
      type: "info",
      title: gt`Removed checklist item`,
      actionProps: {
        children: gt`Undo`,
        onClick: () => {
          void restoreRemovedItems([item]);
        },
      },
    });
  };

  const commitReorder = async (nextItems: ReadonlyArray<ThreadChecklistItem>) => {
    if (!state.canEdit) return;
    await callbacks.onReorderItems(
      nextItems.map((entry) => ({
        itemId: entry.id,
        section: entry.section,
      })),
    );
  };

  const handleMoveItem = (itemId: string, direction: -1 | 1) => {
    const index = visualOrder.findIndex((entry) => entry.id === itemId);
    const target = index + direction;
    if (index === -1 || target < 0 || target >= visualOrder.length) return;
    const targetItem = visualOrder[target]!;
    const moved = arrayMove([...visualOrder], index, target).map((entry) =>
      entry.id === itemId ? { ...entry, section: targetItem.section } : entry,
    );
    void commitReorder(moved);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = visualOrder.findIndex((entry) => entry.id === active.id);
    const newIndex = visualOrder.findIndex((entry) => entry.id === over.id);
    if (oldIndex === -1 || newIndex === -1) return;
    const destinationSection = visualOrder[newIndex]!.section;
    const reordered = arrayMove([...visualOrder], oldIndex, newIndex).map((entry) =>
      entry.id === active.id ? { ...entry, section: destinationSection } : entry,
    );
    void commitReorder(reordered);
  };

  const handleSaveTitle = async () => {
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (!trimmed || trimmed === checklist?.title || !state.canEdit) return;
    await callbacks.onSetTitle(trimmed);
  };

  const handleClearCompleted = async () => {
    if (!state.canEdit) return;
    const doneItems = rawItems.filter((item) => item.status === "done");
    const removed: Array<ThreadChecklistItem> = [];
    for (const item of doneItems) {
      const ok = await callbacks.onRemoveItem(item.id);
      if (!ok) break;
      removed.push(item);
    }
    if (removed.length > 0) {
      toastManager.add({
        type: "info",
        title:
          removed.length === 1
            ? gt`Removed 1 completed item`
            : gt`Removed ${{ count: removed.length }} completed items`,
        actionProps: {
          children: gt`Undo`,
          onClick: () => {
            void restoreRemovedItems(removed);
          },
        },
      });
    }
  };

  const handleClearChecklist = async () => {
    if (!state.canEdit) return;
    setConfirmClear(false);
    await callbacks.onClear();
  };

  const toggleSectionCollapsed = (key: string) => {
    setCollapsedSections((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const canDrag = state.canEdit && effectiveFilter === "all" && visibleSortableIds.length > 1;
  const activeSectionTrimmed = newSection.trim();

  return (
    <div
      data-testid="thread-checklist-panel"
      className="flex h-full min-h-0 flex-col bg-background text-foreground"
    >
      <datalist id="jones-checklist-section-suggestions">
        {sections.map((section) => (
          <option key={section} value={section} />
        ))}
      </datalist>

      {/* Header */}
      <div className="shrink-0 border-b border-border/70 px-3.5 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <ListChecksIcon
              aria-hidden
              className={cn(
                "size-4 shrink-0",
                total > 0 && done === total ? "text-success" : "text-muted-foreground",
              )}
            />
            {editingTitle ? (
              <Input
                ref={titleInputRef}
                aria-label={gt`Checklist title`}
                value={titleDraft}
                maxLength={THREAD_CHECKLIST_MAX_TITLE_LENGTH}
                onChange={(event) => setTitleDraft(event.target.value)}
                onBlur={() => void handleSaveTitle()}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleSaveTitle();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    setEditingTitle(false);
                  }
                }}
                size="sm"
                className="h-6 max-w-56"
                autoFocus
              />
            ) : (
              <button
                type="button"
                disabled={!state.canEdit}
                onClick={() => {
                  setTitleDraft(title);
                  setEditingTitle(true);
                }}
                aria-label={state.canEdit ? gt`Rename checklist` : undefined}
                className={cn(
                  "truncate text-left text-xs font-semibold text-foreground",
                  state.canEdit && "rounded px-1 -mx-1 hover:bg-muted/60",
                )}
              >
                {title}
              </button>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {total > 0 ? (
              <span
                data-testid="thread-checklist-progress"
                className={cn(
                  "text-2xs font-medium tabular-nums",
                  done === total ? "text-success-foreground" : "text-muted-foreground",
                )}
              >
                {done}/{total}
              </span>
            ) : null}
            {state.canEdit && checklist !== null ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      variant="ghost-muted"
                      size="icon-xs"
                      aria-label={gt`Checklist actions`}
                    />
                  }
                >
                  <MoreHorizontalIcon className="size-3.5" />
                </MenuTrigger>
                <MenuPopup align="end" finalFocus={() => titleInputRef.current ?? true}>
                  <MenuItem
                    onClick={() => {
                      setTitleDraft(title);
                      setEditingTitle(true);
                    }}
                  >
                    {gt`Rename checklist`}
                  </MenuItem>
                  {done > 0 ? (
                    <MenuItem onClick={() => void handleClearCompleted()}>
                      {gt`Remove completed (${{ done }})`}
                    </MenuItem>
                  ) : null}
                  <MenuItem variant="destructive" onClick={() => setConfirmClear(true)}>
                    {gt`Delete checklist`}
                  </MenuItem>
                </MenuPopup>
              </Menu>
            ) : null}
          </div>
        </div>

        {/* Reconnecting banner when keeping last-known items visible */}
        {state.reconnecting && checklist !== null ? (
          <div className="mt-2 flex items-center gap-1.5 rounded-md bg-muted/60 px-2 py-1 text-2xs text-muted-foreground">
            <WifiOffIcon aria-hidden className="size-3 shrink-0" />
            <span>{gt`Reconnecting… Showing last synced checklist.`}</span>
          </div>
        ) : null}

        {/* Progress bar */}
        {total > 0 ? (
          <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-muted">
            <div
              className={cn(
                "h-full rounded-full transition-all duration-200",
                done === total ? "bg-success" : "bg-primary",
              )}
              style={{ width: `${progressPct}%` }}
            />
          </div>
        ) : null}

        {/* Inline clear confirmation */}
        {confirmClear ? (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-xs">
            <span className="text-foreground">{gt`Delete this checklist?`}</span>
            <div className="flex items-center gap-1">
              <Button variant="ghost" size="xs" onClick={() => setConfirmClear(false)}>
                {gt`Cancel`}
              </Button>
              <Button variant="destructive" size="xs" onClick={() => void handleClearChecklist()}>
                {gt`Delete`}
              </Button>
            </div>
          </div>
        ) : null}

        {/* Filters */}
        {total > 0 ? (
          <div className="mt-2 flex flex-wrap items-center gap-1">
            {(
              [
                { id: "all", label: gt`All`, count: total },
                { id: "remaining", label: gt`To do`, count: remainingCount },
                ...(attentionCount > 0
                  ? [
                      {
                        id: "attention" as const,
                        label: gt`Waiting/Blocked`,
                        count: attentionCount,
                      },
                    ]
                  : []),
                { id: "done", label: gt`Done`, count: done },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                className={cn(
                  "rounded-md px-2 py-0.5 text-2xs font-medium transition-colors",
                  effectiveFilter === tab.id
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                )}
              >
                {tab.label} <span className="tabular-nums opacity-70">{tab.count}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {/* Body */}
      <ScrollArea className="min-h-0 flex-1">
        <div className="p-3">
          {state.reconnecting && checklist === null ? (
            <div className="flex items-center justify-center gap-1.5 py-10 text-xs text-muted-foreground">
              <WifiOffIcon aria-hidden className="size-3.5" />
              <span>{gt`Reconnecting…`}</span>
            </div>
          ) : state.loading && checklist === null ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              {gt`Loading checklist…`}
            </div>
          ) : state.failed && checklist === null ? (
            <div className="flex flex-col items-center justify-center gap-2 py-10 text-center">
              <p className="text-xs text-destructive">
                {gt`Could not load checklist for this thread.`}
              </p>
              {state.onRetry ? (
                <Button type="button" variant="outline" size="xs" onClick={state.onRetry}>
                  <RefreshCwIcon className="size-3" />
                  {gt`Retry`}
                </Button>
              ) : null}
            </div>
          ) : total === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-10 text-center">
              <div className="flex size-10 items-center justify-center rounded-xl bg-muted/60 text-muted-foreground">
                <ListChecksIcon className="size-5" />
              </div>
              <p className="text-xs font-medium text-foreground">{gt`No checklist items yet`}</p>
              <p className="max-w-[16rem] text-2xs leading-4 text-muted-foreground">
                {gt`Add items below, or ask the agent to make a checklist.`}
              </p>
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              {gt`No items match this filter.`}
            </div>
          ) : (
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={handleDragEnd}
            >
              <SortableContext items={visibleSortableIds} strategy={verticalListSortingStrategy}>
                <div className="flex flex-col gap-3">
                  {groups.map((group) => {
                    const collapsed = collapsedSections.has(group.key);
                    const showHeader = group.section !== null || groups.length > 1;
                    return (
                      <section key={group.key} className="flex flex-col gap-1">
                        {showHeader ? (
                          <div className="flex items-center justify-between gap-1 px-1">
                            <button
                              type="button"
                              onClick={() => toggleSectionCollapsed(group.key)}
                              className="flex min-w-0 items-center gap-1 text-2xs font-semibold uppercase tracking-wide text-muted-foreground hover:text-foreground"
                            >
                              <ChevronDownIcon
                                aria-hidden
                                className={cn(
                                  "size-3 shrink-0 transition-transform",
                                  collapsed && "-rotate-90",
                                )}
                              />
                              <span className="truncate">{group.section ?? gt`General`}</span>
                              <span className="ml-1 font-normal normal-case tabular-nums opacity-75">
                                {group.doneCount}/{group.items.length}
                              </span>
                            </button>
                            {state.canEdit && group.section !== null ? (
                              <Button
                                type="button"
                                variant="ghost-muted"
                                size="icon-xs"
                                aria-label={gt`Add item to ${group.section}`}
                                onClick={() => {
                                  setNewSection(group.section ?? "");
                                  setShowAddDetails(true);
                                  addInputRef.current?.focus();
                                }}
                              >
                                <PlusIcon className="size-3" />
                              </Button>
                            ) : null}
                          </div>
                        ) : null}
                        {!collapsed ? (
                          <ul className="flex flex-col gap-0.5">
                            {group.items.map((item) => {
                              const visualIndex = visualIndexById.get(item.id) ?? -1;
                              return (
                                <SortableChecklistItemRow
                                  key={item.id}
                                  item={item}
                                  canEdit={state.canEdit}
                                  canDrag={canDrag}
                                  canMoveUp={visualIndex > 0}
                                  canMoveDown={
                                    visualIndex !== -1 && visualIndex < visualOrder.length - 1
                                  }
                                  editing={editingItemId === item.id}
                                  onToggle={() => void handleToggleItem(item)}
                                  onStartEdit={() => setEditingItemId(item.id)}
                                  onCancelEdit={() => setEditingItemId(null)}
                                  onSaveEdit={(patch) => handleSaveItem(item.id, patch)}
                                  onRemove={() => void handleRemoveItem(item)}
                                  onMove={(direction) => handleMoveItem(item.id, direction)}
                                />
                              );
                            })}
                          </ul>
                        ) : null}
                      </section>
                    );
                  })}
                </div>
              </SortableContext>
            </DndContext>
          )}
        </div>
      </ScrollArea>

      {/* Quick-add composer */}
      {state.canEdit ? (
        <form
          onSubmit={(event) => void handleAddItem(event)}
          className="shrink-0 border-t border-border/70 bg-muted/20 p-3"
        >
          {!showAddDetails && activeSectionTrimmed.length > 0 ? (
            <div className="mb-1.5 flex items-center gap-1">
              <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-2xs text-muted-foreground">
                <span className="truncate">{gt`in ${activeSectionTrimmed}`}</span>
                <button
                  type="button"
                  aria-label={gt`Clear section`}
                  onClick={() => setNewSection("")}
                  className="shrink-0 rounded-full hover:text-foreground"
                >
                  <XIcon className="size-2.5" />
                </button>
              </span>
            </div>
          ) : null}
          <div className="flex items-center gap-1.5">
            <Input
              ref={addInputRef}
              data-testid="thread-checklist-add-input"
              aria-label={gt`Add checklist item`}
              placeholder={gt`Add checklist item…`}
              value={newText}
              maxLength={THREAD_CHECKLIST_MAX_ITEM_TEXT_LENGTH}
              onChange={(event) => setNewText(event.target.value)}
              size="sm"
              className="flex-1"
            />
            <Button
              type="button"
              variant={
                showAddDetails || activeSectionTrimmed || newNote || newStatus !== "open"
                  ? "secondary"
                  : "ghost-muted"
              }
              size="icon-sm"
              aria-label={gt`Section, status, and note options`}
              aria-expanded={showAddDetails}
              onClick={() => setShowAddDetails((value) => !value)}
            >
              <SlidersHorizontalIcon className="size-3.5" />
            </Button>
            <Button
              type="submit"
              size="sm"
              data-testid="thread-checklist-add-submit"
              disabled={submitting || newText.trim().length === 0}
            >
              <PlusIcon className="size-3.5" />
              {gt`Add`}
            </Button>
          </div>
          {showAddDetails ? (
            <div className="mt-2 flex flex-col gap-1.5 rounded-md border border-border/70 bg-background p-2">
              <div className="flex items-center justify-between gap-2">
                <StatusPicker value={newStatus} onChange={setNewStatus} />
                <button
                  type="button"
                  aria-label={gt`Hide item options`}
                  onClick={() => setShowAddDetails(false)}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>
              <Input
                aria-label={gt`Section`}
                placeholder={gt`Section (optional)`}
                list="jones-checklist-section-suggestions"
                value={newSection}
                maxLength={THREAD_CHECKLIST_MAX_SECTION_LENGTH}
                onChange={(event) => setNewSection(event.target.value)}
                size="sm"
              />
              <Input
                aria-label={gt`Status note`}
                placeholder={gt`Status note (optional)`}
                value={newNote}
                maxLength={THREAD_CHECKLIST_MAX_NOTE_LENGTH}
                onChange={(event) => setNewNote(event.target.value)}
                size="sm"
              />
            </div>
          ) : null}
        </form>
      ) : null}
    </div>
  );
}

export default function ThreadChecklistPanel(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const state = useThreadChecklist(props.threadRef, true);
  const actions = useThreadChecklistActions();

  const reportFailure = (title: string) => {
    toastManager.add({ type: "error", title });
  };

  const callbacks: ThreadChecklistPanelCallbacks = {
    onAddItem: async (input) => {
      const result = await actions.addItem({
        environmentId: props.threadRef.environmentId,
        input: {
          threadId: props.threadRef.threadId,
          ...input,
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not add checklist item`);
        return false;
      }
      return true;
    },
    onUpdateItem: async (input) => {
      const result = await actions.updateItem({
        environmentId: props.threadRef.environmentId,
        input: {
          threadId: props.threadRef.threadId,
          ...input,
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not update checklist item`);
        return false;
      }
      return true;
    },
    onRemoveItem: async (itemId) => {
      const result = await actions.removeItem({
        environmentId: props.threadRef.environmentId,
        input: {
          threadId: props.threadRef.threadId,
          itemId,
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not remove checklist item`);
        return false;
      }
      return true;
    },
    onReorderItems: async (order) => {
      const result = await actions.reorderItems({
        environmentId: props.threadRef.environmentId,
        input: {
          threadId: props.threadRef.threadId,
          order,
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not reorder checklist items`);
        return false;
      }
      return true;
    },
    onSetTitle: async (title) => {
      const result = await actions.setTitle({
        environmentId: props.threadRef.environmentId,
        input: {
          threadId: props.threadRef.threadId,
          title,
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not rename checklist`);
        return false;
      }
      return true;
    },
    onClear: async () => {
      const result = await actions.clear({
        environmentId: props.threadRef.environmentId,
        input: { threadId: props.threadRef.threadId },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not delete checklist`);
        return false;
      }
      return true;
    },
  };

  return <ThreadChecklistPanelView state={state} callbacks={callbacks} />;
}
