import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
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

// Provider subagents have no row. Their ancestors already publish any
// attention, running and input changes that affect a card. Retain their
// identity for route traversal, but keep activity inside a hidden family
// from repeatedly interrupting idle pane preparation. Search stays live.
function sameSidebarRoster(
  before: readonly EnvironmentThreadShell[],
  after: readonly EnvironmentThreadShell[],
) {
  return (
    before.length === after.length &&
    before.every((thread, index) => {
      const next = after[index]!;
      return (
        thread === next ||
        (thread.lineage.relationshipToParent === "subagent" &&
          next.lineage.relationshipToParent === "subagent" &&
          thread.id === next.id &&
          thread.environmentId === next.environmentId &&
          thread.projectId === next.projectId &&
          thread.archivedAt === next.archivedAt &&
          thread.lineage.parentThreadId === next.lineage.parentThreadId &&
          thread.delegatedFrom === next.delegatedFrom &&
          thread.group == null &&
          next.group == null &&
          thread.pinnedAt == null &&
          next.pinnedAt == null &&
          thread.snoozedUntil == null &&
          next.snoozedUntil == null)
      );
    })
  );
}
const sidebarRosterAtom = Atom.make((get) => get(sidebarShells.quietThreadShellsAtom)).pipe(
  Atom.withEquality(sameSidebarRoster),
);

export function useSteadySidebarThreads(live = false) {
  return useAtomValue(live ? sidebarShells.visibleThreadShellsAtom : sidebarRosterAtom);
}

export function sidebarRowsAreHeld(): boolean {
  return appAtomRegistry.get(steadyShells.holdingAtom);
}
