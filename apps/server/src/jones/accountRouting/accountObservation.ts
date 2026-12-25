import type {
  AccountRoutingDropReason,
  AccountRoutingPreview,
} from "@t3tools/contracts/jones/accountRouting";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as Effect from "effect/Effect";

import type { AccountAllowance, FamilyRoutingTraits, ObservedPaidSafety } from "./policy.ts";

export interface AccountObservation {
  readonly accountIdentity: string;
  /** What this account goes by where its full local record is missing. */
  readonly earlierIdentity?: string;
  readonly billingSafety?: (now: number) => ObservedPaidSafety;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly allowance: (model: string, now: number) => AccountAllowance | undefined;
}

export type PaidUsageEvidence = Pick<AccountObservation, "earlierIdentity"> &
  Required<Pick<AccountObservation, "accountIdentity" | "billingSafety">>;

/** Older clients refuse a reason they do not know, so `candidateDrop` replaces these. */
const DETAILED_REASONS = {
  usageAccessOff: "identityUnverified",
  recordUnreadable: "identityMissing",
} as const satisfies Record<string, AccountRoutingDropReason>;

export type AccountDropReason = AccountRoutingDropReason | keyof typeof DETAILED_REASONS;

export interface AccountDrop {
  readonly instanceId: ProviderInstanceId;
  readonly reason: AccountDropReason;
}

/** The form clients read. `detail` carries what the closed list of reasons cannot. */
export const candidateDrop = ({
  instanceId,
  reason,
}: AccountDrop): NonNullable<(typeof AccountRoutingPreview.Type)["candidateDrops"]>[number] =>
  reason === "usageAccessOff" || reason === "recordUnreadable"
    ? { instanceId, reason: DETAILED_REASONS[reason], detail: reason }
    : { instanceId, reason };

export interface FamilyAdapter extends FamilyRoutingTraits {
  readonly driverKind: ProviderDriverKind;
  readonly observe: (
    cwd: string,
    runtimeMode: RuntimeMode,
    snapshot: ServerProvider,
    recordPaid: (evidence: PaidUsageEvidence) => void,
  ) => Effect.Effect<AccountObservation | AccountDropReason | undefined>;
}

const DROPPED: Readonly<Record<AccountDropReason, string>> = {
  identityMissing: "no saved sign-in was found",
  identityUnverified: "its account could not be confirmed",
  recordUnreadable: "its local account record could not be read",
  usageAccessOff: "Usage access is off",
  settingsOverride: "it is turned off for this project, or settings replace its sign-in",
  modelUnsupported: "it cannot run this model with these options",
  modeUnsupported: "it does not allow this access mode",
  probeError: "its provider did not answer the check",
  probeTimeout: "the check timed out",
  providerUnavailable: "its provider is unavailable",
  billingSafetyUnverified: "paid extra usage could not be read",
  paidUsageEnabled: "paid extra usage is on",
};

/** Why Auto could use no account, and what to try before anyone has to sign in. */
export function noAccountMessage(drops: ReadonlyArray<AccountDrop>): string {
  const dropped = (...reasons: ReadonlyArray<AccountDropReason>) =>
    drops.some(({ reason }) => reasons.includes(reason));
  const why = drops.map(({ instanceId, reason }) => `${instanceId}: ${DROPPED[reason]}`).join("; ");
  const next = [
    ...(dropped("probeError", "probeTimeout", "identityUnverified", "recordUnreadable")
      ? ["retry the launch"]
      : []),
    ...(dropped("modelUnsupported") ? ["choose a model and options an account supports"] : []),
    ...(dropped("modeUnsupported") ? ["choose another access mode"] : []),
    "select a specific account",
  ].join(", or ");
  return [
    "Auto account routing could not use any account for this model and launch mode.",
    why === "" ? "No enabled account remains after project settings and exclusions." : `${why}.`,
    `${next.charAt(0).toUpperCase()}${next.slice(1)}.`,
    ...(dropped("usageAccessOff")
      ? ["Auto needs Usage access, which the owner turns on in Settings → Providers."]
      : []),
    ...(dropped("identityMissing") ? ["Sign in only if that also fails."] : []),
  ].join(" ");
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
