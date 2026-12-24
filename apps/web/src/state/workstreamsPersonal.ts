import { useAtomValue } from "@effect/atom-react";
import {
  createPersonalWorkstreamsController,
  createPersonalWorkstreamsRpcTransport,
  type PersonalConnection,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { PersonalWorkstreamsSnapshot } from "@t3tools/contracts/jones/workstreamsPersonal";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { PersonalWorkstreamAssignment } from "@t3tools/contracts/jones/workstreamsPersonal";
import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { keepWorkInProfile } from "../jones/sidebarProfiles/workstreamMembership";
import { writerOrigin } from "../jones/workstreams/writerIdentity";
import { appAtomRegistry } from "../rpc/atomRegistry";

const clients = new Map<string, { generation: string | number; client: WsRpcProtocolClient }>();
const decodeCacheSnapshot = Schema.decodeUnknownSync(PersonalWorkstreamsSnapshot);
const cacheKey = (id: string) => `jones.personal-workstreams.snapshot.v1:${id}`;
type LiveAssignments = ReadonlyMap<ThreadId, PersonalWorkstreamAssignment>;
const liveAssignments = Atom.make<ReadonlyMap<EnvironmentId, LiveAssignments>>(new Map()).pipe(
  Atom.keepAlive,
);
function publishLiveAssignments(environmentId: EnvironmentId, assignments: LiveAssignments | null) {
  const next = new Map(appAtomRegistry.get(liveAssignments));
  if (assignments) next.set(environmentId, assignments);
  else next.delete(environmentId);
  appAtomRegistry.set(liveAssignments, next);
}
const rpcTransport = createPersonalWorkstreamsRpcTransport((connection) => {
  const entry = clients.get(connection.environmentId);
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- Resolver boundary for C1 transport; C1 gates every write by the captured ordinary operate permission.
  return entry?.generation === connection.generation ? entry.client : undefined;
});
const workstreamsController = createPersonalWorkstreamsController({
  registry: appAtomRegistry,
  origin: writerOrigin(),
  transport: {
    ...rpcTransport,
    subscribe: (connection, onSnapshot, onError) => {
      const { environmentId, generation } = connection;
      let active = true;
      let sequence = -1;
      const stop = rpcTransport.subscribe(
        connection,
        (snapshot) => {
          if (
            !active ||
            clients.get(environmentId)?.generation !== generation ||
            snapshot.environmentId !== environmentId ||
            snapshot.sequence < sequence
          )
            return;
          sequence = snapshot.sequence;
          Atom.batch(() => {
            publishLiveAssignments(
              environmentId,
              new Map(snapshot.assignments.map((assignment) => [assignment.threadId, assignment])),
            );
            onSnapshot(snapshot);
          });
          // Cached copies are display-only; the controller alone decides precedence.
          if (clients.get(connection.environmentId)?.generation !== connection.generation) return;
          try {
            localStorage.setItem(cacheKey(connection.environmentId), JSON.stringify(snapshot));
          } catch {
            /* Storage can be unavailable. */
          }
        },
        (error) => {
          if (!active) return;
          Atom.batch(() => {
            publishLiveAssignments(environmentId, null);
            onError(error);
          });
        },
      );
      return () => {
        active = false;
        stop();
        publishLiveAssignments(environmentId, null);
      };
    },
  },
});
/** Adds sidebar-profile membership to the plain controller. */
export const personalWorkstreamsController = keepWorkInProfile(workstreamsController);
export function bindPersonalWorkstreams(
  connections: readonly PersonalConnection[],
  resolveClient: (connection: PersonalConnection) => WsRpcProtocolClient | undefined,
) {
  clients.clear();
  for (const connection of connections) {
    const client = resolveClient(connection);
    if (client)
      clients.set(connection.environmentId, { generation: connection.generation, client });
  }
  personalWorkstreamsController.setEnvironments(connections);
  for (const connection of connections) {
    try {
      const raw = localStorage.getItem(cacheKey(connection.environmentId));
      if (raw) {
        const snapshot = decodeCacheSnapshot(JSON.parse(raw));
        if (snapshot.environmentId === connection.environmentId)
          personalWorkstreamsController.loadCache(snapshot);
      }
    } catch {
      /* Ignore malformed display caches. */
    }
  }
}
export function usePersonalWorkstreams() {
  return {
    controller: personalWorkstreamsController,
    state: useAtomValue(personalWorkstreamsController.state),
  };
}

/** Exact live membership, before the controller's sidebar projection masks unavailable groups. */
const noLiveAssignments = Atom.make<LiveAssignments | null>(null);
const liveAssignmentsFor = Atom.family((environmentId: EnvironmentId) =>
  Atom.map(liveAssignments, (byEnvironment) => byEnvironment.get(environmentId) ?? null),
);
export function useLivePersonalAssignments(environmentId: EnvironmentId | null) {
  return useAtomValue(environmentId ? liveAssignmentsFor(environmentId) : noLiveAssignments);
}

export function readLivePersonalAssignments(environmentId: EnvironmentId) {
  return appAtomRegistry.get(liveAssignments).get(environmentId) ?? null;
}
