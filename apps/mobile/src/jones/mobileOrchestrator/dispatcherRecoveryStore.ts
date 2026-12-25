import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DispatcherSlotState } from "@t3tools/contracts/jones/dispatcher";
import { useEffect } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { saveMobilePreferences } from "../../state/preferences";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import {
  acceptedDispatcherRequest,
  dispatcherRecoveryKey,
  followRecoveredRequests,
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

/** Keeps this phone's failed requests pointed at the Dispatcher that finally received them. */
export function useFollowRecoveredRequests(
  records: readonly DispatcherRecovery[] | undefined,
  hosts: readonly {
    readonly environmentId: EnvironmentId;
    readonly slot?: DispatcherSlotState | undefined;
  }[],
) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves durable phone records after the server reports a delivery
  useEffect(() => {
    if (!records?.length) return;
    const follow = (current: readonly DispatcherRecovery[]) =>
      hosts.reduce(
        (next, { environmentId, slot }) =>
          followRecoveredRequests(next, environmentId, slot?.recoveredRequests ?? []),
        current,
      );
    // A failed save is tried again when the slot or the saved requests next change.
    if (follow(records) !== records) void updateDispatcherRecoveries(follow).catch(() => undefined);
  }, [records, hosts]);
}
