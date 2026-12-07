import type {
  ProviderDriverKind,
  RuntimeMode,
  ServerProvider,
  ServerProviderModel,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as Effect from "effect/Effect";

import type { AccountAllowance, FamilyRoutingTraits, ObservedPaidSafety } from "./policy.ts";

export interface AccountObservation {
  readonly accountIdentity: string;
  readonly billingSafety?: (now: number) => ObservedPaidSafety;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly allowance: (model: string, now: number) => AccountAllowance | undefined;
}

export interface FamilyAdapter extends FamilyRoutingTraits {
  readonly driverKind: ProviderDriverKind;
  readonly observe: (
    cwd: string,
    runtimeMode: RuntimeMode,
    snapshot: ServerProvider,
  ) => Effect.Effect<AccountObservation | undefined>;
}

// A live adapter is unique to its instance and survives registry presentation wrapping.
const familyAdapters = new WeakMap<ProviderInstance["orchestrationAdapter"], FamilyAdapter>();

export const registerFamilyAdapter = (
  adapter: ProviderInstance["orchestrationAdapter"],
  family: FamilyAdapter,
) => familyAdapters.set(adapter, family);

export const familyAdapterFor = (instance: ProviderInstance) => {
  const family = familyAdapters.get(instance.orchestrationAdapter);
  return family?.driverKind === instance.driverKind ? family : undefined;
};
