import type { AccountKey, FamilyRoutingPolicy } from "@t3tools/contracts/jones/accountRouting";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { JonesTablePresence } from "../persistence/JonesTablePresence.ts";

/**
 * A Claude fleet account can gain or lose its full local record, and its key with it, at any time.
 * These links lead from the key its fleet receipt gives to the keys its full records gave, so what
 * was saved under one still counts under the other. Both keys come from one verified record, so a
 * link never crosses from one email address to another.
 */
export type AccountLinks = ReadonlyMap<AccountKey, ReadonlyArray<AccountKey>>;

export const NO_ACCOUNT_LINKS: AccountLinks = new Map();

export interface AccountLink {
  readonly key: AccountKey;
  readonly earlierKey: AccountKey;
}

export function linkAccounts(accounts: ReadonlyArray<AccountLink>): AccountLinks {
  const links = new Map<AccountKey, ReadonlyArray<AccountKey>>();
  for (const { key, earlierKey } of accounts) {
    if (earlierKey === key) continue;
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

/** The receipt's key for a full account. Whoever has only that key may be this account. */
export const earlierKeys = (links: AccountLinks, key: AccountKey): ReadonlyArray<AccountKey> =>
  [...links].flatMap(([earlier, current]) =>
    earlier !== key && current.includes(key) ? [earlier] : [],
  );

/** Whether two keys may name one account. A receipt's key may name each full account it leads to. */
export const mayBeSameAccount = (links: AccountLinks, a: AccountKey, b: AccountKey) =>
  a === b || earlierKeys(links, a).includes(b) || earlierKeys(links, b).includes(a);

/** Whether a receipt's key leads to several accounts, so what is saved under it may mean any. */
export const isShared = (links: AccountLinks, key: AccountKey) =>
  currentKeys(links, key).length > 1;

// A receipt that leads to several accounts may mean any of them, so what blocks one blocks it too.
const sharedReceipts = (links: AccountLinks, key: AccountKey) =>
  earlierKeys(links, key).filter((earlier) => isShared(links, earlier));

/** Every key blocked by something saved under this one. */
export const blockedKeys = (links: AccountLinks, key: AccountKey): ReadonlyArray<AccountKey> => [
  ...currentKeys(links, key),
  ...sharedReceipts(links, key),
];

/** Whether a saved key now means this account. */
export const namesAccount = (links: AccountLinks, saved: AccountKey, current: AccountKey) =>
  currentKeys(links, saved).includes(current);

/** Moves saved rows to the keys their accounts go by now. */
export const relink = <Row extends { readonly accountKey: AccountKey }>(
  links: AccountLinks,
  rows: ReadonlyArray<Row>,
): ReadonlyArray<Row> =>
  rows.flatMap((row) =>
    currentKeys(links, row.accountKey).map((accountKey) =>
      accountKey === row.accountKey ? row : { ...row, accountKey },
    ),
  );

/** Applies relinked rows that block an account to every key they block. */
export const spreadBlocks = <Row extends { readonly accountKey: AccountKey }>(
  links: AccountLinks,
  rows: ReadonlyArray<Row>,
): ReadonlyArray<Row> =>
  rows.flatMap((row) => [
    row,
    ...sharedReceipts(links, row.accountKey).map((accountKey) => ({ ...row, accountKey })),
  ]);

export function relinkPolicy(
  links: AccountLinks,
  policy: FamilyRoutingPolicy,
): FamilyRoutingPolicy {
  if (links.size === 0) return policy;
  const relinked = (keys: ReadonlyArray<AccountKey>, keysOf: typeof currentKeys) => [
    ...new Set(keys.flatMap((key) => keysOf(links, key))),
  ];
  return {
    ...policy,
    exclude: relinked(policy.exclude, blockedKeys),
    rules: policy.rules.map((rule) => ({
      ...rule,
      phases: rule.phases.map((phase) => ({
        ...phase,
        accounts: relinked(phase.accounts, currentKeys),
      })),
    })),
  };
}

/** The links this server has verified. Without the Jones table only the ones given count. */
export function makeAccountLinkStore(sql: SqlClient.SqlClient, tables: JonesTablePresence) {
  const available = tables("jones_claude_account_links");

  /** Saves links that were just verified, and returns them with every one verified before. */
  const learn = Effect.fn("AccountLinks.learn")(function* (verified: ReadonlyArray<AccountLink>) {
    if (!(yield* available)) return linkAccounts(verified);
    const saved = yield* sql<AccountLink>`SELECT account_key AS "key", earlier_key AS earlierKey
      FROM jones_claude_account_links ORDER BY rowid`;
    for (const { key, earlierKey } of verified) {
      if (earlierKey === key || saved.some((link) => link.key === key)) continue;
      yield* sql`INSERT INTO jones_claude_account_links (account_key, earlier_key)
        VALUES (${key}, ${earlierKey}) ON CONFLICT DO NOTHING`;
    }
    return linkAccounts([...saved, ...verified]);
  });

  return { available, learn };
}
