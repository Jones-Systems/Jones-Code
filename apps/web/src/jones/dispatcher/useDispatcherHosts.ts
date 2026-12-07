import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  DISPATCHER_SLOT_VERSION,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { readEnvironment, useEnvironments } from "../../state/environments";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import type { DispatcherHost } from "./model";

const subscribe = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "web:dispatcher-slot",
  tag: "jones.dispatcher.subscribe",
  idleTtlMs: 0,
});
const subscriptions = environmentAtomList("web-dispatcher-slots", (environmentId) =>
  subscribe({ environmentId, input: {} }),
);
const rotate = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:rotate-dispatcher",
  tag: "jones.dispatcher.rotate",
});

export function useDispatcherHosts(): readonly DispatcherHost[] {
  const { environments } = useEnvironments();
  const readable = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const operable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const subscribed = environments
    .filter(
      ({ environmentId, connection, serverConfig }) =>
        connection.phase === "connected" &&
        serverConfig?.environment.capabilities.dispatcherSlotVersion === DISPATCHER_SLOT_VERSION &&
        readable.has(environmentId),
    )
    .map(({ environmentId }) => environmentId);
  const slots = useAtomValue(subscriptions(environmentIdsKey(subscribed)));
  const byId = new Map(subscribed.map((id, index) => [id, slots[index]]));
  return environments.map(({ environmentId, displayLabel }) => {
    const state = byId.get(environmentId);
    return {
      environmentId,
      label: displayLabel,
      available: byId.has(environmentId),
      canRotate: operable.has(environmentId),
      slot: state && AsyncResult.isSuccess(state) && !state.waiting ? state.value : undefined,
    };
  });
}

export function useRotateDispatcher() {
  const run = useAtomCommand(rotate, { reportFailure: false });
  return async (target: Parameters<typeof run>[0]) => {
    const environment = readEnvironment(target.environmentId);
    if (
      environment?.connection.phase !== "connected" ||
      environment.serverConfig?.environment.capabilities.dispatcherSlotVersion !==
        DISPATCHER_SLOT_VERSION ||
      !readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)
    ) {
      return { kind: "unavailable" } as const;
    }
    return { kind: "result", result: await run(target) } as const;
  };
}
