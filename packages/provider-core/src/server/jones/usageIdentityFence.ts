/** The fields that tell one signed-in account from another. */
interface AccountIdentity {
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
}

/**
 * Comparable identity of a snapshot's account. A field that is not known yet is part of the
 * identity, so learning it later counts as a change.
 */
const accountIdentityKey = (auth: AccountIdentity): string =>
  JSON.stringify([auth.email?.toLowerCase() ?? null, auth.workspaceId ?? null]);

/**
 * The epoch after replacing `previous` with `next`. It only grows, and only when the account
 * identity differs, so a usage probe can tell that a newer snapshot replaced the one it started
 * from even if the account was switched away and back.
 */
export const nextIdentityEpoch = (
  epoch: number,
  previous: { readonly auth: AccountIdentity },
  next: { readonly auth: AccountIdentity },
): number =>
  accountIdentityKey(previous.auth) === accountIdentityKey(next.auth) ? epoch : epoch + 1;

/**
 * Whether a probe names the account `current` already has. Every field `current` knows must be
 * present and equal, and at least one must be known: anything less cannot be confirmed.
 */
export const probeConfirmsAccount = (
  current: AccountIdentity,
  probed: AccountIdentity | undefined,
): boolean => {
  if (probed === undefined) return false;
  const known = [
    [current.email?.toLowerCase(), probed.email?.toLowerCase()],
    [current.workspaceId, probed.workspaceId],
  ].filter(([currentField]) => currentField !== undefined);
  return (
    known.length > 0 && known.every(([currentField, probedField]) => currentField === probedField)
  );
};
