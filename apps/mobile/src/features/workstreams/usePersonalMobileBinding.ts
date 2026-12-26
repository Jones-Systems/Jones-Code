import { useAtomValue } from "@effect/atom-react";
import type { PersonalWorkstreamsState } from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useEffectEvent, useState } from "react";

import { mountPersonalMobile } from "./personalBinding";

const empty = Atom.make<PersonalWorkstreamsState>({
  workstreams: [],
  environments: [],
  assignmentsByThreadKey: new Map(),
  pendingThreadKeys: new Set<string>(),
  canCreate: false,
});

type Binding = Awaited<ReturnType<typeof mountPersonalMobile>>;

export function usePersonalMobileBinding(
  environmentIds: readonly EnvironmentId[],
  onLoadFailure?: () => void,
) {
  const idsKey = JSON.stringify([...environmentIds].sort());
  const [result, setResult] = useState<{ idsKey: string; binding: Binding } | null>(null);
  const notifyLoadFailure = useEffectEvent(() => onLoadFailure?.());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Attach native consumers to the shared controller and release its connection subscriptions on unmount.
  useEffect(() => {
    let active = true;
    let release: (() => void) | undefined;
    void mountPersonalMobile(JSON.parse(idsKey))
      .then((mounted) => {
        if (!active) {
          mounted.release();
          return;
        }
        release = mounted.release;
        setResult({ idsKey, binding: mounted });
      })
      .catch(() => {
        if (active) notifyLoadFailure();
      });
    return () => {
      active = false;
      release?.();
    };
  }, [idsKey]);
  const binding = result?.idsKey === idsKey ? result.binding : null;
  const state = useAtomValue(binding?.controller.state ?? empty);
  return { binding, state };
}
