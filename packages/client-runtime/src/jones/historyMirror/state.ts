import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../../connection/registry.ts";
import { requestGuarded } from "../../rpc/client.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
} from "../../state/runtime.ts";

type NoInput = Readonly<Record<string, never>>;

const sameSource = {
  mode: "singleFlight" as const,
  key: ({
    environmentId,
    input,
  }: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly sourceEnvironmentId: EnvironmentId };
  }) => JSON.stringify([environmentId, input.sourceEnvironmentId]),
};

/**
 * Reads and commands for the history-mirror RPCs. Every list asks again on mount and after any
 * command that changes it, since the server moves subscription state on its own between reads.
 * The RPCs are scope-guarded, so reads go through `requestGuarded`, which the query factory checks
 * against this session's grants, and each command checks its scope before it is sent.
 */
export function createHistoryMirrorAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const grants = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:history-mirror:grants",
    execute: (_input: NoInput) => requestGuarded("jones.historyMirror.listGrants", {}),
    staleTimeMs: 0,
  });
  const subscriptions = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:history-mirror:subscriptions",
    execute: (_input: NoInput) => requestGuarded("jones.historyMirror.listSubscriptions", {}),
    staleTimeMs: 0,
  });
  const routes = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:history-mirror:routes",
    execute: (_input: NoInput) => requestGuarded("jones.historyMirror.listRoutes", {}),
    staleTimeMs: 0,
  });

  const setGrant = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:history-mirror:set-grant",
    tag: "jones.historyMirror.setGrant",
    // A grant is revision-checked, so two edits to one session must not overlap.
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) => JSON.stringify([environmentId, input.sessionId]),
    },
    onSuccess: ({ environmentId }, registry) =>
      Effect.sync(() => registry.refresh(grants({ environmentId, input: {} }))),
  });
  const refreshSubscriptions = (
    { environmentId }: { readonly environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) => Effect.sync(() => registry.refresh(subscriptions({ environmentId, input: {} })));
  const setSubscription = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:history-mirror:set-subscription",
    tag: "jones.historyMirror.setSubscription",
    concurrency: sameSource,
    onSuccess: refreshSubscriptions,
  });
  const syncNow = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:history-mirror:sync-now",
    tag: "jones.historyMirror.syncNow",
    concurrency: sameSource,
    onSuccess: refreshSubscriptions,
  });
  const purgeMirror = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:history-mirror:purge-mirror",
    tag: "jones.historyMirror.purgeMirror",
    concurrency: sameSource,
    onSuccess: refreshSubscriptions,
  });
  const setRoute = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:history-mirror:set-route",
    tag: "jones.historyMirror.setRoute",
    concurrency: sameSource,
    onSuccess: ({ environmentId }, registry) =>
      Effect.sync(() => registry.refresh(routes({ environmentId, input: {} }))),
  });

  return {
    grants,
    subscriptions,
    routes,
    setGrant,
    setSubscription,
    syncNow,
    purgeMirror,
    setRoute,
  };
}
