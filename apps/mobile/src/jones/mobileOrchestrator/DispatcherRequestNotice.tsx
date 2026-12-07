import type { EnvironmentId, OrchestrationV2RunStatus, ScopedThreadRef } from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { useGT } from "gt-react-native";
import { use, useState, type ReactNode } from "react";
import { Keyboard, Platform, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useOpenThreadLink } from "../../features/threads/useOpenThreadLink";
import { OrchestratorDraftSwitchContext } from "./draftSwitchContext";
import type { DispatcherIssue, DispatcherNoticeRequest } from "./dispatcherNoticePresentation";
import { OrchestratorMessageSheet } from "./OrchestratorMessageSheet";
import { OrchestratorNotification } from "./OrchestratorNotification";
import { OrchestratorRecoveryNotice, type RecoveryAction } from "./OrchestratorRecoveryNotice";
import { RequestIdentityCue, requestAccentRail } from "./RequestCardHeading";
import type { RequestIdentity } from "./requestIdentity";

export function dispatcherIssueTitle(
  issue: DispatcherIssue,
  status: OrchestrationV2RunStatus | null,
  beforeStart: boolean,
  gt: ReturnType<typeof useGT>,
) {
  switch (issue) {
    case "failed":
      return gt`Dispatcher failed`;
    case "needs-input":
      return gt`Dispatcher needs your input`;
    case "held":
    case "destination_unreachable":
    case "declined":
    case "attach-required":
      return gt`Dispatcher routing blocked`;
    case "unknown":
    case "unconfirmed":
      return gt`Dispatcher routing unconfirmed`;
    case "stopped":
      switch (status) {
        case "cancelled":
          return beforeStart ? gt`Cancelled before start` : gt`Dispatcher cancelled`;
        case "rolled_back":
          return gt`Dispatcher rolled back`;
        default:
          return gt`Dispatcher interrupted`;
      }
  }
}

export function dispatcherIssueDetail(
  issue: DispatcherIssue,
  failure: string | undefined,
  gt: ReturnType<typeof useGT>,
) {
  switch (issue) {
    case "failed":
      return failure || gt`Failure details unavailable.`;
    case "needs-input":
      return gt`Open the dispatcher to respond to the pending request.`;
    case "stopped":
      return gt`The run stopped. Check the dispatcher before retrying.`;
    case "destination_unreachable":
      return gt`Target host unreachable. Held before send.`;
    case "held":
      return gt`The receiving environment is holding this request for review.`;
    case "declined":
      return gt`The receiving environment declined this request.`;
    case "attach-required":
      return gt`The dispatcher needs an attached checkout. Open the dispatcher to continue.`;
    case "unknown":
      return gt`Destination delivery is unknown. Check the dispatcher before retrying.`;
    case "unconfirmed":
      return gt`Destination unconfirmed. Open the dispatcher for details.`;
  }
}

const escapeMarkdown = (text: string) =>
  text.replace(/[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/g, "\\$&");

export function verifiedRoutingMarkdown(
  destinations: readonly ScopedThreadRef[],
  gt: ReturnType<typeof useGT>,
) {
  return destinations.length === 0
    ? undefined
    : [
        gt`Verified routing`,
        ...destinations.map(
          (target) =>
            `- ${formatThreadLink(target, gt`Open routed thread ${{ thread: target.threadId }}`)}`,
        ),
      ].join("\n\n");
}

export function dispatcherReceiptMarkdown(
  receipt: {
    readonly requestId?: string | undefined;
    readonly attachments: readonly string[];
    readonly provenance?: string | undefined;
    readonly detail?: string | undefined;
    readonly destinations: readonly ScopedThreadRef[];
    readonly reply?: string | undefined;
  },
  gt: ReturnType<typeof useGT>,
) {
  const { requestId, attachments, provenance, detail, destinations, reply } = receipt;
  return [
    requestId ? escapeMarkdown(gt`Request ID ${{ id: requestId }}`) : undefined,
    attachments.length > 0
      ? escapeMarkdown(gt`Attachments: ${{ names: attachments.join(", ") }}`)
      : undefined,
    provenance && escapeMarkdown(provenance),
    detail && escapeMarkdown(detail),
    verifiedRoutingMarkdown(destinations, gt),
    reply ?? gt`No finalized dispatcher reply is available for this request.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function DispatcherRequestNotice(props: {
  readonly request?: DispatcherNoticeRequest | undefined;
  readonly identity?: RequestIdentity | undefined;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly composerVisible?: boolean | undefined;
  readonly tile: boolean;
  readonly notification: "sent" | "failure" | null;
  readonly copyMessage?: boolean;
  readonly text: string;
  readonly attachmentNames?: readonly string[] | undefined;
  readonly destinations?: readonly ScopedThreadRef[] | undefined;
  readonly detail?: string | undefined;
  readonly provenance?: string | undefined;
  readonly getReply?: (() => string | undefined) | undefined;
  readonly actions: readonly RecoveryAction[];
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null);
  const openThread = useOpenThreadLink(props.environmentId);
  function finishAction(action: () => void) {
    setPendingAction(null);
    setOpen(false);
    action();
  }
  const afterEditorFlush = use(OrchestratorDraftSwitchContext);
  function openDetails() {
    const show = () => {
      Keyboard.dismiss();
      setOpen(true);
    };
    if (afterEditorFlush) afterEditorFlush(show);
    else show();
  }

  const requestId = props.request?.requestId;
  const attachments = props.attachmentNames ?? [];
  const destinations = props.destinations ?? [];
  const title = props.title;
  const markdown = open
    ? dispatcherReceiptMarkdown(
        {
          requestId,
          attachments,
          provenance: props.provenance,
          detail: props.detail,
          destinations,
          reply: props.getReply?.(),
        },
        gt,
      )
    : "";

  return (
    <>
      {props.request && props.notification ? (
        <OrchestratorNotification
          notice={{ ...props.request, kind: props.notification }}
          onOpen={openDetails}
          identity={props.identity}
        />
      ) : null}
      {props.tile ? (
        <OrchestratorRecoveryNotice
          title={title}
          accentRail={requestAccentRail(props.identity)}
          heading={
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={title}
              accessibilityHint={gt`Open the dispatcher receipt`}
              className="min-h-11 flex-row items-center gap-2 active:opacity-70"
              onPress={openDetails}
            >
              <View className="min-w-0 flex-1">
                {props.identity ? <RequestIdentityCue identity={props.identity} /> : null}
                <Text
                  accessibilityLiveRegion="polite"
                  className={
                    props.detail
                      ? "font-t3-medium text-danger-foreground"
                      : props.identity
                        ? "text-sm text-foreground-muted"
                        : "font-t3-medium text-foreground"
                  }
                >
                  {title}
                </Text>
              </View>
              <SymbolView
                name="chevron.right"
                size={12}
                tintColorClassName="accent-foreground-muted"
              />
            </Pressable>
          }
          text={props.text}
          copyMessage={props.copyMessage === true}
          danger={props.detail !== undefined}
          detail={props.detail}
          actions={props.actions}
        >
          {destinations.map((destination) => (
            <Button
              key={JSON.stringify([destination.environmentId, destination.threadId])}
              label={gt`Open routed thread ${{ thread: destination.threadId }}`}
              size="compact"
              tone="text"
              onPress={() => openThread(destination)}
            />
          ))}
          {props.children}
        </OrchestratorRecoveryNotice>
      ) : null}
      {open ? (
        <OrchestratorMessageSheet
          title={title}
          subtitle={props.subtitle}
          originalMessage={props.text}
          fullScreen
          markdown={markdown}
          environmentId={props.environmentId}
          visible={props.composerVisible !== false && pendingAction === null}
          onClose={() => setOpen(false)}
          onDismiss={pendingAction ? () => finishAction(pendingAction) : undefined}
          footer={
            props.actions.length > 0 ? (
              <View className="flex-row flex-wrap gap-2 px-4 py-3">
                {props.actions.map(({ label, disabled, onPress }) => (
                  <Button
                    key={label}
                    label={label}
                    disabled={disabled}
                    onPress={() => {
                      if (Platform.OS === "ios") setPendingAction(() => onPress);
                      else finishAction(onPress);
                    }}
                    size="compact"
                  />
                ))}
              </View>
            ) : undefined
          }
        />
      ) : null}
    </>
  );
}
