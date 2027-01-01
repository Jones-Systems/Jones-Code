import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  latestLiveSubscriptionValue,
  type LiveSubscriptionState,
} from "@t3tools/client-runtime/jones/live-subscription";
import {
  createThreadChecklistAtoms,
  supportsEnhancedThreadChecklists,
  supportsThreadChecklistSubtasks,
  supportsMultipleThreadChecklists,
  supportsThreadChecklists,
} from "@t3tools/client-runtime/jones/thread-checklist";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  summarizeThreadChecklists,
  type ThreadChecklist,
  type ThreadChecklistSummary,
} from "@t3tools/contracts/jones/threadChecklist";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

const threadChecklistAtoms = createThreadChecklistAtoms(connectionAtomRuntime);

const INACTIVE_SUBSCRIPTION_ATOM = Atom.make<LiveSubscriptionState<
  ReadonlyArray<ThreadChecklist>,
  unknown
> | null>(null);

const NO_CHECKLISTS: ReadonlyArray<ThreadChecklist> = [];

export interface ThreadChecklistViewState {
  readonly capabilityKnown: boolean;
  readonly supported: boolean;
  /** The server keeps several named checklists per thread and accepts `checklistId`. */
  readonly multipleSupported: boolean;
  readonly enhancedSupported: boolean;
  readonly subtasksSupported: boolean;
  readonly hasLiveSnapshot: boolean;
  readonly loading: boolean;
  readonly failed: boolean;
  readonly reconnecting: boolean;
  readonly noAccess: boolean;
  readonly canEdit: boolean;
  /** Every checklist on the thread, primary first. */
  readonly checklists: ReadonlyArray<ThreadChecklist>;
  /** Combined progress over every checklist. */
  readonly summary: ThreadChecklistSummary;
  readonly onRetry?: () => void;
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
  const multipleSupported = supportsMultipleThreadChecklists(serverConfig?.environment);
  const enhancedSupported = supportsEnhancedThreadChecklists(serverConfig?.environment);
  const phase = environment?.connection.phase;
  const connected = phase === "connected";
  const disconnected = !connected && phase !== undefined;

  // Keep the live subscription mounted across transient disconnects so the last known
  // checklist remains visible instead of flashing a false empty state.
  const subscribed = enabled && threadRef !== null && canRead && supported;
  const subscriptionAtom = subscribed
    ? threadChecklistAtoms.subscription({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          ...(enhancedSupported ? { acceptsEnhancedChecklist: true } : {}),
        },
      })
    : INACTIVE_SUBSCRIPTION_ATOM;

  const state = useAtomValue(subscriptionAtom);
  const refreshSubscription = useAtomRefresh(subscriptionAtom);

  const checklists =
    state === null
      ? NO_CHECKLISTS
      : Option.getOrElse(latestLiveSubscriptionValue(state), () => NO_CHECKLISTS);
  const reconnecting =
    enabled && threadRef !== null && disconnected && (!capabilityKnown || (supported && canRead));
  const noAccess =
    enabled && threadRef !== null && capabilityKnown && supported && connected && !canRead;
  const loading = subscribed && connected && (state === null || state.status === "connecting");
  const failed = subscribed && connected && state !== null && state.status === "failed";

  return {
    capabilityKnown,
    supported,
    multipleSupported,
    enhancedSupported,
    subtasksSupported: supportsThreadChecklistSubtasks(serverConfig?.environment),
    hasLiveSnapshot: subscribed && connected && state?.status === "live",
    loading,
    failed,
    reconnecting,
    noAccess,
    canEdit: subscribed && connected && canOperate,
    checklists,
    summary: summarizeThreadChecklists(checklists),
    ...(subscribed ? { onRetry: refreshSubscription } : {}),
  };
}

export function useThreadChecklistActions() {
  const addItem = useAtomCommand(threadChecklistAtoms.addItem, { reportFailure: false });
  const updateItem = useAtomCommand(threadChecklistAtoms.updateItem, { reportFailure: false });
  const removeItem = useAtomCommand(threadChecklistAtoms.removeItem, { reportFailure: false });
  const reorderItems = useAtomCommand(threadChecklistAtoms.reorderItems, { reportFailure: false });
  const setTitle = useAtomCommand(threadChecklistAtoms.setTitle, { reportFailure: false });
  const clear = useAtomCommand(threadChecklistAtoms.clear, { reportFailure: false });
  const create = useAtomCommand(threadChecklistAtoms.create, { reportFailure: false });
  return { addItem, updateItem, removeItem, reorderItems, setTitle, clear, create };
}
