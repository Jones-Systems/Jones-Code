import type { PreparedThreadTurn, StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { flushComposerDraftStorage } from "../../composerDraftStore";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { saveSend } from "./savedSends";
import { sendPendingTurn } from "./send";

export function usePendingTurn() {
  const prepare = useOrchestrationCommand(threadEnvironment.prepareTurn, { reportFailure: false });
  const dispatch = useOrchestrationCommand(threadEnvironment.dispatchPreparedTurn, {
    reportFailure: false,
  });
  return ({
    environmentId,
    input: { onSent, ...input },
    beforeDispatch,
    savedByCaller = false,
  }: {
    environmentId: EnvironmentId;
    input: StartThreadTurnInput;
    /** Runs once the message is saved and before anything is issued. */
    beforeDispatch?: (prepared: PreparedThreadTurn) => Promise<void>;
    /** `beforeDispatch` keeps its own copy for a reload, as an Auto launch does. */
    savedByCaller?: boolean;
  }) =>
    sendPendingTurn({
      environmentId,
      input,
      ...(beforeDispatch ? { beforeDispatch } : {}),
      ...(savedByCaller
        ? {}
        : {
            save: (prepared: PreparedThreadTurn, createdAt: string) =>
              saveSend(environmentId, createdAt, prepared),
          }),
      onSaved: async () => {
        if (!onSent) return;
        onSent();
        // The draft lets go of the message in the same turn of the event loop. Writing that now
        // keeps a reload from showing the message as unsent text and sending it as well.
        await Promise.resolve();
        flushComposerDraftStorage();
      },
      prepare: () => prepare({ environmentId, input }),
      dispatch: (prepared, onIssuing) =>
        dispatch({ environmentId, input: onIssuing ? { ...prepared, onIssuing } : prepared }),
    });
}
