import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import {
  defaultInstanceIdForDriver,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { withProviderInstanceOrder } from "@t3tools/shared/jones/providerInstanceOrder";
import * as Schema from "effect/Schema";

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

export function reorderProviderInstance(
  instances: Readonly<Record<string, ProviderInstanceConfig>>,
  activeId: string,
  overId: string,
): Readonly<Record<string, ProviderInstanceConfig>> {
  const active = instances[activeId];
  const over = instances[overId];
  if (
    !active ||
    !over ||
    activeId === overId ||
    active.driver !== over.driver ||
    activeId === defaultInstanceIdForDriver(active.driver) ||
    overId === defaultInstanceIdForDriver(over.driver)
  )
    return instances;
  const entries = Object.entries(instances);
  const isPeer = ([id, candidate]: [string, ProviderInstanceConfig]) =>
    candidate.driver === active.driver && id !== defaultInstanceIdForDriver(candidate.driver);
  const peers = entries.filter(isPeer);
  const from = peers.findIndex(([id]) => id === activeId);
  const to = peers.findIndex(([id]) => id === overId);
  const [moved] = peers.splice(from, 1);
  peers.splice(to, 0, moved!);
  let index = 0;
  return Object.fromEntries(entries.map((entry) => (isPeer(entry) ? peers[index++]! : entry)));
}

/** The custom instances of one driver, in the order `instances` shows them. */
export function customInstanceOrder(
  instances: Readonly<Record<string, ProviderInstanceConfig>>,
  driver: ProviderDriverKind,
): ReadonlyArray<ProviderInstanceId> {
  return Object.keys(instances)
    .filter((id) => instances[id]!.driver === driver && id !== defaultInstanceIdForDriver(driver))
    .map((id) => ProviderInstanceId.make(id));
}

/**
 * An older server drops the order and answers with its list unchanged, or asks for the settings
 * permission an empty change needs. It takes the whole list instead, which is returned here.
 */
export function wholeListForOlderServer(
  result: AtomCommandResult<Pick<ServerSettings, "providerInstances">, unknown>,
  order: ReadonlyArray<ProviderInstanceId>,
  shown: Readonly<Record<string, ProviderInstanceConfig>>,
): Readonly<Record<string, ProviderInstanceConfig>> | null {
  if (result._tag === "Success") {
    const saved = result.value.providerInstances;
    const next = withProviderInstanceOrder(saved, order);
    return next === saved ? null : next;
  }
  const error = squashAtomCommandFailure(result);
  return isAuthorizationError(error) && error.requiredPermission === AuthSettingsWriteScope
    ? withProviderInstanceOrder(shown, order)
    : null;
}
