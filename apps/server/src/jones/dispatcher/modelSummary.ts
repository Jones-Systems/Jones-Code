import {
  DispatcherServiceTier,
  type DispatcherModelSummary,
} from "@t3tools/contracts/jones/dispatcher";
import type { RuntimeIdentityAttestation } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";

const isServiceTier = Schema.is(DispatcherServiceTier);

const observedFor = (instanceId: ProviderInstanceId, identity?: RuntimeIdentityAttestation) =>
  identity?.requested.providerInstanceId === instanceId ? identity.observed : undefined;

/** The model a provider reported for this account. The requested model never stands in for it. */
export function observedModel(
  instanceId: ProviderInstanceId,
  identity?: RuntimeIdentityAttestation,
): string | null {
  const observed = observedFor(instanceId, identity);
  return observed?.model.status === "observed"
    ? observed.model.value
    : (observed?.threadSettings?.model ?? null);
}

export function dispatcherModelSummary(
  selection: ModelSelection,
  runtimeIdentity?: RuntimeIdentityAttestation,
): DispatcherModelSummary {
  const options = new Map(selection.options?.map(({ id, value }) => [id, value]));
  const observed = observedFor(selection.instanceId, runtimeIdentity);
  const effort =
    observed?.threadSettings?.effort ?? options.get("reasoningEffort") ?? options.get("effort");
  const tier =
    observed?.serviceTier.status === "observed"
      ? observed.serviceTier.value
      : options.get("serviceTier");
  return {
    providerInstanceId: selection.instanceId,
    model: observedModel(selection.instanceId, runtimeIdentity) ?? selection.model,
    effort: typeof effort === "string" ? effort : null,
    serviceTier: isServiceTier(tier) ? tier : null,
    fastMode: options.get("fastMode") === true,
  };
}
