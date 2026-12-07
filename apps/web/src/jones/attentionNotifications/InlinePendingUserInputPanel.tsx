import { answerDraftKey } from "@t3tools/client-runtime/jones/attention-notifications";
import { T, useGT } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useEffect, type ComponentProps } from "react";

import { ComposerPendingUserInputPanel } from "../../components/chat/ComposerPendingUserInputPanel";
import { Button } from "../../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import {
  getAnswerDraftStore,
  useAnswerDraftEntry,
  useAttentionShortcutScope,
} from "./attentionStores";

/**
 * The thread's own question card, with the two additions the notification stack needs: it
 * registers with the window's shortcut arbiter so the `1`–`9` keys go to whichever panel the
 * user is in, and it can be popped out into the floating panel. While popped out it shows a
 * single line saying where the question is being answered, with a way to dock it back.
 */
export function InlinePendingUserInputPanel(
  props: ComponentProps<typeof ComposerPendingUserInputPanel>,
) {
  const gt = useGT();
  const { threadRef, pendingUserInputs } = props;
  const requestId = pendingUserInputs[0]?.requestId ?? null;
  const entry = useAnswerDraftEntry(threadRef.environmentId, threadRef.threadId, requestId ?? "");
  const { shortcutsEnabled, scopeProps } = useAttentionShortcutScope("inline");
  const poppedOut = requestId !== null && entry?.lease === "popout";
  const key =
    requestId === null
      ? null
      : answerDraftKey(threadRef.environmentId, threadRef.threadId, requestId);

  // Claim editing for this panel while it shows the question, including again once a pop-out is
  // docked back. A pop-out keeps its lease against this claim.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes which surface is editing so other windows and the dock stay out of the way
  useEffect(() => {
    if (key === null || poppedOut) return;
    getAnswerDraftStore().claimLease(key, "inline");
  }, [key, poppedOut]);

  if (key === null) return <ComposerPendingUserInputPanel {...props} />;
  if (poppedOut) {
    return (
      <div
        data-slot="attention-popped-out-banner"
        className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs text-muted-foreground"
      >
        <span className="min-w-0 flex-1 truncate">
          <T>Answering in pop-out</T>
        </span>
        <span aria-hidden>·</span>
        <Button
          type="button"
          size="xs"
          variant="link"
          data-slot="attention-dock-back"
          onClick={() => getAnswerDraftStore().dockBack(key)}
        >
          <T>Dock back</T>
        </Button>
      </div>
    );
  }
  return (
    <div data-slot="inline-pending-user-input" {...scopeProps}>
      <ComposerPendingUserInputPanel
        {...props}
        shortcutsEnabled={shortcutsEnabled && (props.shortcutsEnabled ?? true)}
        headerActions={
          <>
            {props.headerActions}
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    data-slot="attention-popout"
                    aria-label={gt`Pop out`}
                    onClick={() => getAnswerDraftStore().claimLease(key, "popout", { force: true })}
                  />
                }
              >
                <ExternalLinkIcon />
              </TooltipTrigger>
              <TooltipPopup>{gt`Pop out`}</TooltipPopup>
            </Tooltip>
          </>
        }
      />
    </div>
  );
}
