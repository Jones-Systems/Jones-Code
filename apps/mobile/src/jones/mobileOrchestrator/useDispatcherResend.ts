import {
  dispatcherResendId,
  dispatcherRetryInput,
  type DispatcherFailureRecovery,
} from "@t3tools/client-runtime/jones/dispatcher";
import {
  readPreparedThreadTurnDeliveryEvidence,
  threadTurnDeliveryStatus,
} from "@t3tools/client-runtime/jones/deliveryEvidence";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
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

/** The server already sent this request to the Dispatcher that replaced its thread. */
function wasMoved(target: DispatcherRecoveryTarget, recovery: DispatcherFailureRecovery | null) {
  return readObservedDispatcherSlot(target.environmentId)?.recoveredRequests?.some(
    ({ fromThreadId, fromMessageId }) =>
      fromThreadId === target.threadId && fromMessageId === recovery?.message?.id,
  );
}

function currentResendId(target: DispatcherRecoveryTarget) {
  const slot = target.slot && readObservedDispatcherSlot(target.environmentId);
  if (
    target.slot &&
    (slot?.binding?.threadId !== target.threadId || slot.revision !== target.slot.revision)
  ) {
    return null;
  }
  const current = appAtomRegistry.get(environmentThreadDetails.stateAtom(target));
  const recovery = deriveMobileDispatcherFailure(
    target,
    Option.getOrUndefined(current.data),
    current.status === "live",
  );
  return wasMoved(target, recovery) ? null : dispatcherResendId(recovery);
}

type Prepared = Parameters<typeof readPreparedThreadTurnDeliveryEvidence>[1];

/** One attempt. React Compiler cannot lower this try/catch inside the hook. */
async function deliverResend<PrepareError, Accepted, DispatchError>(attempt: {
  readonly stillSafe: () => boolean;
  readonly claim: (() => Promise<boolean>) | undefined;
  readonly prepare: () => Promise<AtomCommandResult<Prepared, PrepareError>>;
  readonly dispatch: (prepared: Prepared) => Promise<AtomCommandResult<Accepted, DispatchError>>;
}) {
  let issued = false;
  try {
    const prepared = await attempt.prepare();
    if (prepared._tag !== "Success" || !attempt.stillSafe()) return "unprepared";
    if (attempt.claim && !(await attempt.claim())) return "unprepared";
    if (!attempt.stillSafe()) return "rejected";
    issued = true;
    const result = await attempt.dispatch(prepared.value);
    return result._tag === "Success"
      ? "accepted"
      : threadTurnDeliveryStatus(
          readPreparedThreadTurnDeliveryEvidence(squashAtomCommandFailure(result), prepared.value),
        );
  } catch {
    return issued ? "unknown" : "unprepared";
  }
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
  const canResend =
    resendId !== null && !!shell && target.canOperate && !wasMoved(target, recovery);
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
    const outcome = await deliverResend({
      stillSafe,
      claim,
      prepare: () => prepare({ environmentId: target.environmentId, input }),
      dispatch: (prepared) => dispatch({ environmentId: target.environmentId, input: prepared }),
    });
    // Nothing reached the server, so another tap may try. An unknown outcome may have.
    if (outcome === "unprepared" || outcome === "rejected") started.current = false;
    return outcome;
  }

  return { canResend, resend };
}
