import { answerDraftKey } from "@t3tools/client-runtime/jones/attention-notifications";
import { useEffect, type ComponentProps } from "react";
import { ComposerPendingUserInputPanel } from "../../components/chat/ComposerPendingUserInputPanel";
import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { AttentionPanelButton, useAttentionPanel } from "./AttentionSidePanel";
import { getAnswerDraftStore, useAttentionShortcutScope } from "./attentionStores";

export function InlinePendingUserInputPanel(
  props: ComponentProps<typeof ComposerPendingUserInputPanel>,
) {
  const { threadRef, pendingUserInputs } = props;
  const requestId = pendingUserInputs[0]?.requestId;
  const key =
    requestId === undefined
      ? null
      : answerDraftKey(threadRef.environmentId, threadRef.threadId, requestId);
  const panel = useAttentionPanel(key);
  const { shortcutsEnabled, scopeProps } = useAttentionShortcutScope("inline");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- initialize shared answers from this window's local draft, including after a legacy pop-out
  useEffect(() => {
    if (key !== null) getAnswerDraftStore().claimLease(key, "inline");
  }, [key]);

  if (key === null) return <ComposerPendingUserInputPanel {...props} />;
  const form = (
    <div data-slot="inline-pending-user-input" {...scopeProps}>
      <ComposerPendingUserInputPanel
        {...props}
        {...(panel.inPanel ? { collapsible: false, expandableOptionPreviews: true } : {})}
        shortcutsEnabled={shortcutsEnabled && (props.shortcutsEnabled ?? true)}
        headerActions={
          <>
            {props.headerActions}
            <AttentionPanelButton {...panel} />
          </>
        }
      />
    </div>
  );
  return panel.present(
    panel.inPanel ? <ComposerBanner.Root detached>{form}</ComposerBanner.Root> : form,
  );
}
