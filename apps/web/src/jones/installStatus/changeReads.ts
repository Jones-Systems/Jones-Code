import {
  executeAuthenticatedEnvironmentHttpRequest,
  RemoteEnvironmentAuthorization,
} from "@t3tools/client-runtime/authorization";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import * as ManagedRelay from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { JonesChangeResult, JonesMachineBuilds } from "@t3tools/contracts/jones/jonesUpdates";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Atom from "effect/reactivity/Atom";
import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentSession } from "../../state/session";
import type { JonesSourceComparison } from "../fleetUpdates/sourceCurrency";
import { readInstalledSourceAncestry } from "../updates/installedSourceObservation";

export interface MachineTarget {
  id: EnvironmentId;
  label: string;
  connected: boolean;
  legacy: JonesMachineBuilds | null;
}

const requestOptions = Effect.gen(function* () {
  return {
    signer: yield* Effect.serviceOption(ManagedRelay.ManagedRelay.ManagedRelayDpopSigner),
    remoteAuthorization: yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    ),
    group: "jonesUpdates" as const,
    method: "GET" as const,
  };
});

const readBuilds = Effect.fn("InstallStatus.readBuilds")(
  function* (prepared: PreparedConnection) {
    const result = yield* executeAuthenticatedEnvironmentHttpRequest({
      ...(yield* requestOptions),
      prepared,
      timeoutMs: 5_000,
      url: (urls) => urls.machineBuilds(),
      request: ({ client, headers }) => client.machineBuilds({ headers }),
    });
    return result.environmentId === prepared.environmentId ? result : null;
  },
  (effect) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.succeed(
          error._tag === "RemoteEnvironmentAuthUndeclaredStatusError" && error.status === 404
            ? undefined
            : null,
        ),
      ),
    ),
);

export const machineReads = Atom.family((key: string) =>
  connectionAtomRuntime.atom((get) => {
    const targets = JSON.parse(key) as MachineTarget[];
    const reads = targets.map(({ id, label, connected, legacy }) => {
      const prepared = get(environmentSession.preparedConnectionValueAtom(id));
      const live = connected && prepared._tag === "Some" && prepared.value.environmentId === id;
      return Effect.gen(function* () {
        const result = live ? yield* readBuilds(prepared.value) : null;
        // Connected older servers may only expose the descriptor's build stamp.
        return {
          label,
          offline: !connected,
          builds: result === undefined ? legacy : result,
          checkedAt: yield* Clock.currentTimeMillis,
        };
      });
    });
    return Effect.all(reads, { concurrency: 4 }).pipe(
      Effect.provide(layerRemoteHttpClient(globalThis.fetch)),
    );
  }),
);

const readChanges = Effect.fn("InstallStatus.readChanges")(function* (
  prepared: PreparedConnection,
  ref: string,
) {
  const query = { ref };
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    ...(yield* requestOptions),
    prepared,
    timeoutMs: 12_000,
    url: (urls) => urls.changes({ query }),
    request: ({ client, headers }) => client.changes({ query, headers }),
  });
});

export const changeReads = Atom.family((key: string) =>
  connectionAtomRuntime.atom((get) => {
    const { id, ref, builds } = JSON.parse(key) as {
      id: EnvironmentId;
      ref: string;
      builds: string[];
    };
    const prepared = get(environmentSession.preparedConnectionValueAtom(id));
    return Effect.gen(function* () {
      const connection =
        prepared._tag === "Some" && prepared.value.environmentId === id ? prepared.value : null;
      const result: JonesChangeResult = /^[0-9a-f]{40}$/.test(ref)
        ? { status: "ok", changes: [{ number: null, title: "", sha: ref }] }
        : connection
          ? yield* readChanges(connection, ref)
          : { status: "unavailable", changes: [] };
      const pairs = [...new Set(result.changes.map((change) => change.sha))].flatMap((head) =>
        builds.filter((base) => base !== head).map((base) => ({ base, head })),
      );
      // Reserve half of the server's four comparison slots for interactive checks.
      const comparisons: JonesSourceComparison[] = [];
      if (connection) {
        yield* Effect.forEach(
          pairs,
          (pair) =>
            readInstalledSourceAncestry(connection, pair).pipe(
              Effect.map((proof) => {
                if (proof) comparisons.push(proof);
              }),
            ),
          { concurrency: 2, discard: true },
        ).pipe(Effect.timeoutOption("20 seconds"));
      }
      return { ...result, comparisons };
    }).pipe(Effect.provide(layerRemoteHttpClient(globalThis.fetch)));
  }),
);
