import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "../../state/presentation";

export interface SidebarServer {
  readonly environment: Pick<EnvironmentServerConfig["environment"], "capabilities">;
}
export type SidebarServers = ReadonlyMap<EnvironmentId, SidebarServer>;

const sidebarServersAtom = Atom.make((get): SidebarServers => {
  const previous = Option.getOrNull(get.self<SidebarServers>());
  const configs = get(environmentPresentations.serverConfigsAtom);
  const next = new Map(
    [...configs].map(([environmentId, { environment }]): [EnvironmentId, SidebarServer] => {
      const kept = previous?.get(environmentId);
      return [
        environmentId,
        kept && Equal.equals(kept.environment.capabilities, environment.capabilities)
          ? kept
          : { environment: { capabilities: environment.capabilities } },
      ];
    }),
  );
  return previous !== null &&
    previous.size === next.size &&
    [...next].every(([environmentId, server]) => previous.get(environmentId) === server)
    ? previous
    : next;
}).pipe(Atom.withLabel("jones-sidebar-servers"));

/**
 * Enabled environments whose server config has loaded, with what each server declares it can do.
 * Unrelated config pushes keep the same map, so they do not rebuild the sidebar.
 */
export function useSidebarServers(): SidebarServers {
  return useAtomValue(sidebarServersAtom);
}
