import {
  dispatcherResendId,
  dispatcherRetryInput,
  type DispatcherFailureRecovery,
} from "@t3tools/client-runtime/jones/dispatcher";
import {
  readPreparedThreadTurnDeliveryEvidence,
  threadTurnDeliveryStatus,
} from "@t3tools/client-runtime/jones/deliveryEvidence";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import * as Option from "effect/Option";
import { useRef } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { useThreadShell } from "../../state/entities";
import { readEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useComposerDraftSettings } from "../../state/use-composer-drafts";
import { deriveMobileDispatcherFailure, type DispatcherRecoveryTarget } from "./dispatcherFailure";
import { readObservedDispatcherSlot } from "./dispatcherSync";
import { orchestratorOptionsKey } from "./draft";

function currentResendId(target: DispatcherRecoveryTarget) {
  const slot = target.slot && readObservedDispatcherSlot(target.environmentId);
  if (
    target.slot &&
    (slot?.binding?.threadId !== target.threadId || slot.revision !== target.slot.revision)
  ) {
    return null;
  }
  const current = appAtomRegistry.get(environmentThreadDetails.stateAtom(target));
  return dispatcherResendId(
    deriveMobileDispatcherFailure(
      target,
      Option.getOrUndefined(current.data),
      current.status === "live",
    ),
  );
}

/**
 * Sends a failed run's prompt back to the same Dispatcher under that run's fixed identity, so
 * another tap, card or device cannot start a second copy.
 */
export function useDispatcherResend(
  target: DispatcherRecoveryTarget,
  recovery: DispatcherFailureRecovery | null,
) {
  const shell = useThreadShell(target);
  const options = useComposerDraftSettings(orchestratorOptionsKey(target));
  const prepare = useAtomCommand(threadEnvironment.prepareTurn, { reportFailure: false });
  const dispatch = useAtomCommand(threadEnvironment.dispatchPreparedTurn, { reportFailure: false });
  const started = useRef(false);
  const resendId = dispatcherResendId(recovery);
  const canResend = resendId !== null && !!shell && target.canOperate;
  const stillSafe = () =>
    currentResendId(target) === resendId &&
    readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);

  /** `claim` records the attempt once it is prepared. Returning false abandons it unsent. */
  async function resend(claim?: () => Promise<boolean>) {
    if (!shell || !recovery || !canResend || started.current || !stillSafe()) return null;
    const input = dispatcherRetryInput(target, recovery, {
      modelSelection: options.modelSelection ?? shell.modelSelection,
      modelSelectionExplicit: options.modelSelection !== undefined,
      runtimeMode: options.runtimeMode ?? shell.runtimeMode,
      interactionMode: shell.interactionMode,
    });
    if (!input) return null;
    started.current = true;
    const { environmentId } = target;
    let issued = false;
    try {
      const prepared = await prepare({ environmentId, input });
      if (prepared._tag !== "Success" || !stillSafe() || (claim && !(await claim()))) {
        started.current = false;
        return "unprepared" as const;
      }
      if (!stillSafe()) {
        started.current = false;
        return "rejected" as const;
      }
      issued = true;
      const result = await dispatch({ environmentId, input: prepared.value });
      if (result._tag === "Success") return "accepted" as const;
      const status = threadTurnDeliveryStatus(
        readPreparedThreadTurnDeliveryEvidence(squashAtomCommandFailure(result), prepared.value),
      );
      if (status === "rejected") started.current = false;
      return status;
    } catch {
      if (!issued) started.current = false;
      return issued ? ("unknown" as const) : ("unprepared" as const);
    }
  }

  return { canResend, resend };
}
