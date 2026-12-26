import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { DestructiveDecision } from "@t3tools/client-runtime/jones/attention-notifications";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { T, useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useState } from "react";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { useEnvironmentScope } from "../../state/session";
import {
  AttentionMinimizedBar,
  AttentionQueueBar,
  AttentionRequestHeader,
} from "./AttentionCardChrome";
import { AttentionContextToggle } from "./AttentionContextDrawer";
import { AttentionInputBody } from "./AttentionInputBody";
import { DestructiveGuardHoldCard } from "./DestructiveGuardHoldCard";
import { draftKeyOf, selectAttentionEntry, type AttentionEntry } from "./attentionStack";
import { useAttentionShortcutScope } from "./attentionStores";

/** A request that was answered somewhere else while this window held an unsent draft for it. */
export interface AttentionTombstone {
  readonly key: string;
  readonly title: string;
  /** The draft, flattened to text for copying. */
  readonly text: string;
}

export interface DestructiveHandlers {
  readonly onApprove: (
    entry: Extract<AttentionEntry, { kind: "destructive" }>,
    decision: DestructiveDecision,
    files: ReadonlyArray<File>,
  ) => void;
  readonly onDenyAll: (
    entry: Extract<AttentionEntry, { kind: "destructive" }>,
    note: string | null,
    files: ReadonlyArray<File>,
  ) => void;
  /** An answer to this hold is on its way, so the card stays still until it lands. */
  readonly isResolving?: (entry: Extract<AttentionEntry, { kind: "destructive" }>) => boolean;
}

function Tombstone({
  tombstone,
  onDismiss,
}: {
  tombstone: AttentionTombstone;
  onDismiss: () => void;
}) {
  const gt = useGT();
  const [copied, setCopied] = useState(false);
  return (
    <div
      data-slot="attention-tombstone"
      role="status"
      className="flex min-w-0 items-center gap-2 rounded-xl border border-border/70 bg-card px-3 py-1.5 text-xs shadow-lg/10"
    >
      <span className="min-w-0 flex-1 truncate">
        <T>Answered elsewhere</T> · <span className="text-muted-foreground">{tombstone.title}</span>
      </span>
      <Button
        type="button"
        size="xs"
        variant="secondary"
        data-slot="attention-tombstone-copy"
        onClick={() => {
          void navigator.clipboard
            ?.writeText(tombstone.text)
            .then(() => setCopied(true))
            .catch(() => setCopied(false));
        }}
      >
        {copied ? <T>Copied</T> : <T>Copy my draft</T>}
      </Button>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={gt`Dismiss`}
        onClick={onDismiss}
      >
        <XIcon />
      </Button>
    </div>
  );
}

/** No resend here: the user decides that in the thread, where what the agent already has is visible. */
function StartFailureBody({
  entry,
  onOpenThread,
}: {
  entry: Extract<AttentionEntry, { kind: "start_failure" }>;
  onOpenThread: () => void;
}) {
  return (
    <div className="flex min-w-0 flex-col items-start gap-2 px-3 pt-1 pb-2">
      <p role="status" className="text-sm wrap-anywhere">
        {entry.delivery === "not_sent" ? (
          <T>Your answer was saved, but the agent did not start.</T>
        ) : (
          <T>
            Your answer was saved, but the agent did not confirm that it started. Check the thread
            before sending it again.
          </T>
        )}
      </p>
      {entry.reason === undefined ? null : (
        <p className="line-clamp-4 text-xs text-muted-foreground wrap-anywhere">{entry.reason}</p>
      )}
      <Button type="button" size="xs" variant="secondary" onClick={onOpenThread}>
        <T>Open thread</T>
      </Button>
    </div>
  );
}

/**
 * The card for one waiting request: its identity header, then the thread's own question panel, a
 * destructive hold, or word that a saved answer did not start the agent. Only the card the user is working in handles the `1`–`9` shortcuts.
 */
function AttentionCard({
  entry,
  surface,
  onOpenThread,
  onTogglePopout,
  onHide,
  onMinimize,
  destructive,
}: {
  entry: AttentionEntry;
  surface: "dock" | "popout";
  onOpenThread: (entry: AttentionEntry) => void;
  onTogglePopout: ((entry: AttentionEntry) => void) | undefined;
  onHide: (entry: AttentionEntry) => void;
  onMinimize: () => void;
  destructive: DestructiveHandlers | undefined;
}) {
  const { shortcutsEnabled, scopeProps } = useAttentionShortcutScope(surface);
  const canOperate = useEnvironmentScope(
    entry.kind === "destructive" ? entry.environmentId : null,
    AuthOrchestrationOperateScope,
  );
  // The pill sits in the header and its text in the body, so the card they share holds the state.
  const [contextOpen, setContextOpen] = useState(false);
  const header = (
    <AttentionRequestHeader
      entry={entry}
      poppedOut={surface === "popout"}
      tone={entry.kind === "destructive" ? "destructive" : "neutral"}
      onTogglePopout={
        onTogglePopout && entry.kind !== "start_failure" ? () => onTogglePopout(entry) : undefined
      }
      onHide={() => onHide(entry)}
      onMinimize={onMinimize}
      onOpenThread={() => onOpenThread(entry)}
      contextToggle={
        entry.kind === "input" ? (
          <AttentionContextToggle
            threadRef={scopeThreadRef(entry.environmentId, entry.threadId)}
            requestId={entry.requestId}
            open={contextOpen}
            onOpenChange={setContextOpen}
          />
        ) : null
      }
    />
  );
  if (entry.kind === "destructive") {
    return (
      <div data-slot="attention-card" data-kind="destructive" {...scopeProps}>
        <DestructiveGuardHoldCard
          // A new revision of the hold starts the checklist over, so no stale ticks carry across.
          key={entry.hold?.revision ?? 0}
          batch={entry.batch}
          draftKey={entry.hold === undefined ? undefined : draftKeyOf(entry)}
          header={header}
          disabled={
            !canOperate || destructive === undefined || destructive.isResolving?.(entry) === true
          }
          onApprove={(decision, files) => destructive?.onApprove(entry, decision, files)}
          onDenyAll={(note, files) => destructive?.onDenyAll(entry, note, files)}
        />
      </div>
    );
  }
  if (entry.kind === "start_failure") {
    return (
      <div data-slot="attention-card" data-kind="start_failure" {...scopeProps}>
        <ComposerBanner.Root detached className="flex flex-col">
          {header}
          <StartFailureBody entry={entry} onOpenThread={() => onOpenThread(entry)} />
        </ComposerBanner.Root>
      </div>
    );
  }
  return (
    <div data-slot="attention-card" data-kind="input" {...scopeProps}>
      <ComposerBanner.Root detached className="flex flex-col">
        {header}
        <div className="max-h-[min(36rem,calc(100dvh-10rem))] overflow-y-auto overscroll-contain">
          <AttentionInputBody
            key={entry.key}
            entry={entry}
            contextOpen={contextOpen}
            shortcutsEnabled={shortcutsEnabled}
          />
        </div>
      </ComposerBanner.Root>
    </div>
  );
}

function sameAttentionSelectionSnapshot(
  left: ReadonlyArray<AttentionEntry>,
  right: ReadonlyArray<AttentionEntry>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.key !== b.key || a.kind !== b.kind || a.waitingSince !== b.waitingSince) return false;
  }
  return true;
}

/**
 * The notification stack: one card for the request being answered, a one-row minimized form, and
 * a queue bar of pills for the rest. Hiding only removes a request from here; it stays pending. A
 * failed start waits for no answer, so hiding it dismisses it.
 */
export function AttentionNotificationDock({
  entries,
  surface,
  tombstones = [],
  layout = "floating",
  onOpenThread,
  onTogglePopout,
  onHide,
  onDismissTombstone,
  destructive,
}: {
  entries: ReadonlyArray<AttentionEntry>;
  surface: "dock" | "popout";
  tombstones?: ReadonlyArray<AttentionTombstone>;
  /**
   * `floating` sits at the bottom right of the main workspace, `floating-top` at its top right
   * (the pop-out panel inside a page, where there is no window of its own); `fill` fills a window
   * of its own. Floating cards stay inside the main workspace's insets, so they never cover a
   * Focus Mode gutter or an inline right panel.
   */
  layout?: "floating" | "floating-top" | "fill";
  onOpenThread: (entry: AttentionEntry) => void;
  onTogglePopout?: ((entry: AttentionEntry) => void) | undefined;
  onHide: (entry: AttentionEntry) => void;
  onDismissTombstone?: ((key: string) => void) | undefined;
  destructive?: DestructiveHandlers | undefined;
}) {
  const [minimized, setMinimized] = useState(false);
  const [selection, setSelection] = useState<{
    readonly pinnedKey: string | null;
    readonly entries: ReadonlyArray<AttentionEntry>;
  }>(() => ({
    pinnedKey: selectAttentionEntry(entries, null)?.key ?? null,
    entries,
  }));
  const current = selectAttentionEntry(entries, selection.pinnedKey, selection.entries);
  const currentKey = current?.key ?? null;
  // Keep the card the user is on, so an arrival never swaps it away from someone typing in it:
  // once one is showing, only its own leaving moves the choice, advancing to the next newer entry.
  if (
    currentKey !== selection.pinnedKey ||
    !sameAttentionSelectionSnapshot(entries, selection.entries)
  ) {
    setSelection({ pinnedKey: currentKey, entries });
  }

  if (current === null && tombstones.length === 0) return null;
  return (
    <div
      data-slot="attention-dock"
      data-surface={surface}
      className={cn(
        "flex min-w-0 flex-col gap-2",
        layout === "fill"
          ? "h-full w-full p-2"
          : "pointer-events-none fixed right-[calc(1rem+var(--jones-main-right-inset,0px))] z-50 w-[min(28rem,calc(100vw-var(--jones-main-left-inset,0px)-var(--jones-main-right-inset,0px)-2rem))] [&>*]:pointer-events-auto [&>*]:[-webkit-app-region:no-drag]",
        layout === "floating" && "bottom-4",
        layout === "floating-top" && "top-12",
      )}
    >
      {tombstones.map((tombstone) => (
        <Tombstone
          key={tombstone.key}
          tombstone={tombstone}
          onDismiss={() => onDismissTombstone?.(tombstone.key)}
        />
      ))}
      {current === null ? null : minimized ? (
        <AttentionMinimizedBar
          entry={current}
          additionalWaitingCount={Math.max(0, entries.length - 1)}
          hasDestructive={entries.some((entry) => entry.kind === "destructive")}
          onExpand={() => setMinimized(false)}
          onOpenThread={() => onOpenThread(current)}
        />
      ) : (
        <AttentionCard
          key={current.key}
          entry={current}
          surface={surface}
          onOpenThread={onOpenThread}
          onTogglePopout={onTogglePopout}
          onHide={onHide}
          onMinimize={() => setMinimized(true)}
          destructive={destructive}
        />
      )}
      {current !== null && entries.length > 1 ? (
        <AttentionQueueBar
          entries={entries}
          selectedKey={current.key}
          onSelect={(key) => {
            setSelection({ pinnedKey: key, entries });
            setMinimized(false);
          }}
          onHide={onHide}
        />
      ) : null}
    </div>
  );
}
