import type { AccountKey, FamilyRoutingPolicy } from "@t3tools/contracts/jones/accountRouting";

/**
 * A Claude fleet account can gain its full local record, and with it a new key, at any time. These
 * links lead from its earlier key to its current ones, so what was saved under the earlier key
 * still counts. They are read from the live accounts each time and never saved.
 */
export type AccountLinks = ReadonlyMap<AccountKey, ReadonlyArray<AccountKey>>;

export const NO_ACCOUNT_LINKS: AccountLinks = new Map();

export function linkAccounts(
  accounts: ReadonlyArray<{
    readonly key: AccountKey;
    readonly earlierKey?: AccountKey | undefined;
  }>,
): AccountLinks {
  const links = new Map<AccountKey, ReadonlyArray<AccountKey>>();
  for (const { key, earlierKey } of accounts) {
    if (earlierKey === undefined || earlierKey === key) continue;
    const current = links.get(earlierKey) ?? [];
    if (!current.includes(key)) links.set(earlierKey, [...current, key]);
  }
  // One person can belong to two organizations. The earlier key then names neither alone, so an
  // account that still has only that key keeps it.
  for (const [earlier, current] of links)
    if (current.length > 1) links.set(earlier, [...current, earlier]);
  return links;
}

const currentKeys = (links: AccountLinks, key: AccountKey): ReadonlyArray<AccountKey> =>
  links.get(key) ?? [key];

/** The one key an account goes by now. */
export function currentKey(links: AccountLinks, key: AccountKey): AccountKey {
  const [only, ...others] = currentKeys(links, key);
  return only !== undefined && others.length === 0 ? only : key;
}

/** Every key under which something may be saved for this account and no other. */
export const savedKeys = (links: AccountLinks, key: AccountKey): ReadonlyArray<AccountKey> => [
  key,
  ...[...links.keys()].filter((earlier) => earlier !== key && currentKey(links, earlier) === key),
];

/** Whether a saved key now means this account. */
export const namesAccount = (links: AccountLinks, saved: AccountKey, current: AccountKey) =>
  currentKeys(links, saved).includes(current);

export const relink = <Row extends { readonly accountKey: AccountKey }>(
  links: AccountLinks,
  rows: ReadonlyArray<Row>,
): ReadonlyArray<Row> =>
  rows.flatMap((row) =>
    currentKeys(links, row.accountKey).map((accountKey) =>
      accountKey === row.accountKey ? row : { ...row, accountKey },
    ),
  );

export function relinkPolicy(
  links: AccountLinks,
  policy: FamilyRoutingPolicy,
): FamilyRoutingPolicy {
  if (links.size === 0) return policy;
  const relinked = (keys: ReadonlyArray<AccountKey>) => [
    ...new Set(keys.flatMap((key) => currentKeys(links, key))),
  ];
  return {
    ...policy,
    exclude: relinked(policy.exclude),
    rules: policy.rules.map((rule) => ({
      ...rule,
      phases: rule.phases.map((phase) => ({ ...phase, accounts: relinked(phase.accounts) })),
    })),
  };
}
