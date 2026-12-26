import { useAtomValue } from "@effect/atom-react";
import {
  buildMains,
  createMainWatchersAtom,
  type Mains,
} from "@t3tools/client-runtime/jones/mains";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { useWorkspaceEnvironments } from "../../state/workspace";

const mainWatchers = createMainWatchersAtom({
  scheduledTasks: (environmentId) =>
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  threadShell: (ref) => environmentThreadShells.quietThreadShellAtom(ref),
});

/** Every watched repository's main across all computers; null when nothing watches one. */
export function useMains(nowMs: number): Mains | null {
  const enabled = useWorkspaceEnvironments().filter(({ isEnabled }) => isEnabled);
  const readable = useEnvironmentsWithScope(enabled, AuthOrchestrationReadScope);
  const connected = new Set(
    enabled.flatMap(({ environmentId, connectionState }) =>
      connectionState === "connected" ? environmentId : [],
    ),
  );
  // A computer that drops off keeps its last results, so its mains turn doubtful and stay listed.
  const watched = enabled
    .map(({ environmentId }) => environmentId)
    .filter((environmentId) => !connected.has(environmentId) || readable.has(environmentId));
  const watchers = useAtomValue(mainWatchers(watched.join("\n")));
  return buildMains(watchers, (environmentId) => connected.has(environmentId), nowMs);
}
