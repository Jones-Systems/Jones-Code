import { useAtom, useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useEffectEvent, useMemo, useState, useSyncExternalStore } from "react";

import { subscribeAppActive } from "../../lib/appState";
import { useNowAfter, useNowMinuteMs } from "../../lib/clock";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentShell } from "../../state/shell";
import { steadyNavigationThreadShellsAtom, steadyShellsHoldingAtom } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadOutboxMessages } from "../../state/use-thread-outbox";
import { workspaceConnections } from "../../state/workspace";
import {
  addOrchestratorHide,
  orchestratorHideFor,
  partitionOrchestratorQueue,
  removeOrchestratorHides,
  staleOrchestratorHides,
  type DurableOrchestratorHide,
  type SubagentHide,
} from "./hiddenItems";
import { nextFinishedExpiry, orchestratorQueues, type OrchestratorQueue } from "./queues";

export const orchestratorViewAtom = Atom.make<OrchestratorQueue | "compose">("compose").pipe(
  Atom.keepAlive,
);

const sessionHidesAtom = Atom.make<readonly SubagentHide[]>([]).pipe(Atom.keepAlive);
const EMPTY_DURABLE_HIDES: readonly DurableOrchestratorHide[] = [];
const EMPTY_SHELLS: readonly EnvironmentThreadShell[] = [];
const observedThreadsClockAtom = Atom.make((get) => ({
  threads: get(steadyNavigationThreadShellsAtom),
  at: Date.now(),
}));
const observedShellsAtom = Atom.make((get) => {
  if (get(steadyShellsHoldingAtom)) return EMPTY_SHELLS;
  const live = new Set(
    get(workspaceConnections.environmentsAtom)
      .filter(
        ({ isEnabled, connectionState, environmentId }) =>
          isEnabled &&
          connectionState === "connected" &&
          get(environmentShell.stateValueAtom(environmentId)).status === "live",
      )
      .map(({ environmentId }) => environmentId),
  );
  return get(steadyNavigationThreadShellsAtom).filter((thread) => live.has(thread.environmentId));
});

const foregroundClock = (() => {
  let lastForegroundAt = 0;
  return {
    subscribe: (notify: () => void) =>
      subscribeAppActive(() => {
        lastForegroundAt = Date.now();
        notify();
      }),
    getSnapshot: () => lastForegroundAt,
  };
})();

export function useOrchestratorQueues() {
  const { threads, at: threadsObservedAt } = useAtomValue(observedThreadsClockAtom);
  const observedThreads = useAtomValue(observedShellsAtom);
  const storedHides = useAtomValue(mobilePreferencesAtom, (result) =>
    AsyncResult.isSuccess(result)
      ? (result.value.mobileOrchestratorHides ?? EMPTY_DURABLE_HIDES)
      : undefined,
  );
  const hidesLoaded = storedHides !== undefined;
  const durableHides = storedHides ?? EMPTY_DURABLE_HIDES;
  const [sessionHides, setSessionHides] = useAtom(sessionHidesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const outbox = useThreadOutboxMessages();
  const minute = useNowMinuteMs();
  const foregroundAt = useSyncExternalStore(foregroundClock.subscribe, foregroundClock.getSnapshot);
  const [expiredAt, setExpiredAt] = useState(0);
  const observed = Math.max(minute, foregroundAt, threadsObservedAt, expiredAt);
  const nextExpiry = nextFinishedExpiry(threads, observed);
  const afterExpiry = useNowAfter(nextExpiry);
  const now = Math.max(observed, afterExpiry);
  // Only advances once a 3-hour deadline actually passes, so the next within-minute expiry arms.
  if (nextExpiry !== null && afterExpiry >= nextExpiry && expiredAt < afterExpiry) {
    setExpiredAt(afterExpiry);
  }
  const eligible = useMemo(
    () =>
      orchestratorQueues(
        threads,
        now,
        (thread) => (outbox[scopedThreadKey(thread.environmentId, thread.id)]?.length ?? 0) > 0,
      ),
    [now, outbox, threads],
  );
  const queues = useMemo(
    () => ({
      done: partitionOrchestratorQueue("done", eligible.done, durableHides),
      input: partitionOrchestratorQueue("input", eligible.input, [
        ...durableHides,
        ...sessionHides,
      ]),
    }),
    [eligible, durableHides, sessionHides],
  );

  const prune = useEffectEvent(
    (shells: readonly EnvironmentThreadShell[], time: number, loaded: boolean) => {
      const session = staleOrchestratorHides(sessionHides, shells, time);
      if (session.length > 0) {
        setSessionHides((current) => removeOrchestratorHides(current, session));
      }
      if (!loaded) return;
      const durable = staleOrchestratorHides(durableHides, shells, time);
      if (durable.length > 0) {
        void savePreferences({
          transform: (preferences) => {
            const current = preferences.mobileOrchestratorHides ?? EMPTY_DURABLE_HIDES;
            const next = removeOrchestratorHides(current, durable);
            return next === current ? {} : { mobileOrchestratorHides: next };
          },
        });
      }
    },
  );
  // A failed save rolls back the optimistic record change, which must not trigger another save.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Removes stale records from device preferences and the shared session when time or a live shell confirms expiry.
  useEffect(() => prune(observedThreads, now, hidesLoaded), [observedThreads, now, hidesLoaded]);

  const setThreadHidden = (
    queue: OrchestratorQueue,
    thread: EnvironmentThreadShell,
    hidden: boolean,
  ) => {
    const hide = orchestratorHideFor(queue, thread);
    if (!hide) return;
    if (hide.kind === "subagent") {
      setSessionHides((current) =>
        hidden ? addOrchestratorHide(current, hide) : removeOrchestratorHides(current, [hide]),
      );
      return;
    }
    void savePreferences({
      transform: (preferences) => {
        const current = preferences.mobileOrchestratorHides ?? EMPTY_DURABLE_HIDES;
        return {
          mobileOrchestratorHides: hidden
            ? addOrchestratorHide(current, hide)
            : removeOrchestratorHides(current, [hide]),
        };
      },
    });
  };
  return {
    threads,
    queues,
    hideThread: (queue: OrchestratorQueue, thread: EnvironmentThreadShell) =>
      setThreadHidden(queue, thread, true),
    restoreThread: (queue: OrchestratorQueue, thread: EnvironmentThreadShell) =>
      setThreadHidden(queue, thread, false),
  };
}
