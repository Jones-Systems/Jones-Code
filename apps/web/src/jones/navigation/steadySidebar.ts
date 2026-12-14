import { useAtomValue } from "@effect/atom-react";
import { createSteadyShellAtoms } from "@t3tools/client-runtime/state/shell";
import { createEnvironmentThreadShellAtoms } from "@t3tools/client-runtime/state/threads";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { environmentPresentations } from "../../state/presentation";
import { environmentShell } from "../../state/shell";
import { threadEnvironment, threadFamilies } from "../../state/threads";

const steadyShells = createSteadyShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  shellStateAtom: environmentShell.stateValueAtom,
  rowActionsAtom: threadEnvironment.rowActionsAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});
const sidebarShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  snapshotAtom: steadyShells.snapshotAtom,
  shellStateAtom: environmentShell.stateValueAtom,
  threadFamilyAtom: threadFamilies.familyAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  threadGroupsEnabledAtom: serverEnvironment.threadGroupsEnabledAtom,
});

/** Every thread shell, held through streaming ticks unless `live` is set (while searching). */
export function useSteadySidebarThreads(live = false) {
  return useAtomValue(
    live ? sidebarShells.visibleThreadShellsAtom : sidebarShells.quietThreadShellsAtom,
  );
}

export function sidebarRowsAreHeld(): boolean {
  return appAtomRegistry.get(steadyShells.holdingAtom);
}
