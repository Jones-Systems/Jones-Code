import {
  approveButtonLabel,
  buildDestructiveDecision,
  formatDestructiveBytes,
  hasTranscriptExcerpt,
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

import { useGuardDraft } from "./attentionStores";
import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { Button } from "../../components/ui/button";
import { ScrollArea } from "../../components/ui/scroll-area";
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

function sizeLabel(bytes: number | null): string | null {
  return bytes === null ? null : `~${formatDestructiveBytes(bytes)}`;
}

/** The item's whole expected size; the footer totals what is still selected. */
function ItemSize({ label }: { label: string }) {
  return (
    <span
      data-slot="destructive-item-size"
      className="text-xs text-muted-foreground tabular-nums wrap-anywhere"
    >
      {label}
    </span>
  );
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
  const state = itemCheckState(item, selection);
  const hasDetails = itemHasDetails(item);
  const measuredSize = sizeLabel(item.sizeBytes);
  const selectedMembers = selection.get(item.id);
  const liveBytes = itemSelectedBytes(item, selection);
  return (
    <li data-slot="destructive-item" data-state={state} className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-start gap-2">
        <span
          aria-hidden
          className="mt-px w-4 shrink-0 text-end text-xs text-muted-foreground tabular-nums"
        >
          {index + 1}.
        </span>
        <Checkbox
          aria-labelledby={labelId}
          checked={state === "checked"}
          indeterminate={state === "indeterminate"}
          disabled={disabled}
          onCheckedChange={onToggleItem}
          className="mt-0.5"
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span id={labelId} className="min-w-0 text-sm wrap-anywhere">
              {item.label}
            </span>
            {item.riskLabel ? (
              <span
                data-slot="destructive-item-risk"
                className="min-w-0 rounded-full border border-border/70 px-1.5 wrap-anywhere text-2xs text-muted-foreground"
              >
                {item.riskLabel}
              </span>
            ) : null}
          </span>
          {item.description ? (
            <span
              data-slot="destructive-item-description"
              className="text-xs text-muted-foreground wrap-anywhere"
            >
              {item.description}
            </span>
          ) : null}
          {/* A written summary can be a sentence, so it wraps here: the side column never shrinks. */}
          {measuredSize === null && item.sizeSummary ? <ItemSize label={item.sizeSummary} /> : null}
        </span>
        <span className="flex shrink-0 flex-col items-end gap-0.5">
          {measuredSize === null ? null : <ItemSize label={measuredSize} />}
          {hasDetails ? (
            <button
              type="button"
              data-slot="destructive-item-expand"
              aria-expanded={expanded}
              aria-label={
                expanded
                  ? gt`Hide details for ${{ label: item.label }}`
                  : gt`Show details for ${{ label: item.label }}`
              }
              className="rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={onToggleExpanded}
            >
              {expanded ? (
                <ChevronUpIcon aria-hidden className="size-3.5" />
              ) : (
                <ChevronDownIcon aria-hidden className="size-3.5" />
              )}
            </button>
          ) : null}
        </span>
      </div>
      {hasDetails && expanded ? (
        <div
          data-slot="destructive-item-details"
          className="ms-[calc(1rem+--spacing(2)+1rem+--spacing(2))] flex min-w-0 flex-col gap-1.5 pb-1 text-xs wrap-anywhere text-muted-foreground"
        >
          {item.expandedExplanation ? <p>{item.expandedExplanation}</p> : null}
          {item.bullets && item.bullets.length > 0 ? (
            <ul className="list-disc space-y-0.5 ps-4">
              {item.bullets.map((bullet) => (
                <li key={bullet}>{bullet}</li>
              ))}
            </ul>
          ) : null}
          {item.members && item.members.length > 0 ? (
            <ul className="flex flex-col gap-1" data-slot="destructive-members">
              {item.members.map((member) => {
                const checked = selectedMembers instanceof Set && selectedMembers.has(member.id);
                const memberLabelId = `${labelId}-${member.id}`;
                return (
                  <li key={member.id} className="flex min-w-0 items-center gap-2">
                    <Checkbox
                      aria-labelledby={memberLabelId}
                      checked={checked}
                      disabled={disabled}
                      onCheckedChange={() => onToggleMember(member.id)}
                    />
                    <span
                      id={memberLabelId}
                      className="min-w-0 flex-1 text-foreground/80 wrap-anywhere"
                    >
                      {member.label}
                      {member.meta ? (
                        <span className="text-muted-foreground"> · {member.meta}</span>
                      ) : null}
                    </span>
                    {member.sizeBytes === null ? null : (
                      <span className="tabular-nums">{sizeLabel(member.sizeBytes)}</span>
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
 * note. It renders from `DestructiveBatchView`, not the wire contract.
 */
export function DestructiveGuardHoldCard({
  batch,
  draftKey,
  inline = false,
  header,
  disabled = false,
  onApprove,
  onDenyAll,
  onAttachFiles,
  className,
}: {
  batch: DestructiveBatchView;
  draftKey?: string | undefined;
  inline?: boolean;
  /** The identity header row, drawn above the hold's own sub-bar. */
  header?: ReactNode;
  disabled?: boolean;
  onApprove: (decision: DestructiveDecision, files: ReadonlyArray<File>) => void;
  onDenyAll: (note: string | null, files: ReadonlyArray<File>) => void;
  /** Called with files the user adds; when absent the paperclip is hidden. */
  onAttachFiles?: ((files: ReadonlyArray<File>) => void) | undefined;
  className?: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const noteId = useId();
  const { selection, setSelection, note, setNote } = useGuardDraft(batch, draftKey);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [attachments, setAttachments] = useState<ReadonlyArray<{ id: number; file: File }>>([]);
  const nextAttachmentId = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const files = attachments.map((attachment) => attachment.file);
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
      detached={!inline}
      variant="error"
      data-slot="destructive-hold-card"
      className={cn(
        QUIET_TINT_CLASS,
        "flex flex-col overflow-y-auto overscroll-contain",
        inline
          ? "max-h-[max(14rem,min(74dvh,calc(100dvh-12rem)))] after:shrink-0"
          : "max-h-[max(12rem,calc(100dvh-7rem))] rounded-2xl bg-card",
        className,
      )}
    >
      {header}
      <div
        data-slot="destructive-subbar"
        className="flex min-w-0 flex-wrap items-center gap-2 px-3 pt-1 pb-2"
      >
        <span
          data-slot="destructive-label"
          className="flex items-center gap-1 text-2xs font-semibold tracking-wide text-error-foreground"
        >
          <TriangleAlertIcon aria-hidden className="size-3" />
          <T>DESTRUCTIVE</T>
        </span>
        <span
          data-slot="destructive-origin"
          className="rounded-full border border-border/70 px-2 py-0.5 text-2xs text-muted-foreground"
        >
          {originPillLabel(batch.origin, m)}
        </span>
        {hasTranscriptExcerpt(batch.origin) ? (
          <button
            type="button"
            data-slot="destructive-transcript-toggle"
            aria-expanded={transcriptOpen}
            className="flex items-center gap-0.5 text-2xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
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
            className="max-h-20 basis-full overflow-y-auto wrap-anywhere text-xs text-muted-foreground italic"
          >
            “{batch.origin.transcriptExcerpt}”
          </p>
        ) : null}
      </div>
      <ScrollArea
        scrollFade
        observeContent
        radius="none"
        className="flex h-auto min-h-16 flex-col [&>[data-slot=scroll-area-viewport]]:min-h-0"
      >
        <ol
          data-slot="destructive-items"
          aria-label={gt`Items to remove`}
          className="flex min-w-0 flex-col gap-3 px-3 py-2"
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
      </ScrollArea>
      <div className="flex min-w-0 shrink-0 flex-col gap-2 border-t border-border/60 px-3 pt-3 pb-3">
        <div className="relative min-w-0 overflow-hidden rounded-md border border-input bg-background py-1.5 focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring">
          <textarea
            id={noteId}
            aria-label={gt`Note to the agent`}
            placeholder={gt`Add a note for the agent (optional)`}
            value={note}
            maxLength={4000}
            disabled={disabled}
            rows={1}
            data-slot="destructive-note"
            className={cn(
              "block min-h-5 max-h-[clamp(3.75rem,15dvh,8.75rem)] w-full resize-none overflow-y-auto overscroll-contain bg-transparent ps-3 text-sm/5 outline-none field-sizing-content wrap-anywhere disabled:opacity-50",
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
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
          <p
            data-slot="destructive-summary"
            aria-live="polite"
            className="min-w-0 flex-1 basis-full text-xs @min-[31rem]:basis-48 text-muted-foreground tabular-nums"
          >
            {summaryText}
          </p>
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
            onClick={() => onApprove(buildDestructiveDecision(batch.items, selection, note), files)}
          >
            {approveButtonLabel(summary, m)}
          </Button>
        </div>
      </div>
    </ComposerBanner.Root>
  );
}
