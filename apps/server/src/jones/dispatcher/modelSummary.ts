import {
  DispatcherServiceTier,
  type DispatcherModelSummary,
} from "@t3tools/contracts/jones/dispatcher";
import type { RuntimeIdentityAttestation } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Schema from "effect/Schema";

const isServiceTier = Schema.is(DispatcherServiceTier);

export function dispatcherModelSummary(
  selection: ModelSelection,
  runtimeIdentity?: RuntimeIdentityAttestation,
): DispatcherModelSummary {
  const options = new Map(selection.options?.map(({ id, value }) => [id, value]));
  const observed =
    runtimeIdentity?.requested.providerInstanceId === selection.instanceId
      ? runtimeIdentity.observed
      : undefined;
  const model =
    observed?.model.status === "observed" ? observed.model.value : observed?.threadSettings?.model;
  const effort =
    observed?.threadSettings?.effort ?? options.get("reasoningEffort") ?? options.get("effort");
  const tier =
    observed?.serviceTier.status === "observed"
      ? observed.serviceTier.value
      : options.get("serviceTier");
  return {
    providerInstanceId: selection.instanceId,
    model: model ?? selection.model,
    effort: typeof effort === "string" ? effort : null,
    serviceTier: isServiceTier(tier) ? tier : null,
    fastMode: options.get("fastMode") === true,
  };
}
