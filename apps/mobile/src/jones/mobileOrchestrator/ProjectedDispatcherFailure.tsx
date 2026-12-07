import {
  dispatcherRetryInput,
  dispatcherRoutingDestinations,
  dispatcherSlotFailure,
  type DispatcherFailureRecovery,
} from "@t3tools/client-runtime/jones/dispatcher";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useOpenThreadLink } from "../../features/threads/useOpenThreadLink";
import { appAtomRegistry } from "../../state/atom-registry";
import { useThreadShell } from "../../state/entities";
import { useTurnItemDetail } from "../../state/queries";
import { readEnvironmentScope } from "../../state/session";
import {
  environmentThreadDetails,
  threadEnvironment,
  useEnvironmentThread,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useComposerDraftSettings } from "../../state/use-composer-drafts";
import {
  deriveMobileDispatcherFailure,
  type DispatcherRecovery,
  type DispatcherRecoveryTarget,
} from "./dispatcherFailure";
import { readObservedDispatcherSlot } from "./dispatcherSync";
import { orchestratorOptionsKey } from "./draft";
import { OrchestratorRecoveryNotice } from "./OrchestratorRecoveryNotice";

interface Actions {
  readonly target: DispatcherRecoveryTarget;
  readonly onChangeModel: (ref: ScopedThreadRef) => void;
  readonly onOpenDispatcher: (ref: ScopedThreadRef) => void;
  readonly onRotateDispatcher: ((target: DispatcherRecoveryTarget) => void) | undefined;
  readonly rotationPending: boolean | undefined;
  readonly rotationBusy: boolean | undefined;
  readonly onRetryRotation: (() => void) | undefined;
}

export function ProjectedDispatcherFailure({
  localRecords,
  ...actions
}: Actions & {
  readonly localRecords: readonly DispatcherRecovery[];
}) {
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
  if (!recovery) return null;
  // The original outbox card already owns this request's retry and dismissal.
  if (
    recovery.kind === "run_failed" &&
    localRecords.some(
      (record) =>
        record.environmentId === target.environmentId &&
        record.threadId === target.threadId &&
        record.messageId === recovery.message?.id,
    )
  )
    return null;
  return (
    <ProjectedRecoveryCard
      key={recovery.runId ?? recovery.kind}
      {...actions}
      recovery={recovery}
      shell={shell}
    />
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
    <Button
      label={gt`Open routed thread ${{ thread: target.threadId }}`}
      tone="text"
      size="compact"
      onPress={() => onOpen(target)}
    />
  );
}

function DeferredDestination({
  target,
  call,
  onOpen,
}: {
  readonly target: DispatcherRecoveryTarget;
  readonly call: DispatcherFailureRecovery["calls"][number];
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
  return item?.type === "dynamic_tool" && item.id === call.id && item.runId === call.runId
    ? dispatcherRoutingDestinations(target, [item]).map((destination) => (
        <RecoveryDestination
          key={JSON.stringify(destination)}
          target={destination}
          onOpen={onOpen}
        />
      ))
    : null;
}

function ProjectedRecoveryCard({
  recovery,
  target,
  shell,
  ...actions
}: Actions & {
  readonly recovery: DispatcherFailureRecovery;
  readonly shell: ReturnType<typeof useThreadShell>;
}) {
  const gt = useGT();
  const openThread = useOpenThreadLink(target.environmentId);
  const options = useComposerDraftSettings(orchestratorOptionsKey(target));
  const prepare = useAtomCommand(threadEnvironment.prepareTurn, { reportFailure: false });
  const dispatch = useAtomCommand(threadEnvironment.dispatchPreparedTurn, { reportFailure: false });
  const started = useRef(false);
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

  const canRetry = !!recovery.retryId && !!shell && target.canOperate;
  function currentRetry() {
    const slot = target.slot && readObservedDispatcherSlot(target.environmentId);
    if (
      target.slot &&
      (slot?.binding?.threadId !== target.threadId || slot.revision !== target.slot.revision)
    ) {
      return null;
    }
    const current = appAtomRegistry.get(environmentThreadDetails.stateAtom(target));
    return deriveMobileDispatcherFailure(
      target,
      Option.getOrUndefined(current.data),
      current.status === "live",
    )?.retryId;
  }

  async function retryPrompt() {
    if (
      !shell ||
      !canRetry ||
      started.current ||
      !readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    if (currentRetry() !== recovery.retryId) return;
    const input = dispatcherRetryInput(target, recovery, {
      modelSelection: options.modelSelection ?? shell.modelSelection,
      modelSelectionExplicit: options.modelSelection !== undefined,
      runtimeMode: options.runtimeMode ?? shell.runtimeMode,
      interactionMode: shell.interactionMode,
    });
    if (!input) return;
    started.current = true;
    setRetrySubmitted(true);
    setFeedback(gt`Submitting retry…`);
    const environmentId = target.environmentId;

    function preparedRetryInput(prepared: Awaited<ReturnType<typeof prepare>>) {
      if (
        prepared._tag !== "Success" ||
        currentRetry() !== recovery.retryId ||
        !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
      ) {
        return null;
      }
      return prepared.value;
    }

    try {
      const prepared = preparedRetryInput(await prepare({ environmentId, input }));
      if (prepared === null) {
        started.current = false;
        setRetrySubmitted(false);
        setFeedback(gt`Could not prepare the Dispatcher retry. Check its latest state.`);
        return;
      }
      const result = await dispatch({ environmentId, input: prepared });
      if (result._tag === "Success") {
        setFeedback(gt`Retry submitted.`);
      } else {
        setFeedback(gt`Retry delivery is unconfirmed. Check the Dispatcher before sending again.`);
      }
    } catch {
      setFeedback(gt`Retry delivery is unconfirmed. Check the Dispatcher before sending again.`);
    }
  }

  return (
    <OrchestratorRecoveryNotice
      title={[title, recovery.source ? source : undefined, target.label]
        .filter(Boolean)
        .join(" · ")}
      text={recovery.preview ?? ""}
      detail={
        recovery.reason ??
        (recovery.kind === "needs_checkout"
          ? gt`The workspace or worktree is unavailable.`
          : recovery.kind === "needs_reset"
            ? gt`The backing thread is unavailable.`
            : gt`Failure details unavailable.`)
      }
      danger
      actions={[
        ...(canRetry
          ? [
              {
                label: gt`Retry prompt`,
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
        ...(recovery.kind !== "needs_reset"
          ? [{ label: gt`Open dispatcher`, onPress: () => actions.onOpenDispatcher(target) }]
          : []),
      ]}
    >
      {!!recovery.message?.attachments.length && (
        <Text className="text-sm text-foreground-muted">
          {recovery.message.attachments.map(({ name }) => name).join(", ")}
        </Text>
      )}
      {recovery.calls.length > 0 && !recovery.destinations.length && (
        <Text className="text-sm text-foreground-muted">{gt`Routing was attempted. Check the turn before retrying.`}</Text>
      )}
      {recovery.destinations.map((destination) => (
        <RecoveryDestination
          key={JSON.stringify(destination)}
          target={destination}
          onOpen={openThread}
        />
      ))}
      {recovery.calls
        .filter((item) => item.outputOmitted)
        .map((call) => (
          <DeferredDestination key={call.id} target={target} call={call} onOpen={openThread} />
        ))}
      {feedback && (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {feedback}
        </Text>
      )}
    </OrchestratorRecoveryNotice>
  );
}
