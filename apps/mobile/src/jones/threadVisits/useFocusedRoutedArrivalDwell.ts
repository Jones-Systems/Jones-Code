import { useAtomValue } from "@effect/atom-react";
import { createRoutedArrivalDwell } from "@t3tools/client-runtime/jones/routed-arrival-dwell";
import { getPersonalThreadRoutedUnseen } from "@t3tools/client-runtime/jones/workstreams/personal";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { useLayoutEffect, useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { usePersonalMobileBinding } from "../../features/workstreams/usePersonalMobileBinding";
import { isAppActive, subscribeAppState } from "../../lib/appState";
import { useEnvironments } from "../../state/environments";

const noSessionGeneration = Atom.make(0);

export function useFocusedRoutedArrivalDwell(ref: ScopedThreadRef | null, focused: boolean) {
  const { environments } = useEnvironments();
  const { binding, state } = usePersonalMobileBinding(
    environments.map(({ environmentId }) => environmentId),
  );
  const [dwell] = useState(createRoutedArrivalDwell);
  const environmentId = ref?.environmentId;
  const arrival = ref
    ? getPersonalThreadRoutedUnseen(state, { environmentId: ref.environmentId, id: ref.threadId })
    : null;
  const sessionGeneration = useAtomValue(
    environmentId ? environmentCatalog.sessionGenerationAtom(environmentId) : noSessionGeneration,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Dispose the dwell timer when its thread view unmounts.
  useLayoutEffect(() => () => dwell.dispose(), [dwell]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the timer on native visibility loss even before React renders again.
  useLayoutEffect(
    () => subscribeAppState(() => dwell.setVisible(focused && isAppActive())),
    [dwell, focused],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the dwell timer in step with the focused view, arrival revision and connection.
  useLayoutEffect(() => {
    if (!environmentId || !binding) {
      dwell.update(null);
      return;
    }
    dwell.update({
      arrivalKey: arrival
        ? JSON.stringify([environmentId, arrival.threadId, arrival.workstreamId, arrival.revision])
        : null,
      visible: focused && isAppActive(),
      sessionGeneration,
      onAcknowledge: () =>
        arrival && isAppActive()
          ? binding.controller.acknowledgeRouted([{ environmentId, ...arrival }])
          : Promise.resolve({ accepted: false }),
    });
  }, [arrival, binding, dwell, environmentId, focused, sessionGeneration]);
}
