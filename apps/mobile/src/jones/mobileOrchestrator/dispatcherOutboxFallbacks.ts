import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DISPATCHER_SLOT_VERSION } from "@t3tools/contracts/jones/dispatcher";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells, threadFamilies } from "../../state/threads";
import { threadOutboxShellStatusesAtom } from "../../state/use-thread-outbox";
import { workspaceConnections } from "../../state/workspace";
import { dispatcherWaitReason } from "./dispatcherAvailability";
import { dispatcherHostOrder } from "./dispatcherFailover";
import { observedDispatcherSlotAtom } from "./dispatcherSync";
import type { DispatcherOutboxFallbacks } from "./dispatcherOutboxFailover";

export const dispatcherOutboxFallbacksAtom = Atom.make((get): DispatcherOutboxFallbacks | null => {
  const saved = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(saved) || saved.value.manualThreadOverride) return null;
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
      shellStatuses.get(environmentId) !== "live"
    )
      continue;
    // A fallback must accept the rerouted send, so reading the slot is not enough.
    const session = get(environmentSession.sessionStateAtom(environmentId));
    if (
      !sessionHasScope(session, AuthOrchestrationReadScope) ||
      !sessionHasScope(session, AuthOrchestrationOperateScope)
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
