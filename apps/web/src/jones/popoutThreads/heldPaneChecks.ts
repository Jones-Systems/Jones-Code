import { useAtomMount, useAtomSet } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { use, useEffect, useState } from "react";

import { PausedChecksContext, type PausedChecksAtom } from "../../state/threadUpdateHold";
import { vcsEnvironment } from "../../state/vcs";

/**
 * How long a pane is held before its background checks pause. A pane the pointer only crosses
 * never pauses, and one that opens held has time for its first remote status.
 */
export const HELD_CHECKS_PAUSE_DELAY_MS = 10_000;

/**
 * Pauses shorter than the server's default remote poll skip the catch-up refresh: a live pane's
 * remote status can be that old too, and the refresh would cost more Git work than was saved.
 */
export const CATCH_UP_AFTER_MS = 30_000;

/** The pane's pause: set once `heldThreadKey` has stayed held for the delay, cleared at once. */
export function useHeldPaneChecks(heldThreadKey: string | null): PausedChecksAtom {
  const [paused] = useState(() => Atom.make<string | null>(null));
  useAtomMount(paused);
  const setPaused = useAtomSet(paused);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- times the hold and publishes it to the pane's check atoms, which drop their subscriptions without a render
  useEffect(() => {
    if (heldThreadKey === null) return;
    const timer = setTimeout(() => setPaused(heldThreadKey), HELD_CHECKS_PAUSE_DELAY_MS);
    return () => {
      clearTimeout(timer);
      setPaused(null);
    };
  }, [heldThreadKey, setPaused]);
  return paused;
}

interface CatchUpTarget {
  readonly threadKey: string;
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}

const idleCatchUpAtom = Atom.make<void>(undefined);
const catchUpFamilies = new WeakMap<PausedChecksAtom, (key: string) => Atom.Atom<void>>();

function catchUpAtom(paused: PausedChecksAtom, target: CatchUpTarget): Atom.Atom<void> {
  let family = catchUpFamilies.get(paused);
  if (family === undefined) {
    family = Atom.family((key: string) => {
      const { threadKey, environmentId, cwd } = JSON.parse(key) as CatchUpTarget;
      return Atom.make((get) => {
        const { registry } = get;
        let pausedAt = get.once(paused) === threadKey ? Date.now() : null;
        get.subscribe(paused, (current) => {
          if (current === threadKey) {
            pausedAt ??= Date.now();
            return;
          }
          const longEnough = pausedAt !== null && Date.now() - pausedAt >= CATCH_UP_AFTER_MS;
          pausedAt = null;
          if (longEnough) {
            void runAtomCommand(
              registry,
              vcsEnvironment.refreshStatus,
              { environmentId, input: { cwd, omitResult: true } },
              { reportFailure: false },
            );
          }
        });
      });
    });
    catchUpFamilies.set(paused, family);
  }
  return family(JSON.stringify(target));
}

/**
 * Refreshes a checkout once when its thread's pause of `CATCH_UP_AFTER_MS` or more ends. Resubscribing rereads local status at
 * once, but the server would show the remote status and pull request from before the pause until
 * its next poll. Readers of one checkout in a pane share the refresh.
 */
export function useCheckoutCatchUp(
  environmentId: EnvironmentId | null,
  cwd: string | null,
  ref: ScopedThreadRef | null,
): void {
  const paused = use(PausedChecksContext);
  useAtomMount(
    paused === null || environmentId === null || cwd === null || ref === null
      ? idleCatchUpAtom
      : catchUpAtom(paused, { threadKey: scopedThreadKey(ref), environmentId, cwd }),
  );
}
