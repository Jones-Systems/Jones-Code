import {
  dispatcherRoutingDestinations,
  dispatcherSlotFailure,
  type DispatcherFailureRecovery,
} from "@t3tools/client-runtime/jones/dispatcher";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useOpenThreadLink } from "../../features/threads/useOpenThreadLink";
import { useThreadShell } from "../../state/entities";
import { useTurnItemDetail } from "../../state/queries";
import { useEnvironmentThread } from "../../state/threads";
import {
  deriveMobileDispatcherFailure,
  type DispatcherRecovery,
  type DispatcherRecoveryTarget,
} from "./dispatcherFailure";
import { readOrchestratorRequest } from "./draft";
import { DispatcherRequestNotice } from "./DispatcherRequestNotice";
import {
  dispatcherNoticeKey,
  dispatcherRecoveryNoticeRequest,
  type DispatcherNoticeRequest,
} from "./dispatcherNoticePresentation";
import { observedRoutingEvidence } from "./receipts";
import { confirmedDestinations } from "./DispatcherReceipt";
import { resolveRequestIdentity, type RequestIdentity } from "./requestIdentity";
import { useDispatcherResend } from "./useDispatcherResend";

interface Actions {
  readonly target: DispatcherRecoveryTarget;
  readonly composerVisible?: boolean | undefined;
  readonly onChangeModel: (ref: ScopedThreadRef) => void;
  readonly onOpenDispatcher: ((ref: ScopedThreadRef) => void) | undefined;
  readonly onUseManualThread?: (() => void) | undefined;
  readonly onRotateDispatcher: ((target: DispatcherRecoveryTarget) => void) | undefined;
  readonly rotationPending: boolean | undefined;
  readonly rotationBusy: boolean | undefined;
  readonly onRetryRotation: (() => void) | undefined;
}

export interface ProjectedDispatcherNotice {
  readonly requestKey: string | undefined;
  readonly card: ReactNode;
}

export function ProjectedDispatcherFailure({
  localRecords,
  renderRequests,
  ...actions
}: Actions & {
  readonly localRecords: readonly DispatcherRecovery[];
  readonly renderRequests: (notice?: ProjectedDispatcherNotice) => ReactNode;
}) {
  const m = useMessages();
  const { target } = actions;
  const shell = useThreadShell(target);
  const kind = dispatcherSlotFailure(target.slot);
  const observe =
    kind === "run_failed" || kind === "needs_checkout" || shell?.latestRun?.status === "failed";
  const state = useEnvironmentThread(
    observe ? target.environmentId : null,
    observe ? target.threadId : null,
  );
  const recovery = deriveMobileDispatcherFailure(
    target,
    Option.getOrUndefined(state.data),
    state.status === "live",
    shell?.runtime,
  );
  const original = recovery?.message;
  const envelope = original && readOrchestratorRequest(original.text);
  const request = envelope
    ? { environmentId: target.environmentId, threadId: target.threadId, requestId: envelope.id }
    : undefined;
  const key = request && dispatcherNoticeKey(request);
  const failedRunId =
    recovery?.runId ?? (shell?.latestRun?.status === "failed" ? shell.latestRun.runId : undefined);
  // Local custody comes with narrower retry checks. A checkout issue still needs its slot actions.
  const claimedLocally =
    recovery?.kind === "run_failed" &&
    localRecords.some((record) =>
      key
        ? dispatcherNoticeKey(dispatcherRecoveryNoticeRequest(record)) === key
        : failedRunId !== undefined && record.runId === failedRunId,
    );
  const projected = recovery && !claimedLocally ? recovery : null;
  return renderRequests(
    projected
      ? {
          requestKey: key,
          card: (
            <ProjectedRecoveryCard
              key={key ?? projected.runId ?? projected.kind}
              {...actions}
              request={request}
              identity={
                request && original
                  ? resolveRequestIdentity(
                      { ...request, sourceMessageId: original.id },
                      { ...request, messages: [original] },
                      m,
                    )
                  : undefined
              }
              text={envelope?.text ?? projected.preview ?? ""}
              recovery={projected}
              shell={shell}
            />
          ),
        }
      : undefined,
  );
}

export function SendAgainNote() {
  const gt = useGT();
  return (
    <Text className="text-sm text-foreground">
      {gt`The first attempt reached the agent, then failed before it routed anything or replied. Sending again starts a second attempt.`}
    </Text>
  );
}

function RecoveryDestination({
  target,
  onOpen,
}: {
  readonly target: ScopedThreadRef;
  readonly onOpen: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  return (
    <Button label={gt`Open Thread`} tone="text" size="compact" onPress={() => onOpen(target)} />
  );
}

function DeferredDestination({
  target,
  call,
  requestId,
  onOpen,
}: {
  readonly target: DispatcherRecoveryTarget;
  readonly call: DispatcherFailureRecovery["calls"][number];
  readonly requestId: string | undefined;
  readonly onOpen: (ref: ScopedThreadRef) => void;
}) {
  const detail = useTurnItemDetail({
    environmentId: target.environmentId,
    row: {
      position: call.ordinal,
      visibility: "local",
      sourceThreadId: call.threadId,
      sourceItemId: call.id,
      item: call,
    },
  });
  const item = detail.data?.item;
  if (item?.type !== "dynamic_tool" || item.id !== call.id || item.runId !== call.runId)
    return null;
  const destinations = requestId
    ? confirmedDestinations([observedRoutingEvidence(target.environmentId, requestId, item)])
    : dispatcherRoutingDestinations(target, [item]);
  return destinations.map((destination) => (
    <RecoveryDestination key={JSON.stringify(destination)} target={destination} onOpen={onOpen} />
  ));
}

function ProjectedRecoveryCard({
  recovery,
  request,
  identity,
  text,
  target,
  shell,
  ...actions
}: Actions & {
  readonly recovery: DispatcherFailureRecovery;
  readonly request: DispatcherNoticeRequest | undefined;
  readonly identity: RequestIdentity | undefined;
  readonly text: string;
  readonly shell: ReturnType<typeof useThreadShell>;
}) {
  const gt = useGT();
  const openThread = useOpenThreadLink(target.environmentId);
  const { canResend, resend } = useDispatcherResend(target, recovery);
  const [feedback, setFeedback] = useState<string>();
  const [retrySubmitted, setRetrySubmitted] = useState(false);
  const title =
    recovery.kind === "needs_checkout"
      ? gt`Dispatcher needs checkout`
      : recovery.kind === "needs_reset"
        ? gt`Dispatcher needs reset`
        : gt`Dispatcher turn failed`;
  const source =
    recovery.source === "voice"
      ? gt`Voice / Jarvis`
      : recovery.source === "mobile"
        ? gt`Mobile`
        : gt`Desktop/Web`;

  async function retryPrompt() {
    setRetrySubmitted(true);
    setFeedback(recovery.sendAgainId ? gt`Sending again…` : gt`Submitting retry…`);
    const outcome = await resend();
    if (outcome === null || outcome === "unprepared") {
      setRetrySubmitted(false);
      setFeedback(gt`Could not prepare the Dispatcher retry. Check its latest state.`);
    } else if (outcome === "accepted") {
      setFeedback(
        recovery.sendAgainId
          ? gt`Sent again. The failed turn stays in the Dispatcher.`
          : gt`Retry submitted.`,
      );
    } else {
      setFeedback(gt`Retry delivery is unconfirmed. Check the Dispatcher before sending again.`);
    }
  }

  const destinations = request
    ? confirmedDestinations(
        recovery.calls.map((item) =>
          observedRoutingEvidence(target.environmentId, request.requestId, item),
        ),
      )
    : recovery.destinations;
  return (
    <DispatcherRequestNotice
      request={request}
      identity={identity}
      environmentId={target.environmentId}
      composerVisible={actions.composerVisible}
      notification={{
        environmentId: target.environmentId,
        threadId: target.threadId,
        requestId:
          request?.requestId ??
          JSON.stringify([recovery.kind, recovery.runId ?? target.slot?.revision]),
        kind: "failure",
        ...(recovery.message ? { messageId: recovery.message.id } : {}),
        issue: recovery.kind === "run_failed" ? "failed" : recovery.kind,
      }}
      attachmentNames={recovery.message?.attachments.map(({ name }) => name)}
      destinations={destinations}
      title={[title, recovery.source ? source : undefined, target.label]
        .filter(Boolean)
        .join(" · ")}
      text={text}
      detail={
        recovery.reason ??
        (recovery.kind === "needs_checkout"
          ? gt`The workspace or worktree is unavailable.`
          : recovery.kind === "needs_reset"
            ? gt`The backing thread is unavailable.`
            : gt`Failure details unavailable.`)
      }
      actions={[
        ...(canResend
          ? [
              {
                label: recovery.sendAgainId ? gt`Send again` : gt`Retry prompt`,
                disabled: retrySubmitted,
                onPress: () => void retryPrompt(),
              },
            ]
          : []),
        ...(shell && target.canOperate
          ? [{ label: gt`Switch model / provider`, onPress: () => actions.onChangeModel(target) }]
          : []),
        ...(target.slot && target.canOperate && actions.onRotateDispatcher
          ? [
              {
                label: actions.rotationPending
                  ? gt`Retry dispatcher change`
                  : gt`Rotate Dispatcher`,
                disabled: actions.rotationBusy === true,
                onPress: () =>
                  actions.rotationPending
                    ? actions.onRetryRotation?.()
                    : actions.onRotateDispatcher?.(target),
              },
            ]
          : []),
        ...((recovery.kind === "needs_reset" || recovery.kind === "needs_checkout") &&
        actions.onUseManualThread
          ? [{ label: gt`Use a thread on this phone`, onPress: actions.onUseManualThread }]
          : []),
        ...(recovery.kind !== "needs_reset" && actions.onOpenDispatcher
          ? [
              {
                label: gt`View original dispatcher`,
                onPress: () => actions.onOpenDispatcher?.(target),
              },
            ]
          : []),
      ]}
    >
      {!!recovery.message?.attachments.length && (
        <Text className="text-sm text-foreground-muted">
          {recovery.message.attachments.map(({ name }) => name).join(", ")}
        </Text>
      )}
      {recovery.calls.length > 0 && !destinations.length && (
        <Text className="text-sm text-foreground-muted">{gt`Routing was attempted. Check the turn before retrying.`}</Text>
      )}
      {recovery.calls
        .filter((item) => item.outputOmitted)
        .map((call) => (
          <DeferredDestination
            key={call.id}
            target={target}
            call={call}
            requestId={request?.requestId}
            onOpen={openThread}
          />
        ))}
      {recovery.sendAgainId && canResend && <SendAgainNote />}
      {feedback && (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {feedback}
        </Text>
      )}
    </DispatcherRequestNotice>
  );
}
