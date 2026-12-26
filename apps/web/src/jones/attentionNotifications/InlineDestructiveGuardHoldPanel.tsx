import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  applyGuardHoldOverlay,
  dismissedNotificationKey,
  guardHoldBatchView,
} from "@t3tools/client-runtime/jones/attention-notifications";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DestructiveGuardHold } from "@t3tools/contracts/jones/destructiveGuardHold";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { Button } from "../../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { AttentionQueueBar } from "./AttentionCardChrome";
import { AttentionNotificationDock } from "./AttentionNotificationDock";
import { pendingHolds, useAttentionInboxes } from "./attentionInbox";
import {
  guardAttentionEntry,
  guardDraftKey,
  guardDraftPrefix,
  type AttentionEntry,
} from "./attentionStack";
import { getAnswerDraftStore, useAnswerDrafts } from "./attentionStores";
import { DestructiveGuardHoldCard } from "./DestructiveGuardHoldCard";
import { useGuardHoldHandlers, useGuardHoldOverlayState } from "./guardHoldActions";

const inactive = Atom.make(null);

type GuardEntry = ReturnType<typeof guardAttentionEntry>;

export function InlineDestructiveGuardHoldPanel({
  threadRef: { environmentId, threadId },
  canOperateThread,
}: {
  threadRef: ScopedThreadRef;
  canOperateThread: boolean;
}) {
  const m = useMessages();
  const inboxes = useAttentionInboxes();
  const supported = inboxes.guardHoldEnvironments.has(environmentId);
  const inbox = inboxes.byEnvironment.get(environmentId);
  const fallback = supported && inbox === undefined;
  const query = fallback
    ? pendingHolds({ environmentId, input: { threadId, statuses: ["pending"] } })
    : inactive;
  const result = useAtomValue(query);
  const retry = useAtomRefresh(query);
  const overlay = useGuardHoldOverlayState();
  const holds = result && AsyncResult.isSuccess(result) ? result.value.holds : undefined;

  const entries: GuardEntry[] = [];
  const add = (candidate: DestructiveGuardHold, title: string) => {
    if (
      candidate.environmentId !== environmentId ||
      candidate.threadId !== threadId ||
      candidate.status !== "pending"
    )
      return;
    const key = dismissedNotificationKey(environmentId, candidate.holdId);
    const hold = applyGuardHoldOverlay(overlay, key, candidate);
    if (hold === null) return;
    entries.push(guardAttentionEntry(hold, guardHoldBatchView(hold, m), title, null));
  };
  if (inbox !== undefined) {
    for (const item of inbox.items) {
      if (item.kind === "guard_hold" && item.threadId === threadId)
        add(item.hold, item.threadTitle);
    }
  } else {
    for (const hold of holds ?? []) add(hold, hold.items[0]?.title ?? hold.holdId);
  }

  const authoritative = supported && (inbox !== undefined || holds !== undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retire the active thread's drafts only after an authoritative read, including during inbox outages
  useEffect(() => {
    if (!authoritative) return;
    const prefix = guardDraftPrefix(environmentId, threadId);
    const live = new Set(entries.map(({ hold }) => guardDraftKey(hold)));
    const store = getAnswerDraftStore();
    for (const key of store.keys()) {
      if (key.startsWith(prefix) && !live.has(key)) store.remove(key);
    }
  }, [authoritative, entries, environmentId, threadId]);

  if (!supported) return null;
  if (fallback && holds === undefined) {
    const failed = result !== null && AsyncResult.isFailure(result) && !result.waiting;
    return (
      <ComposerBanner.Attachment>
        <ComposerBanner.Root variant={failed ? "warning" : "info"}>
          <div role="status" className="flex items-center gap-2 px-3 py-2">
            {failed ? (
              <>
                <span>
                  <T>Could not load destructive approvals.</T>
                </span>
                <Button type="button" size="xs" variant="outline" onClick={retry}>
                  <T>Retry</T>
                </Button>
              </>
            ) : (
              <T>Checking for destructive approvals…</T>
            )}
          </div>
        </ComposerBanner.Root>
      </ComposerBanner.Attachment>
    );
  }

  if (entries.length === 0) return null;
  return (
    <GuardHoldReview entries={entries} fallback={fallback} canOperateThread={canOperateThread} />
  );
}

function GuardHoldReview({
  entries,
  fallback,
  canOperateThread,
}: {
  entries: ReadonlyArray<GuardEntry>;
  fallback: boolean;
  canOperateThread: boolean;
}) {
  const gt = useGT();
  const handlers = useGuardHoldHandlers();
  const drafts = useAnswerDrafts();
  const [selected, setSelected] = useState(entries[0]?.key);
  const current = entries.find((entry) => entry.key === selected) ?? entries[0];
  if (current === undefined) return null;
  const draftKey = guardDraftKey(current.hold);
  const popped = entries.filter(
    (entry) => drafts.get(guardDraftKey(entry.hold))?.lease === "popout",
  );
  const dockBack = (entry: AttentionEntry) => {
    if (entry.kind === "destructive" && entry.hold)
      getAnswerDraftStore().dockBack(guardDraftKey(entry.hold));
  };
  const switcher =
    entries.length > 1 ? (
      <AttentionQueueBar
        entries={entries}
        selectedKey={current.key}
        onSelect={setSelected}
        inline
      />
    ) : null;
  const header = (
    <div className="flex min-w-0 items-center gap-2 px-2 py-1">
      {switcher ?? (
        <span className="min-w-0 flex-1 truncate px-1 font-medium">{current.batch.shortTitle}</span>
      )}
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Pop out`}
              onClick={() => getAnswerDraftStore().claimLease(draftKey, "popout", { force: true })}
            />
          }
        >
          <ExternalLinkIcon />
        </TooltipTrigger>
        <TooltipPopup>{gt`Pop out`}</TooltipPopup>
      </Tooltip>
    </div>
  );
  return (
    <ComposerBanner.Attachment data-inline-guard-holds="">
      {popped.includes(current) ? (
        <ComposerBanner.Root variant="info">
          {switcher}
          <div className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">
              <T>Answering in pop-out</T> · {current.batch.shortTitle}
            </span>
            <Button type="button" size="xs" variant="link" onClick={() => dockBack(current)}>
              <T>Dock back</T>
            </Button>
          </div>
        </ComposerBanner.Root>
      ) : (
        <DestructiveGuardHoldCard
          key={draftKey}
          draftKey={draftKey}
          inline
          batch={current.batch}
          header={
            <>
              {header}
              {!canOperateThread ? (
                <p className="px-3 pb-1 text-muted-foreground">
                  <T>Read-only access. You cannot answer approvals in this thread.</T>
                </p>
              ) : null}
            </>
          }
          disabled={!canOperateThread || handlers.isResolving?.(current) === true}
          onApprove={(decision, files) => handlers.onApprove(current, decision, files)}
          onDenyAll={(note, files) => handlers.onDenyAll(current, note, files)}
        />
      )}
      {/* A separate window cannot discover holds while its inbox is unavailable. */}
      {fallback && popped.length > 0
        ? createPortal(
            <AttentionNotificationDock
              entries={popped}
              surface="popout"
              layout="floating-top"
              onOpenThread={dockBack}
              onTogglePopout={dockBack}
              onHide={dockBack}
              destructive={canOperateThread ? handlers : undefined}
            />,
            document.body,
          )
        : null}
    </ComposerBanner.Attachment>
  );
}
