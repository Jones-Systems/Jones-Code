import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react";
import { use, useState } from "react";

import { TimelineRowActivityCtx } from "../../components/chat/timelineRowContext";
import { Button } from "../../components/ui/button";
import { toastManager } from "../../components/ui/toast";
import { requestConfirmDialog } from "../../confirmDialog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useServerConfigs } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";

const startWithoutProof = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:restart-hold-start-without-proof",
  tag: "restartHold.startWithoutProof",
});

/**
 * Sends the message a restart hold refused. The server looks for proof that the previous agent
 * stopped first, so the person is only asked when nothing can answer for them.
 */
export function StartAnywayButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
}) {
  const { environmentId, threadId, runId } = props;
  const gt = useGT();
  const m = useMessages();
  const { latestRunId } = use(TimelineRowActivityCtx);
  const start = useAtomCommand(startWithoutProof, { reportFailure: false });
  const permitted = useAtomValue(startWithoutProof.permissionAtom(environmentId));
  const supported =
    useServerConfigs().get(environmentId)?.environment.capabilities.restartHoldRelease !==
    undefined;
  const [busy, setBusy] = useState(false);
  // A later message has its own answer, so an older refusal offers nothing.
  if (!permitted || !supported || latestRunId !== runId) return null;

  const run = async () => {
    // Each answer names the hold it was given for; a different one is asked about again.
    let holdId: string | null = null;
    for (;;) {
      const result = await start({ environmentId, input: { threadId, runId, holdId } });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        toastManager.add({
          type: "error",
          title: gt`Could not start the agent`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
        });
        return;
      }
      if (result.value.status === "started") return;
      const question = `${gt`Start anyway?`}\n${gt`Jones Code can't confirm that the previous agent stopped. If it is still running, two agents could change the same files.`}`;
      const confirmed = await (requestConfirmDialog(question, {
        confirmLabel: gt`Start anyway`,
        cancelLabel: gt`Keep blocked`,
      }) ?? Promise.resolve(false));
      if (!confirmed) return;
      holdId = result.value.holdId;
    }
  };

  return (
    <div className="ms-7.5 pb-1">
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void run().finally(() => setBusy(false));
        }}
      >
        <T>Start anyway</T>
      </Button>
    </div>
  );
}
