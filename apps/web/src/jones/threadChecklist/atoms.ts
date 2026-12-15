import { useAtomValue } from "@effect/atom-react";
import {
  latestLiveSubscriptionValue,
  type LiveSubscriptionState,
} from "@t3tools/client-runtime/jones/live-subscription";
import {
  createThreadChecklistAtoms,
  supportsThreadChecklists,
} from "@t3tools/client-runtime/jones/thread-checklist";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  summarizeThreadChecklist,
  type ScopedThreadRef,
  type ThreadChecklist,
  type ThreadChecklistSummary,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

const threadChecklistAtoms = createThreadChecklistAtoms(connectionAtomRuntime);

const INACTIVE_SUBSCRIPTION_ATOM = Atom.make<LiveSubscriptionState<
  ThreadChecklist | null,
  unknown
> | null>(null);

export interface ThreadChecklistViewState {
  readonly capabilityKnown: boolean;
  readonly supported: boolean;
  readonly loading: boolean;
  readonly failed: boolean;
  readonly canEdit: boolean;
  readonly checklist: ThreadChecklist | null;
  readonly summary: ThreadChecklistSummary;
}

export function useThreadChecklist(
  threadRef: ScopedThreadRef | null,
  enabled = true,
): ThreadChecklistViewState {
  const environment = useEnvironment(threadRef?.environmentId ?? null);
  const canRead = useEnvironmentScope(threadRef?.environmentId ?? null, AuthOrchestrationReadScope);
  const canOperate = useEnvironmentScope(
    threadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const serverConfig = environment?.serverConfig;
  const capabilityKnown = serverConfig !== undefined && serverConfig !== null;
  const supported = supportsThreadChecklists(serverConfig?.environment);
  const active =
    enabled &&
    threadRef !== null &&
    environment?.connection.phase === "connected" &&
    canRead &&
    supported;

  const state = useAtomValue(
    active
      ? threadChecklistAtoms.subscription({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : INACTIVE_SUBSCRIPTION_ATOM,
  );

  const checklist =
    state === null ? null : Option.getOrElse(latestLiveSubscriptionValue(state), () => null);
  const loading = active && (state === null || state.status === "connecting");
  const failed = active && state !== null && state.status === "failed";

  return {
    capabilityKnown,
    supported,
    loading,
    failed,
    canEdit: active && canOperate,
    checklist,
    summary: summarizeThreadChecklist(checklist),
  };
}

export function useThreadChecklistActions() {
  const addItem = useAtomCommand(threadChecklistAtoms.addItem, { reportFailure: false });
  const updateItem = useAtomCommand(threadChecklistAtoms.updateItem, { reportFailure: false });
  const removeItem = useAtomCommand(threadChecklistAtoms.removeItem, { reportFailure: false });
  const reorderItems = useAtomCommand(threadChecklistAtoms.reorderItems, { reportFailure: false });
  const setTitle = useAtomCommand(threadChecklistAtoms.setTitle, { reportFailure: false });
  const clear = useAtomCommand(threadChecklistAtoms.clear, { reportFailure: false });
  return { addItem, updateItem, removeItem, reorderItems, setTitle, clear };
}
