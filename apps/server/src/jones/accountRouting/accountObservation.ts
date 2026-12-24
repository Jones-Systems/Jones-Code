import type { AccountRoutingDropReason } from "@t3tools/contracts/jones/accountRouting";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as Effect from "effect/Effect";

import type { AccountAllowance, FamilyRoutingTraits, ObservedPaidSafety } from "./policy.ts";

export interface AccountObservation {
  readonly accountIdentity: string;
  readonly billingSafety?: (now: number) => ObservedPaidSafety;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly allowance: (model: string, now: number) => AccountAllowance | undefined;
}

export type PaidUsageEvidence = Required<
  Pick<AccountObservation, "accountIdentity" | "billingSafety">
>;

export interface FamilyAdapter extends FamilyRoutingTraits {
  readonly driverKind: ProviderDriverKind;
  readonly observe: (
    cwd: string,
    runtimeMode: RuntimeMode,
    snapshot: ServerProvider,
    recordPaid: (evidence: PaidUsageEvidence) => void,
  ) => Effect.Effect<AccountObservation | AccountRoutingDropReason | undefined>;
}

const familyAdapterToken = Symbol("jones.accountRouting.familyAdapterToken");
const familyAdapters = new WeakMap<object, FamilyAdapter>();

export const registerFamilyAdapter = (
  adapter: ProviderInstance["orchestrationAdapter"],
  family: FamilyAdapter,
) => {
  if (Object.isExtensible(adapter)) {
    const token = {};
    // The registry's object spread carries the token onto its wrapped adapter.
    Object.defineProperty(adapter, familyAdapterToken, {
      value: token,
      enumerable: true,
      configurable: true,
    });
    familyAdapters.set(token, family);
  }
  familyAdapters.set(adapter, family);
};

export const familyAdapterFor = (instance: ProviderInstance) => {
  const adapter = instance.orchestrationAdapter;
  const token = (adapter as Record<PropertyKey, unknown>)[familyAdapterToken];
  const family =
    (typeof token === "object" && token !== null ? familyAdapters.get(token) : undefined) ??
    familyAdapters.get(adapter);
  return family?.driverKind === instance.driverKind ? family : undefined;
};
