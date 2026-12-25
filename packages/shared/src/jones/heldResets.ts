/**
 * Finds the computer that holds a reset nobody knows the result of. Only that computer can ask about
 * the same one: any other, or a hub, would use a second one. This looks at every computer, also those
 * that the screen leaves out and those whose limits can't be read now.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderConsumeResetCreditInput,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";

import type { LimitAccount, LimitPresentations } from "../usageLimits.ts";

export interface HeldReset {
  readonly environmentId: EnvironmentId;
  readonly input: ProviderConsumeResetCreditInput;
  readonly resetCredits: ServerProviderResetCredits;
  readonly checkedAt: string;
}

/** Name the account that a computer's agent or a hub's login is signed in to. */
interface AccountKeys {
  readonly native: (environmentId: EnvironmentId, provider: ServerProvider) => string;
  readonly hub: (
    environmentId: EnvironmentId,
    source: UsageLimitSourceSnapshot,
    account: UsageLimitSourceAccount,
  ) => string;
}

export function collectHeldResets(
  everywhere: LimitPresentations,
  keys: AccountKeys,
): ReadonlyMap<string, HeldReset> {
  const held = new Map<string, HeldReset>();
  const add = (
    key: string,
    limits: ServerProviderUsageLimits,
    environmentId: EnvironmentId,
    input: ProviderConsumeResetCreditInput,
  ) => {
    const { resetCredits, checkedAt } = limits;
    const previous = held.get(key);
    if (!resetCredits?.unconfirmed) return;
    if (previous && Date.parse(previous.checkedAt) >= Date.parse(checkedAt)) return;
    held.set(key, { environmentId, input, resetCredits, checkedAt });
  };
  for (const [environmentId, { serverConfig }] of everywhere) {
    for (const provider of serverConfig?.providers ?? []) {
      if (!provider.enabled || !provider.usageLimits) continue;
      const input = { instanceId: provider.instanceId };
      add(keys.native(environmentId, provider), provider.usageLimits, environmentId, input);
    }
    for (const source of serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        const { nextCreditId } = account.usageLimits.resetCredits ?? {};
        if (!nextCreditId) continue;
        const input = { sourceId: source.id, accountId: account.id, creditId: nextCreditId };
        const key = keys.hub(environmentId, source, account);
        add(key, account.usageLimits, environmentId, input);
      }
    }
  }
  return held;
}

export const withHeldReset = (account: LimitAccount, held: HeldReset | undefined): LimitAccount =>
  held
    ? {
        ...account,
        redeem: { environmentId: held.environmentId, input: held.input },
        limits: { ...account.limits, resetCredits: held.resetCredits },
      }
    : account;
