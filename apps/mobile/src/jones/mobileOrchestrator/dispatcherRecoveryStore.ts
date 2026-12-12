import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { saveMobilePreferences } from "../../state/preferences";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import {
  acceptedDispatcherRequest,
  dispatcherRecoveryKey,
  type DispatcherRecovery,
} from "./dispatcherFailure";

export async function updateDispatcherRecoveries(
  transform: (records: readonly DispatcherRecovery[]) => readonly DispatcherRecovery[],
) {
  const result = await runAtomCommand(appAtomRegistry, saveMobilePreferences, {
    optimistic: false,
    transform: (preferences) => ({
      mobileDispatcherRecoveries: transform(preferences.mobileDispatcherRecoveries ?? []),
    }),
  });
  if (result._tag !== "Success") throw new Error("Could not save dispatcher recovery.");
}

export async function retainAcceptedDispatcherRequest(message: QueuedThreadMessage) {
  const accepted = acceptedDispatcherRequest(message);
  if (!accepted) return;
  const key = dispatcherRecoveryKey(accepted);
  await updateDispatcherRecoveries((records) =>
    records.some((record) => dispatcherRecoveryKey(record) === key)
      ? records
      : [...records, accepted],
  );
}
