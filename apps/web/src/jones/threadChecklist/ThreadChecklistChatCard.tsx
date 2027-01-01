import { groupChecklistByStatus } from "@t3tools/client-runtime/jones/thread-checklist";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  summarizeThreadChecklist,
  THREAD_CHECKLIST_MAX_ITEM_TEXT_LENGTH,
  type ThreadChecklistItem,
} from "@t3tools/contracts/jones/threadChecklist";
import { useGT } from "gt-react";
import { ListChecksIcon, PanelRightOpenIcon, PlusIcon, WifiOffIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { cn } from "../../lib/utils";
import { type ThreadChecklistViewState, useThreadChecklist } from "./atoms";
import {
  ChecklistCheckbox,
  ChecklistNotes,
  ChecklistStatusBadge,
  SubtaskActions,
  useChecklistSubtasks,
  statusTone,
  useChecklistStatusLabels,
  type ThreadChecklistCallbacks,
  useOptimisticChecklistItems,
  useThreadChecklistCallbacks,
} from "./checklistParts";
import { openThreadChecklistInSidePanel } from "./selection";

/** Long checklists stay compact in the conversation; the rest is one click away. */
const COLLAPSED_ITEM_LIMIT = 12;

function ChatNote({ text }: { readonly text: string }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const preview = text.slice(0, 240).split("\n", 5).join("\n").trimEnd();
  if (preview.length === text.length) return <ChecklistNotes text={text} />;
  return (
    <>
      <ChecklistNotes text={expanded ? text : `${preview}…`} />
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="mt-0.5 rounded text-2xs font-medium text-muted-foreground hover:text-foreground"
      >
        {expanded ? gt`Show less` : gt`Show full note`}
      </button>
    </>
  );
}

/**
 * A live, interactive checklist an agent showed in the chat. It reads and writes the same
 * server-persisted checklist as the side panel, so checking an item in either place updates both.
 */
export function ThreadChecklistChatCardView(props: {
  readonly state: ThreadChecklistViewState;
  readonly callbacks: ThreadChecklistCallbacks;
  /** The checklist the agent showed. */
  readonly checklistId: string;
  /** Absent when the checklist belongs to another thread than the open conversation. */
  readonly onOpenInSidePanel?: ((checklistId: string) => void) | undefined;
}) {
  const gt = useGT();
  const labels = useChecklistStatusLabels();
  const { state, callbacks } = props;
  const [selectedId, setSelectedId] = useState(props.checklistId);
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const checklist =
    state.checklists.find((entry) => entry.checklistId === selectedId) ??
    (state.multipleSupported ? null : (state.checklists[0] ?? null));
  const { items, toggle } = useOptimisticChecklistItems(checklist, callbacks.onUpdateItem);

  const tree = useChecklistSubtasks(items, selectedId);
  const shell = (children: ReactNode) => (
    <div
      data-testid="thread-checklist-chat-card"
      data-checklist-id={selectedId}
      className="my-1 w-full max-w-xl rounded-xl border border-border/80 bg-card text-card-foreground shadow-xs"
    >
      {children}
    </div>
  );

  if (!state.supported || state.noAccess) {
    return null;
  }

  if (checklist === null) {
    const loadingNow = state.loading || (state.reconnecting && state.checklists.length === 0);
    return shell(
      <div className="flex items-center gap-2 px-3.5 py-3 text-xs text-muted-foreground">
        {state.reconnecting ? (
          <WifiOffIcon aria-hidden className="size-3.5 shrink-0" />
        ) : (
          <ListChecksIcon aria-hidden className="size-3.5 shrink-0" />
        )}
        <span>
          {loadingNow
            ? gt`Loading checklist…`
            : state.failed
              ? gt`Could not load this checklist.`
              : gt`This checklist was deleted.`}
        </span>
      </div>,
    );
  }

  const checklistKey = checklist.checklistId;
  const target = state.multipleSupported ? checklistKey : null;
  const summary = summarizeThreadChecklist({ items });
  const progressPct = summary.total === 0 ? 0 : Math.round((summary.done / summary.total) * 100);
  const showSwitcher = state.checklists.length > 1;

  const groups = groupChecklistByStatus(items);
  const roots = items.filter((item) => item.parentId == null);
  const rootGroups = groupChecklistByStatus(roots).map((group) => ({
    ...group,
    items: tree.expand(group.items),
  }));
  const ordered = rootGroups.flatMap((group) => group.items);
  const hiddenCount = expanded ? 0 : Math.max(0, ordered.length - COLLAPSED_ITEM_LIMIT);
  const preview = new Set(ordered.slice(0, COLLAPSED_ITEM_LIMIT));
  const visible = hiddenCount
    ? rootGroups
        .map((group) => ({ ...group, items: group.items.filter((item) => preview.has(item)) }))
        .filter((group) => group.items.length)
    : rootGroups;

  const handleToggle = (item: ThreadChecklistItem) => {
    if (!state.canEdit) return;
    void toggle(item, target);
  };

  const handleAdd = async (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || !state.canEdit || submitting) return;
    setSubmitting(true);
    const ok = await callbacks
      .onAddItem({ checklistId: target, text, status: "open" })
      .catch(() => false);
    setSubmitting(false);
    // Keep what was typed for the next item while this one was being added.
    if (ok) setDraft((current) => (current === draft ? "" : current));
  };

  return shell(
    <>
      <div className="flex items-center gap-2 px-3.5 pt-3 pb-2">
        <ListChecksIcon
          aria-hidden
          className={cn(
            "size-4 shrink-0",
            summary.total > 0 && summary.done === summary.total
              ? "text-success"
              : "text-muted-foreground",
          )}
        />
        <span className="min-w-0 flex-1 truncate text-xs font-semibold">{checklist.title}</span>
        {summary.total > 0 ? (
          <span
            data-testid="thread-checklist-chat-card-progress"
            className="shrink-0 text-2xs font-medium text-muted-foreground tabular-nums"
          >
            {summary.done}/{summary.total}
          </span>
        ) : null}
        {props.onOpenInSidePanel ? (
          <Button
            type="button"
            variant="ghost-muted"
            size="xs"
            className="shrink-0"
            data-testid="thread-checklist-chat-card-open"
            onClick={() => props.onOpenInSidePanel?.(checklistKey)}
          >
            <PanelRightOpenIcon className="size-3.5" />
            {gt`Open in side panel`}
          </Button>
        ) : null}
      </div>

      {showSwitcher ? (
        <div
          role="tablist"
          aria-label={gt`Checklists`}
          className="flex gap-1 overflow-x-auto px-3 pb-2"
        >
          {state.checklists.map((entry) => {
            const entrySummary = summarizeThreadChecklist(entry);
            const selected = entry.checklistId === checklistKey;
            return (
              <button
                key={entry.checklistId}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => {
                  setSelectedId(entry.checklistId);
                  setExpanded(false);
                }}
                className={cn(
                  "flex max-w-40 shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 text-2xs font-medium transition-colors",
                  selected
                    ? "border-border bg-secondary text-foreground"
                    : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                )}
              >
                <span className="truncate">{entry.title}</span>
                {entrySummary.total > 0 ? (
                  <span className="tabular-nums opacity-70">
                    {entrySummary.done}/{entrySummary.total}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {summary.total > 0 ? (
        <div className="mx-3.5 mb-2 h-1 overflow-hidden rounded-full bg-muted">
          <div
            className={cn(
              "h-full rounded-full transition-all duration-200",
              summary.done === summary.total ? "bg-success" : "bg-primary",
            )}
            style={{ width: `${progressPct}%` }}
          />
        </div>
      ) : null}

      {groups.length ? (
        <div className="mx-3.5 mb-2 flex flex-wrap gap-1">
          {groups.map(({ status, items: members }) => (
            <span
              key={status}
              className={cn(
                "inline-flex items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-2xs font-medium",
                statusTone[status],
              )}
            >
              {labels[status]} <span className="tabular-nums">{members.length}</span>
            </span>
          ))}
        </div>
      ) : null}

      {state.reconnecting ? (
        <div className="mx-3.5 mb-2 flex items-center gap-1.5 rounded-md bg-muted/60 px-2 py-1 text-2xs text-muted-foreground">
          <WifiOffIcon aria-hidden className="size-3 shrink-0" />
          <span>{gt`Reconnecting… Showing last synced checklist.`}</span>
        </div>
      ) : null}

      <div className="flex flex-col gap-2 px-2.5 pb-2">
        {items.length === 0 ? (
          <p className="px-1 py-2 text-xs text-muted-foreground">{gt`No checklist items yet`}</p>
        ) : (
          visible.map((group) => (
            <section
              key={group.key}
              aria-label={labels[group.status]}
              className="border-t border-border/50 pt-1 first:border-0 first:pt-0"
            >
              <ul className="flex flex-col">
                {group.items.map((item) => (
                  <li
                    key={JSON.stringify([checklistKey, item.id])}
                    data-checklist-item-id={item.id}
                    className={cn(
                      "flex items-start gap-2 rounded-md px-1 py-1 hover:bg-muted/35",
                      item.parentId && "ms-5 border-s border-border/60",
                    )}
                  >
                    <ChecklistCheckbox
                      item={item}
                      disabled={!state.canEdit}
                      onToggle={() => handleToggle(item)}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={cn(
                            "text-xs leading-5 wrap-anywhere",
                            item.status === "done"
                              ? "text-muted-foreground line-through"
                              : "text-foreground",
                          )}
                        >
                          {item.text}
                        </span>
                        <SubtaskActions
                          item={item}
                          {...tree.controls(item)}
                          onAdd={
                            state.subtasksSupported && state.canEdit && !item.parentId
                              ? (text) =>
                                  callbacks.onAddItem({
                                    checklistId: target,
                                    text,
                                    status: "open",
                                    parentId: item.id,
                                  })
                              : undefined
                          }
                        />
                        {item.parentId ? (
                          <>
                            <span className="sr-only">{gt`Subtask of ${tree.byId.get(item.parentId)?.text}`}</span>
                            <ChecklistStatusBadge status={item.status} />
                          </>
                        ) : item.section ? (
                          <span className="max-w-full truncate text-3xs text-muted-foreground">
                            {item.section}
                          </span>
                        ) : null}
                      </div>
                      {item.note ? <ChatNote text={item.note} /> : null}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
        {hiddenCount > 0 || expanded ? (
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            className="self-start rounded px-1 text-2xs font-medium text-muted-foreground hover:text-foreground"
          >
            {expanded ? gt`Show fewer` : gt`Show ${{ count: hiddenCount }} more`}
          </button>
        ) : null}
      </div>

      {state.canEdit ? (
        <form
          onSubmit={(event) => void handleAdd(event)}
          className="flex items-center gap-1.5 border-t border-border/70 px-3 py-2"
        >
          <Input
            aria-label={gt`Add checklist item`}
            placeholder={gt`Add checklist item…`}
            data-testid="thread-checklist-chat-card-add-input"
            value={draft}
            maxLength={THREAD_CHECKLIST_MAX_ITEM_TEXT_LENGTH}
            onChange={(event) => setDraft(event.target.value)}
            size="sm"
            className="flex-1"
          />
          <Button
            type="submit"
            size="sm"
            variant="ghost-muted"
            aria-label={gt`Add`}
            disabled={submitting || draft.trim().length === 0}
          >
            <PlusIcon className="size-3.5" />
          </Button>
        </form>
      ) : null}
    </>,
  );
}

export default function ThreadChecklistChatCard(props: {
  /** The thread that owns the checklist. */
  readonly threadRef: ScopedThreadRef;
  readonly checklistId: string;
  /** The conversation showing the card; its side panel can open the checklist when it owns it. */
  readonly conversationThreadRef: ScopedThreadRef | null;
}) {
  const state = useThreadChecklist(props.threadRef, true);
  const callbacks = useThreadChecklistCallbacks(
    props.threadRef,
    state.multipleSupported,
    state.enhancedSupported,
  );
  const conversation = props.conversationThreadRef;
  const ownsChecklist =
    conversation !== null &&
    conversation.environmentId === props.threadRef.environmentId &&
    conversation.threadId === props.threadRef.threadId;
  return (
    <ThreadChecklistChatCardView
      state={state}
      callbacks={callbacks}
      checklistId={props.checklistId}
      onOpenInSidePanel={
        ownsChecklist
          ? (checklistId) => openThreadChecklistInSidePanel(conversation, checklistId)
          : undefined
      }
    />
  );
}
