import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import * as Effect from "effect/Effect";

import type { EnvironmentRegistry } from "../../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "../../state/runtime.ts";

export function createWorkspaceInspectionAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const grants = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:peer-links:source-read-grants",
    tag: WS_METHODS.peerLinksGetSourceReadGrants,
    staleTimeMs: 0,
  });
  const setGrant = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:peer-links:set-source-read-grant",
    tag: WS_METHODS.peerLinksSetSourceReadGrant,
    onSuccess: ({ environmentId }, registry) =>
      Effect.sync(() => registry.refresh(grants({ environmentId, input: {} }))),
  });
  return { grants, setGrant };
}
