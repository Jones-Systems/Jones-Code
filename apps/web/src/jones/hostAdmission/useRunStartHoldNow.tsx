import { useAtomValue } from "@effect/atom-react";
import { presentRunStartHold, startHoldRunId } from "@t3tools/client-runtime/jones/run-start-hold";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostStartAdmissionSnapshot } from "@t3tools/contracts/jones/hostStartAdmission";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react";
import { HourglassIcon } from "lucide-react";

import type { ThreadNowItem } from "../../components/chat/ThreadNow";
import { serverEnvironment } from "../../state/server";

const NOTHING_TO_ASK = Atom.make(
  AsyncResult.initial<HostStartAdmissionSnapshot | null, never>(),
).pipe(Atom.withLabel("web-run-start-hold:empty"));

/** Why the thread's run has not started, while its host holds that run back. */
export function useRunStartHoldNow(input: {
  readonly environmentId: EnvironmentId;
  readonly run: Parameters<typeof startHoldRunId>[0];
  readonly capabilities: Parameters<typeof startHoldRunId>[1];
}): ThreadNowItem | null {
  const messages = useMessages();
  const runId = startHoldRunId(input.run, input.capabilities);
  const title = presentRunStartHold(
    useAtomValue(
      runId === null
        ? NOTHING_TO_ASK
        : serverEnvironment.hostStartAdmission({
            environmentId: input.environmentId,
            input: { runId },
          }),
    ),
    messages,
  );
  return title === null ? null : { id: `run-start-hold:${runId}`, icon: <HourglassIcon />, title };
}
