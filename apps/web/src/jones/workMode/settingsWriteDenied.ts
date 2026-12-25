import { useAtomValue } from "@effect/atom-react";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { environmentIdsKey } from "../../state/environmentAtomList";
import { environmentSessionStatesAtom } from "../../state/session";

const deniedAtom = Atom.family((idsKey: string) =>
  Atom.make((get) => {
    const ids = idsKey === "" ? [] : (idsKey.split("\n") as EnvironmentId[]);
    const states = get(environmentSessionStatesAtom(idsKey));
    return new Set(
      ids.filter((_, index) => sessionDeniesScope(states[index]!, AuthSettingsWriteScope)),
    );
  }),
);

/** Environments that answered that this session cannot change their settings. */
export function useSettingsWriteDenied(
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
): ReadonlySet<EnvironmentId> {
  return useAtomValue(
    deniedAtom(environmentIdsKey(environments.map(({ environmentId }) => environmentId))),
  );
}
