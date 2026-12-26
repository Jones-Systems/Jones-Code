/**
 * Finds the computer that holds a reset nobody knows the result of. Only that computer can ask about
 * the same one: any other, or a hub, would use a second one. This looks at every computer, also those
 * that the screen leaves out and those whose limits can't be read now.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  ProviderConsumeResetCreditInput,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";

import type { LimitAccount, LimitPresentations } from "../usageLimits.ts";

/** Where a reset is asked for, and what the person saw when they chose it. */
export interface ResetTarget {
  readonly environmentId: EnvironmentId;
  readonly input: ProviderConsumeResetCreditInput;
}

export interface HeldReset extends ResetTarget {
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

/** The server compares this with what is true when the request arrives. */
export const bindReset = <Input extends ProviderConsumeResetCreditInput>(
  input: Input,
  credits: ServerProviderResetCredits | undefined,
): Input => (credits?.binding ? { ...input, binding: credits.binding } : input);

export type HeldResets = (key: string, driver: ProviderDriverKind) => HeldReset | undefined;

export function collectHeldResets(everywhere: LimitPresentations, keys: AccountKeys): HeldResets {
  const held = new Map<string, HeldReset>();
  // A computer that can read neither its record nor its account can hold a reset of any account.
  const heldForAll = new Map<ProviderDriverKind, HeldReset>();
  const add = (
    key: string,
    driver: ProviderDriverKind,
    limits: ServerProviderUsageLimits,
    target: ResetTarget,
  ) => {
    const { resetCredits, checkedAt } = limits;
    if (!resetCredits?.unconfirmed) return;
    const reset = { ...target, resetCredits, checkedAt };
    const { email, workspaceId } = resetCredits.unconfirmed;
    if (!email && !workspaceId) heldForAll.set(driver, reset);
    const previous = held.get(key);
    if (previous && Date.parse(previous.checkedAt) >= Date.parse(checkedAt)) return;
    held.set(key, reset);
  };
  for (const [environmentId, { serverConfig }] of everywhere) {
    for (const provider of serverConfig?.providers ?? []) {
      if (!provider.enabled || !provider.usageLimits) continue;
      const { instanceId, driver, usageLimits } = provider;
      const input = bindReset({ instanceId }, usageLimits.resetCredits);
      const key = keys.native(environmentId, provider);
      add(key, driver, usageLimits, { environmentId, input });
    }
    for (const source of serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        const { driver, usageLimits } = account;
        const { nextCreditId } = usageLimits.resetCredits ?? {};
        if (!nextCreditId) continue;
        const input = bindReset(
          { sourceId: source.id, accountId: account.id, creditId: nextCreditId },
          usageLimits.resetCredits,
        );
        const key = keys.hub(environmentId, source, account);
        add(key, driver, usageLimits, { environmentId, input });
      }
    }
  }
  return (key, driver) => held.get(key) ?? heldForAll.get(driver);
}

export const withHeldReset = (account: LimitAccount, held: HeldReset | undefined): LimitAccount =>
  held
    ? {
        ...account,
        redeem: { environmentId: held.environmentId, input: held.input },
        limits: { ...account.limits, resetCredits: held.resetCredits },
      }
    : account;

/**
 * Asked at the moment a person confirms, which can be long after the question opened. By then the
 * account can be another one, or another computer can hold a reset of it, which only the apps know.
 */
export function isStillOffered(
  everywhere: LimitPresentations,
  keys: AccountKeys,
  { environmentId, input }: ResetTarget,
): boolean {
  const { providers = [], usageLimitSources = [] } =
    everywhere.get(environmentId)?.serverConfig ?? {};
  const findOffer = () => {
    if ("instanceId" in input) {
      const provider = providers.find(
        ({ instanceId, enabled }) => enabled && instanceId === input.instanceId,
      );
      return provider && { ...provider, key: keys.native(environmentId, provider) };
    }
    const source = usageLimitSources.find(({ id }) => id === input.sourceId);
    const account = source?.accounts.find(({ id }) => id === input.accountId);
    return source && account && { ...account, key: keys.hub(environmentId, source, account) };
  };
  const offer = findOffer();
  if (!offer || offer.usageLimits?.resetCredits?.binding !== input.binding) return false;
  const held = collectHeldResets(everywhere, keys)(offer.key, offer.driver);
  return !held || (held.environmentId === environmentId && held.input.binding === input.binding);
}
