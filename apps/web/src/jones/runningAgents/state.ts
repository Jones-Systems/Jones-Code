import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../../connection/catalog";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
import { countRunningAgents, sameRunningAgentCounts, type RunningAgentCounts } from "./model";

// One atom per machine, so a run streaming on one machine recounts only that machine's threads,
// and the counts keep their identity until one of them changes.
const environmentRunningAgentsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): RunningAgentCounts | null => {
    if (get(environmentShell.statusAtom(environmentId)) !== "live") return null;
    const next = countRunningAgents(
      get(environmentThreadShells.environmentThreadsAtom(environmentId)),
    );
    const previous = Option.getOrNull(get.self<RunningAgentCounts | null>());
    return previous !== null && sameRunningAgentCounts(previous, next) ? previous : next;
  }).pipe(Atom.withLabel(`jones-running-agents:${environmentId}`)),
);

/**
 * Running agent counts for every saved machine, by environment. `null` means the machine's
 * threads are not live here (disabled, offline, reconnecting or still loading).
 */
export const runningAgentsByEnvironmentAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const enabled = new Set(enabledEnvironmentIds(catalog));
  const next = new Map<EnvironmentId, RunningAgentCounts | null>();
  for (const environmentId of catalog.entries.keys()) {
    next.set(
      environmentId,
      enabled.has(environmentId) ? get(environmentRunningAgentsAtom(environmentId)) : null,
    );
  }
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<EnvironmentId, RunningAgentCounts | null>>(),
  );
  if (
    previous !== null &&
    previous.size === next.size &&
    [...next].every(([environmentId, counts]) => previous.get(environmentId) === counts)
  ) {
    return previous;
  }
  return next;
}).pipe(Atom.withLabel("jones-running-agents"));
