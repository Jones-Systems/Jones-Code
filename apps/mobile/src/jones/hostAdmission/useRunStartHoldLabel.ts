import { useAtomValue } from "@effect/atom-react";
import { presentRunStartHold, startHoldRunId } from "@t3tools/client-runtime/jones/run-start-hold";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostStartAdmissionSnapshot } from "@t3tools/contracts/jones/hostStartAdmission";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react-native";

import { serverEnvironment } from "../../state/server";

const NOTHING_TO_ASK = Atom.make(
  AsyncResult.initial<HostStartAdmissionSnapshot | null, never>(),
).pipe(Atom.withLabel("mobile-run-start-hold:empty"));

/** Why the thread's run has not started, while its host holds that run back. */
export function useRunStartHoldLabel(input: {
  readonly environmentId: EnvironmentId;
  readonly run: Parameters<typeof startHoldRunId>[0];
  readonly capabilities: Parameters<typeof startHoldRunId>[1];
}): string | null {
  const messages = useMessages();
  const runId = startHoldRunId(input.run, input.capabilities);
  return presentRunStartHold(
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
}
