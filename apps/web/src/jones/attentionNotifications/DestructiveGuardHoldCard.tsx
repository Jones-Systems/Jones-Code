import {
  approveButtonLabel,
  buildDestructiveDecision,
  formatDestructiveBytes,
  hasTranscriptExcerpt,
  initialDestructiveSelection,
  itemCheckState,
  itemHasDetails,
  itemSelectedBytes,
  originPillLabel,
  summarizeDestructiveSelection,
  toggleDestructiveItem,
  toggleDestructiveMember,
  type DestructiveBatchItem,
  type DestructiveBatchView,
  type DestructiveDecision,
  type DestructiveSelection,
} from "@t3tools/client-runtime/jones/attention-notifications";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, PaperclipIcon, TriangleAlertIcon } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";

/**
 * Quiet native tint: the card keeps the composer banner's surface and takes its error outline at
 * a lower strength, and only the header band is tinted, so a hold reads as different without
 * becoming an alarm.
 */
const QUIET_TINT_CLASS =
  "[--chat-composer-attached-outline:color-mix(in_srgb,var(--error)_30%,transparent)] [--chat-composer-attached-tint:transparent]";

/**
 * A small badge under an item's description. Badges wrap onto their own line, and their text
 * wraps inside them, so a long size summary never takes width from the item's title.
 */
const BADGE_CLASS = "max-w-full rounded-md px-1.5 py-px text-2xs/4 wrap-break-word";

function sizeLabel(bytes: number | null): string | null {
  return bytes === null ? null : `~${formatDestructiveBytes(bytes)}`;
}

function DestructiveItemRow({
  index,
  item,
  selection,
  expanded,
  disabled,
  onToggleItem,
  onToggleMember,
  onToggleExpanded,
}: {
  index: number;
  item: DestructiveBatchItem;
  selection: DestructiveSelection;
  expanded: boolean;
  disabled: boolean;
  onToggleItem: () => void;
  onToggleMember: (memberId: string) => void;
  onToggleExpanded: () => void;
}) {
  const gt = useGT();
  const labelId = useId();
  const detailsId = useId();
  const state = itemCheckState(item, selection);
  const skipped = state === "unchecked";
  const hasDetails = itemHasDetails(item);
  const selectedMembers = selection.get(item.id);
  const liveBytes = itemSelectedBytes(item, selection);
  // The item's whole expected size; the footer totals what is still selected.
  const size = sizeLabel(item.sizeBytes) ?? item.sizeSummary ?? null;
  const hasMeta = size !== null || Boolean(item.riskLabel) || skipped || hasDetails;
  return (
    <li
      data-slot="destructive-item"
      data-state={state}
      className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 border-b border-border/60 px-2.5 py-2 last:border-b-0"
    >
      {/* The h-5 slot matches the title's line box, so the checkbox stays on its first line. */}
      <span className="flex h-5 items-center">
        <Checkbox
          aria-labelledby={labelId}
          checked={state === "checked"}
          indeterminate={state === "indeterminate"}
          disabled={disabled}
          onCheckedChange={onToggleItem}
        />
      </span>
      <div data-slot="destructive-item-body" className="flex min-w-0 flex-col gap-1">
        <p
          data-slot="destructive-item-title"
          className={cn(
            "text-sm/5 font-medium wrap-break-word",
            skipped ? "text-muted-foreground" : "text-foreground",
          )}
        >
          <span
            aria-hidden
            className="me-1.5 text-xs font-normal text-muted-foreground tabular-nums"
          >
            {index + 1}.
          </span>
          <span id={labelId}>{item.label}</span>
        </p>
        {item.description ? (
          <p
            data-slot="destructive-item-description"
            className="text-xs/4.5 text-muted-foreground wrap-break-word"
          >
            {item.description}
          </p>
        ) : null}
        {hasMeta ? (
          <div
            data-slot="destructive-item-meta"
            className="flex min-w-0 flex-wrap items-center gap-1.5 pt-0.5"
          >
            {size === null ? null : (
              <span
                data-slot="destructive-item-size"
                className={cn(BADGE_CLASS, "bg-muted text-muted-foreground tabular-nums")}
              >
                {size}
              </span>
            )}
            {item.riskLabel ? (
              <span
                data-slot="destructive-item-risk"
                className={cn(
                  BADGE_CLASS,
                  "border border-error/24 bg-error/8 font-medium text-error-foreground",
                )}
              >
                {item.riskLabel}
              </span>
            ) : null}
            {skipped ? (
              <span
                data-slot="destructive-item-skipped"
                className={cn(
                  BADGE_CLASS,
                  "border border-dashed border-border text-muted-foreground",
                )}
              >
                <T>Skipped</T>
              </span>
            ) : null}
            {hasDetails ? (
              <button
                type="button"
                data-slot="destructive-item-expand"
                aria-expanded={expanded}
                aria-controls={expanded ? detailsId : undefined}
                aria-label={
                  expanded
                    ? gt`Hide details for ${{ label: item.label }}`
                    : gt`Show details for ${{ label: item.label }}`
                }
                className="ms-auto flex shrink-0 items-center gap-0.5 rounded-md px-1 text-2xs/5 font-medium text-muted-foreground outline-none hover:bg-muted/60 hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={onToggleExpanded}
              >
                <T>Details</T>
                <ChevronDownIcon
                  aria-hidden
                  className={cn(
                    "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                    expanded && "rotate-180",
                  )}
                />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {hasDetails && expanded ? (
        <div
          id={detailsId}
          data-slot="destructive-item-details"
          className="col-start-2 mt-2 flex min-w-0 flex-col gap-2 border-s-2 border-border/70 ps-3 text-xs/4.5 text-muted-foreground"
        >
          {item.expandedExplanation ? (
            <p className="whitespace-pre-line text-foreground/80 wrap-break-word">
              {item.expandedExplanation}
            </p>
          ) : null}
          {item.bullets && item.bullets.length > 0 ? (
            <ul className="list-disc space-y-0.5 ps-4 wrap-break-word marker:text-muted-foreground/70">
              {item.bullets.map((bullet) => (
                <li key={bullet}>{bullet}</li>
              ))}
            </ul>
          ) : null}
          {item.members && item.members.length > 0 ? (
            <ul
              data-slot="destructive-members"
              className="flex flex-col divide-y divide-border/50 rounded-lg border border-border/60"
            >
              {item.members.map((member) => {
                const checked = selectedMembers instanceof Set && selectedMembers.has(member.id);
                const memberLabelId = `${labelId}-${member.id}`;
                const memberMetaId = `${memberLabelId}-meta`;
                return (
                  <li
                    key={member.id}
                    data-slot="destructive-member"
                    data-state={checked ? "checked" : "unchecked"}
                    className="flex min-w-0 items-start gap-2 px-2 py-1.5"
                  >
                    <span className="flex h-4.5 items-center">
                      <Checkbox
                        aria-labelledby={memberLabelId}
                        aria-describedby={member.meta ? memberMetaId : undefined}
                        checked={checked}
                        disabled={disabled}
                        onCheckedChange={() => onToggleMember(member.id)}
                      />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span
                        id={memberLabelId}
                        className={cn(
                          "wrap-break-word",
                          checked ? "text-foreground/85" : "text-muted-foreground",
                        )}
                      >
                        {member.label}
                      </span>
                      {member.meta ? (
                        <span id={memberMetaId} className="text-2xs/4 wrap-break-word">
                          {member.meta}
                        </span>
                      ) : null}
                    </span>
                    {member.sizeBytes === null ? null : (
                      <span className="shrink-0 tabular-nums">{sizeLabel(member.sizeBytes)}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {item.members && item.members.length > 0 && liveBytes.known ? (
            <p data-slot="destructive-item-live-size" className="tabular-nums">
              {gt`Selected here: ${{ size: `~${formatDestructiveBytes(liveBytes.bytes)}` }}`}
            </p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/**
 * A hold on a destructive batch: a numbered checklist the user can approve in part, with the
 * running count and size of the selection. Approving hands back exactly what was ticked, plus any
 * note. It renders from `DestructiveBatchView`, not the wire contract. Only the checklist scrolls.
 */
export function DestructiveGuardHoldCard({
  batch,
  header,
  disabled = false,
  fill = false,
  onApprove,
  onDenyAll,
  onAttachFiles,
  className,
}: {
  batch: DestructiveBatchView;
  /** The identity header row, drawn above the hold's own sub-bar. */
  header?: ReactNode;
  disabled?: boolean;
  /**
   * The card fills a height-bound column, such as a pop-out window: it grows to its content and
   * the checklist gives way once the window runs out of room. Otherwise the checklist takes a
   * share of the viewport.
   */
  fill?: boolean;
  onApprove: (decision: DestructiveDecision, files: ReadonlyArray<File>) => void;
  onDenyAll: (note: string | null, files: ReadonlyArray<File>) => void;
  /** Called with files the user adds; when absent the paperclip is hidden. */
  onAttachFiles?: ((files: ReadonlyArray<File>) => void) | undefined;
  className?: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const noteId = useId();
  const [selection, setSelection] = useState<DestructiveSelection>(() =>
    initialDestructiveSelection(batch.items),
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [note, setNote] = useState("");
  const [attachments, setAttachments] = useState<ReadonlyArray<{ id: number; file: File }>>([]);
  const nextAttachmentId = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const files = attachments.map((attachment) => attachment.file);
  const origin = originPillLabel(batch.origin, m);
  const summary = summarizeDestructiveSelection(batch.items, selection);
  const size = sizeLabel(summary.selectedBytes);
  const sizeText = size === null ? null : `${size}${summary.sizeIsPartial ? "+" : ""}`;
  const selectedCount = summary.selectedCount;
  const skippedCount = summary.skippedCount;
  const summaryText =
    sizeText === null
      ? gt`${{ selectedCount }} selected · ${{ skippedCount }} skipped`
      : gt`${{ selectedCount }} selected (${{ sizeText }} to remove) · ${{ skippedCount }} skipped`;

  const toggleExpanded = (itemId: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };

  return (
    <ComposerBanner.Root
      detached
      variant="error"
      data-slot="destructive-hold-card"
      className={cn(QUIET_TINT_CLASS, "flex flex-col", fill && "min-h-0", className)}
    >
      {header}
      <div
        data-slot="destructive-subbar"
        className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 pt-1 pb-2"
      >
        <span
          data-slot="destructive-label"
          className="flex items-center gap-1 text-2xs font-semibold tracking-wide text-error-foreground"
        >
          <TriangleAlertIcon aria-hidden className="size-3" />
          <T>DESTRUCTIVE</T>
        </span>
        {origin.length > 0 ? (
          <span
            data-slot="destructive-origin"
            className="max-w-full truncate rounded-full border border-border/70 px-2 py-0.5 text-2xs text-muted-foreground"
          >
            {origin}
          </span>
        ) : null}
        {hasTranscriptExcerpt(batch.origin) ? (
          <button
            type="button"
            data-slot="destructive-transcript-toggle"
            aria-expanded={transcriptOpen}
            className="flex items-center gap-0.5 rounded-sm text-2xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => setTranscriptOpen((open) => !open)}
          >
            <T>Transcript snippet</T>
            {transcriptOpen ? (
              <ChevronUpIcon aria-hidden className="size-3" />
            ) : (
              <ChevronDownIcon aria-hidden className="size-3" />
            )}
          </button>
        ) : null}
        {transcriptOpen && hasTranscriptExcerpt(batch.origin) ? (
          <p
            data-slot="destructive-transcript"
            className="basis-full text-xs text-muted-foreground italic wrap-break-word"
          >
            “{batch.origin.transcriptExcerpt}”
          </p>
        ) : null}
      </div>
      <ol
        data-slot="destructive-items"
        aria-label={gt`Items to remove`}
        className={cn(
          "mx-3 flex min-w-0 flex-col overflow-y-auto overscroll-contain rounded-xl border border-border/70 bg-background/50 dark:bg-background/25",
          fill ? "min-h-16" : "max-h-[clamp(8rem,calc(100dvh-20rem),28rem)]",
        )}
      >
        {batch.items.map((item, index) => (
          <DestructiveItemRow
            key={item.id}
            index={index}
            item={item}
            selection={selection}
            expanded={expanded.has(item.id)}
            disabled={disabled}
            onToggleItem={() =>
              setSelection((current) => toggleDestructiveItem(batch.items, current, item.id))
            }
            onToggleMember={(memberId) =>
              setSelection((current) =>
                toggleDestructiveMember(batch.items, current, item.id, memberId),
              )
            }
            onToggleExpanded={() => toggleExpanded(item.id)}
          />
        ))}
      </ol>
      <div data-slot="destructive-footer" className="flex min-w-0 flex-col gap-2 px-3 pt-2.5 pb-3">
        <div className="relative min-w-0">
          <textarea
            id={noteId}
            aria-label={gt`Note to the agent`}
            placeholder={gt`Add a note for the agent (optional)`}
            value={note}
            disabled={disabled}
            rows={1}
            data-slot="destructive-note"
            className={cn(
              "block w-full resize-none overflow-y-auto rounded-md border border-input bg-background py-1.5 ps-3 text-sm/5 outline-none [scrollbar-width:none] [&::-webkit-scrollbar]:hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50",
              onAttachFiles ? "pe-10" : "pe-3",
            )}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => event.stopPropagation()}
          />
          {onAttachFiles ? (
            <div className="absolute end-0.5 bottom-0.5">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                aria-label={gt`Choose files for the note`}
                tabIndex={-1}
                className="hidden"
                onChange={(event) => {
                  const picked = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = "";
                  if (picked.length === 0) return;
                  setAttachments((current) => [
                    ...current,
                    ...picked.map((file) => ({ id: nextAttachmentId.current++, file })),
                  ]);
                  onAttachFiles(picked);
                }}
              />
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={disabled}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => fileInputRef.current?.click()}
                      aria-label={gt`Attach files to note`}
                    />
                  }
                >
                  <PaperclipIcon />
                </TooltipTrigger>
                <TooltipPopup>{gt`Attach files to note`}</TooltipPopup>
              </Tooltip>
            </div>
          ) : null}
        </div>
        {attachments.length > 0 ? (
          <ul
            className="space-y-0.5 text-xs text-muted-foreground"
            aria-label={gt`Note attachments`}
          >
            {attachments.map(({ id, file }) => (
              <li key={id} className="truncate">
                {file.name}
              </li>
            ))}
          </ul>
        ) : null}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <p
            data-slot="destructive-summary"
            aria-live="polite"
            className="min-w-0 flex-1 basis-48 text-xs text-muted-foreground tabular-nums"
          >
            {summaryText}
          </p>
          <div className="ms-auto flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-slot="destructive-deny"
              disabled={disabled}
              onClick={() =>
                onDenyAll(buildDestructiveDecision(batch.items, selection, note).note, files)
              }
            >
              <T>Deny all</T>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive-outline"
              data-slot="destructive-approve"
              disabled={disabled || summary.selectedCount === 0}
              onClick={() =>
                onApprove(buildDestructiveDecision(batch.items, selection, note), files)
              }
            >
              {approveButtonLabel(summary, note, m)}
            </Button>
          </div>
        </div>
      </div>
    </ComposerBanner.Root>
  );
}
