import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationReadScope,
  DISPATCHER_SLOT_VERSION,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { environmentShell } from "../../state/shell";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import { environmentThreadShells, threadFamilies } from "../../state/threads";
import { threadOutboxShellStatusesAtom } from "../../state/use-thread-outbox";
import { workspaceConnections } from "../../state/workspace";
import { dispatcherWaitReason } from "./dispatcherAvailability";
import { dispatcherHostOrder } from "./dispatcherFailover";
import { observedDispatcherSlotAtom } from "./dispatcherSync";
import { readOrchestratorAnswerReply, readOrchestratorRequest } from "./draft";

export function mayRerouteDispatcherRequest(message: QueuedThreadMessage): boolean {
  return (
    message.fromOrchestrator === true &&
    message.dispatcherSlotRequest === true &&
    message.issuance?.state === "unissued" &&
    message.reroutedFrom === undefined &&
    message.attachments.length === 0 &&
    message.creation === undefined &&
    message.context === undefined &&
    message.compactBeforeSend !== true &&
    message.freshContext !== true &&
    readOrchestratorRequest(message.text)?.id === message.commandId &&
    readOrchestratorAnswerReply(message.text) === undefined
  );
}

export const dispatcherOutboxFallbacksAtom = Atom.make((get) => {
  const saved = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(saved)) return null;
  const preferences = saved.value;
  const environments = get(workspaceConnections.environmentsAtom);
  const configs = get(environmentServerConfigsAtom);
  const shellStatuses = get(threadOutboxShellStatusesAtom);
  const threads = get(environmentThreadShells.threadShellsAtom);
  const readyHosts = new Map<EnvironmentId, EnvironmentThreadShell>();
  for (const { environmentId, isEnabled, connectionState } of environments) {
    const config = configs.get(environmentId);
    if (
      !isEnabled ||
      connectionState !== "connected" ||
      config?.environment.capabilities.dispatcherSlotVersion !== DISPATCHER_SLOT_VERSION ||
      shellStatuses.get(environmentId) !== "live" ||
      !sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationReadScope,
      )
    )
      continue;
    const slot = get(observedDispatcherSlotAtom(environmentId));
    if (!slot?.binding || (slot.status !== "ready" && slot.status !== "routing")) continue;
    const { threadId } = slot.binding;
    let thread = threads.find(
      (candidate) => candidate.environmentId === environmentId && candidate.id === threadId,
    );
    if (!thread && config.shellThreadFamilies) {
      const family = selectEnvironmentQueryData(
        get(threadFamilies.familyAtom(environmentId, threadId)),
      );
      const shell = AsyncResult.getOrElse(
        get(environmentShell.stateAtom(environmentId)),
        () => null,
      );
      const raw = family?.threads.find((candidate) => candidate.id === threadId);
      if (
        raw &&
        family &&
        shell &&
        family.snapshotSequence >= (shell.removedAt.get(threadId) ?? 0)
      ) {
        thread = presentThreadShell(environmentId, raw);
      }
    }
    if (
      thread &&
      dispatcherWaitReason({
        connected: true,
        permitted: true,
        config,
        thread,
        selection: thread.modelSelection,
      }) === null
    )
      readyHosts.set(environmentId, thread);
  }
  return {
    readyHosts,
    order: dispatcherHostOrder(
      preferences?.dispatcherFailoverOrder?.environmentIds,
      preferences?.mobileOrchestratorTarget?.environmentId,
      environments.map(({ environmentId }) => environmentId),
    ),
  };
});

export function retargetDispatcherRequest(
  message: QueuedThreadMessage,
  fallback: EnvironmentThreadShell,
  at: string,
): QueuedThreadMessage {
  // Selection and runtime overrides belong to the original Dispatcher host.
  const {
    modelSelection: _model,
    modelSelectionExplicit: _explicit,
    runtimeMode: _runtime,
    interactionMode: _interaction,
    accountRouting: _account,
    ...portable
  } = message;
  return {
    ...portable,
    environmentId: fallback.environmentId,
    threadId: fallback.id,
    reroutedFrom: { environmentId: message.environmentId, threadId: message.threadId, at },
  };
}
