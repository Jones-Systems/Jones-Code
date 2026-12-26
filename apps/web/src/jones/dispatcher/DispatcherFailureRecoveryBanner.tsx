import {
  deriveDispatcherFailureRecovery,
  dispatcherResendId,
  dispatcherRetryInput,
  dispatcherRoutingDestinations,
  dispatcherSlotFailure,
  type DispatcherFailureRecovery,
} from "@t3tools/client-runtime/jones/dispatcher";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  DispatcherHeldRequest,
  DispatcherSlotState,
} from "@t3tools/contracts/jones/dispatcher";
import { useNavigate } from "@tanstack/react-router";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import * as Option from "effect/Option";
import { useGT, useMessages } from "gt-react";
import { RotateCwIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { MarkdownThreadLink } from "../../components/chat/MarkdownThreadLink";
import { Button } from "../../components/ui/button";
import { useComposerHandleContext } from "../../composerHandleContext";
import { useComposerDraftModelState } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useThreadShell } from "../../state/entities";
import { useTurnItemDetail } from "../../state/queries";
import { environmentThreadDetails, useEnvironmentThread } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { usePendingTurn } from "../pendingSends/usePendingTurn";
import { type DispatcherHost, heldRequestReason } from "./model";
import { readObservedDispatcherSlot, useDispatcherHosts } from "./useDispatcherHosts";
import { useDispatcherRotation } from "./useDispatcherRotation";

function Destination({
  threadRef,
  target,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly target: ScopedThreadRef;
}) {
  const gt = useGT();
  return (
    <MarkdownThreadLink
      environmentId={threadRef.environmentId}
      threadRef={threadRef}
      link={target}
      label={gt`Open routed thread ${{ thread: target.threadId }}`}
    />
  );
}

function DeferredDestination({
  threadRef,
  call,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly call: DispatcherFailureRecovery["calls"][number];
}) {
  const detail = useTurnItemDetail({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    itemId: call.id,
    revision: turnItemDetailRevision(call),
  });
  const item = detail.data?.item;
  return item?.type === "dynamic_tool" && item.id === call.id && item.runId === call.runId
    ? dispatcherRoutingDestinations(threadRef, [item]).map((target) => (
        <Destination key={JSON.stringify(target)} threadRef={threadRef} target={target} />
      ))
    : null;
}

export function DispatcherFailureRecoveryBanner({
  threadRef,
}: {
  readonly threadRef: ScopedThreadRef;
}) {
  const host = useDispatcherHosts(threadRef.environmentId).hosts[0];
  if (!host?.slot || !host.available) return null;
  const { binding, heldRequests = [] } = host.slot;
  const key = JSON.stringify(threadRef);
  if (binding?.threadId === threadRef.threadId)
    return (
      <>
        <BoundDispatcherRecovery key={key} threadRef={threadRef} host={host} slot={host.slot} />
        {heldRequests.length > 0 && (
          <HeldRequestsNotice threadRef={threadRef} requests={heldRequests} />
        )}
      </>
    );
  // The failed request stays with the thread it ran on after the slot moves to a new one.
  const held = heldRequests.find(({ threadId }) => threadId === threadRef.threadId);
  return held ? <HeldRequestBanner key={key} threadRef={threadRef} request={held} /> : null;
}

/** Points from the current Dispatcher to requests that an earlier one could not finish. */
function HeldRequestsNotice({
  threadRef,
  requests,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly requests: readonly DispatcherHeldRequest[];
}) {
  const gt = useGT();
  const m = useMessages();
  const title = gt`Requests not sent again`;
  return (
    <section
      aria-label={title}
      className="pointer-events-auto mx-3 mt-2 max-h-[30vh] overflow-auto rounded-lg border bg-card p-3 text-sm shadow-sm"
    >
      <h2 className="font-semibold">{title}</h2>
      <ul className="mt-1 flex flex-col gap-1 text-xs text-muted-foreground">
        {requests.map((request) => (
          <li key={request.runId} className="flex flex-wrap gap-x-2">
            <MarkdownThreadLink
              environmentId={threadRef.environmentId}
              threadRef={threadRef}
              link={{ environmentId: threadRef.environmentId, threadId: request.threadId }}
              label={gt`Open the failed request`}
            />
            <span>{m(heldRequestReason(request))}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function HeldRequestBanner({
  threadRef,
  request,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly request: DispatcherHeldRequest;
}) {
  const gt = useGT();
  const m = useMessages();
  const shell = useThreadShell(threadRef);
  const state = useEnvironmentThread(threadRef.environmentId, threadRef.threadId);
  const recovery = deriveDispatcherFailureRecovery({
    ref: threadRef,
    projection: Option.getOrUndefined(state.data),
    slotFailure: null,
    threadError: shell?.runtime,
    live: false,
  });
  const title = gt`This request was not sent to the new Dispatcher`;
  return (
    <RecoverySection title={title}>
      {recovery && <RecoveryRequest threadRef={threadRef} recovery={recovery} />}
      <p className="mt-1 text-xs">{m(heldRequestReason(request))}</p>
    </RecoverySection>
  );
}

function RecoverySection({
  title,
  source,
  children,
}: {
  readonly title: string;
  readonly source?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="pointer-events-auto mx-3 mt-2 max-h-[40vh] overflow-auto rounded-lg border border-destructive/25 bg-card p-3 text-sm shadow-sm"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h2 className="font-semibold text-destructive">{title}</h2>
        {source && (
          <span className="rounded bg-muted px-1.5 text-xs text-muted-foreground">{source}</span>
        )}
      </div>
      {children}
    </section>
  );
}

/** The failed request itself: its words, why it failed, and where it had been routed. */
function RecoveryRequest({
  threadRef,
  recovery,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly recovery: DispatcherFailureRecovery;
}) {
  const gt = useGT();
  return (
    <>
      {recovery.preview && (
        <p className="mt-1 line-clamp-2 whitespace-pre-wrap break-words">{recovery.preview}</p>
      )}
      <p className="mt-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">
        {recovery.reason ??
          (recovery.kind === "needs_checkout"
            ? gt`The workspace or worktree is unavailable.`
            : recovery.kind === "needs_reset"
              ? gt`The backing thread is unavailable.`
              : gt`Failure details unavailable.`)}
      </p>
      {!!recovery.message?.attachments.length && (
        <p className="mt-1 break-words text-xs text-muted-foreground">
          {recovery.message.attachments.map(({ name }) => name).join(", ")}
        </p>
      )}
      <div className="mt-1 flex flex-wrap gap-x-3 text-xs">
        {recovery.destinations.map((target) => (
          <Destination key={JSON.stringify(target)} threadRef={threadRef} target={target} />
        ))}
        {recovery.calls
          .filter((item) => item.outputOmitted)
          .map((call) => (
            <DeferredDestination key={call.id} threadRef={threadRef} call={call} />
          ))}
        {recovery.calls.length > 0 && !recovery.destinations.length && (
          <span>{gt`Routing was attempted. Check the turn before retrying.`}</span>
        )}
      </div>
    </>
  );
}

function BoundDispatcherRecovery({
  threadRef,
  host,
  slot,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly host: DispatcherHost;
  readonly slot: DispatcherSlotState;
}) {
  const shell = useThreadShell(threadRef);
  const kind = dispatcherSlotFailure(slot);
  const observe =
    kind === "run_failed" || kind === "needs_checkout" || shell?.latestRun?.status === "failed";
  const state = useEnvironmentThread(
    observe ? threadRef.environmentId : null,
    observe ? threadRef.threadId : null,
  );
  const recovery = deriveDispatcherFailureRecovery({
    ref: threadRef,
    projection: Option.getOrUndefined(state.data),
    slotFailure: kind,
    threadError: shell?.runtime,
    live: state.status === "live",
  });
  return recovery ? (
    <DispatcherRecoveryContent
      key={recovery.runId ?? recovery.kind}
      {...{ threadRef, recovery, host, slot }}
      shell={shell}
    />
  ) : null;
}

function DispatcherRecoveryContent({
  threadRef,
  recovery,
  host,
  slot,
  shell,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly recovery: DispatcherFailureRecovery;
  readonly host: DispatcherHost;
  readonly slot: DispatcherSlotState;
  readonly shell: ReturnType<typeof useThreadShell>;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const composer = useComposerHandleContext();
  const draft = useComposerDraftModelState(threadRef);
  const send = usePendingTurn();
  const rotation = useDispatcherRotation((ref) =>
    navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
    }),
  );
  const pendingRotation = rotation.retryFor(host.environmentId);
  const started = useRef(false);
  const [feedback, setFeedback] = useState<
    "sending" | "submitted" | "uncertain" | "changed" | null
  >(null);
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

  const resendId = dispatcherResendId(recovery);
  function currentRetry() {
    const observed = readObservedDispatcherSlot(threadRef.environmentId);
    if (observed?.binding?.threadId !== threadRef.threadId || observed.revision !== slot.revision) {
      return null;
    }
    const current = appAtomRegistry.get(environmentThreadDetails.stateAtom(threadRef));
    return dispatcherResendId(
      deriveDispatcherFailureRecovery({
        ref: threadRef,
        projection: Option.getOrUndefined(current.data),
        slotFailure: dispatcherSlotFailure(observed),
        live: current.status === "live",
      }),
    );
  }

  async function retryPrompt() {
    if (!shell || !host.canRotate || !resendId || started.current) return;
    if (currentRetry() !== resendId) {
      setFeedback("changed");
      return;
    }
    const modelPick = draft.activeProvider
      ? draft.modelSelectionByProvider[draft.activeProvider]
      : undefined;
    const input = dispatcherRetryInput(threadRef, recovery, {
      modelSelection: modelPick ?? shell.modelSelection,
      modelSelectionExplicit: draft.modelSelectionExplicit,
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
    });
    if (!input) return;
    started.current = true;
    setFeedback("sending");
    let stale = false;
    try {
      const result = await send({
        environmentId: threadRef.environmentId,
        input,
        beforeDispatch: async () => {
          stale = currentRetry() !== resendId;
          if (stale) throw new Error("Dispatcher recovery changed.");
        },
      });
      setFeedback(result._tag === "Success" ? "submitted" : stale ? "changed" : "uncertain");
    } catch {
      setFeedback("uncertain");
    }
  }

  return (
    <RecoverySection title={title} source={recovery.source && source}>
      <RecoveryRequest threadRef={threadRef} recovery={recovery} />
      {recovery.sendAgainId && (
        <p className="mt-1 break-words text-xs">
          {gt`The first attempt reached the agent, then failed before it routed anything or replied. Sending again starts a second attempt.`}
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-1">
        {resendId && shell && host.canRotate && (
          <Button
            size="compact"
            onClick={() => void retryPrompt()}
            disabled={feedback !== null || rotation.busy || !!pendingRotation}
          >
            {recovery.sendAgainId ? gt`Send again` : gt`Retry prompt`}
          </Button>
        )}
        {shell && composer && host.canRotate && (
          <Button
            size="compact"
            variant="outline"
            onClick={() => composer.current?.openModelPicker()}
          >
            {gt`Switch model / provider`}
          </Button>
        )}
        {host.canRotate && (
          <Button
            size="compact"
            variant="outline"
            disabled={rotation.busy || feedback === "sending"}
            onClick={
              pendingRotation
                ? () => rotation.retryRequest(host.environmentId)
                : () => rotation.start(host, slot)
            }
          >
            <RotateCwIcon aria-hidden="true" />
            {pendingRotation ? gt`Retry rotation` : gt`Rotate Dispatcher`}
          </Button>
        )}
      </div>
      {(feedback || rotation.error || pendingRotation) && (
        <p className="mt-1 text-xs text-muted-foreground" role="status">
          {rotation.error ??
            (pendingRotation && rotation.unconfirmedMessage(pendingRotation)) ??
            (feedback === "sending"
              ? recovery.sendAgainId
                ? gt`Sending again…`
                : gt`Submitting retry…`
              : feedback === "submitted"
                ? recovery.sendAgainId
                  ? gt`Sent again. The failed turn stays in this thread.`
                  : gt`Retry submitted.`
                : feedback === "changed"
                  ? gt`The Dispatcher turn changed. Check its latest state.`
                  : gt`Retry delivery is unconfirmed. Check the Dispatcher before sending again.`)}
        </p>
      )}
    </RecoverySection>
  );
}
