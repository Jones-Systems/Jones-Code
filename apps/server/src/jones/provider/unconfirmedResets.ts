/**
 * Puts what the saved record says about an account's resets on every status a server publishes: the
 * one that nobody knows the result of, and the `binding` that a request has to send back. It comes
 * from the record, so a limits read that fails, or a request that is still on its way, can't hide an
 * unconfirmed reset from another computer, which would then use a second one.
 */
import type {
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import {
  canBeSameAccount,
  isUnconfirmed,
  type KnownAccount,
  type ResetClaims,
  type ResetRecords,
  type SavedReset,
  type SavedResets,
  START_NEW_LABEL,
  startNewId,
} from "./resetClaims.ts";

interface Holder extends ResetRecords {
  readonly holder: string;
}

/** A status that names no account comes from a failed check, so it is about the last one there. */
const findUnconfirmed = (
  holder: string,
  shown: KnownAccount,
  resets: SavedResets,
): SavedReset | undefined => {
  const isShown = (reset: SavedReset) =>
    shown.email || shown.workspaceId ? canBeSameAccount(reset, shown) : reset.holder === holder;
  return resets
    .filter((reset) => isUnconfirmed(reset) && isShown(reset))
    .toSorted((a, b) => b.startedAt - a.startedAt)[0];
};

const accountOf = ({ email, workspaceId }: KnownAccount) => ({
  ...(email ? { email } : {}),
  ...(workspaceId ? { workspaceId } : {}),
});

/** The person can ask about it again, or give up on it and use any reset they have left. */
const markUnconfirmed = (
  provider: ResetRecords["provider"],
  credits: ServerProviderResetCredits | undefined,
  reset: SavedReset,
): ServerProviderResetCredits => {
  // A hub names the next one. Codex doesn't, and `use` finds it.
  const { availableCount = 0, nextExpiresAt, nextCreditId = "" } = credits ?? {};
  const expiry = nextExpiresAt ? { expiresAt: nextExpiresAt } : {};
  // Without options, every reset is of the same kind.
  const left =
    credits?.options ??
    (availableCount > 0
      ? [{ creditId: nextCreditId, label: reset.label, availableCount, ...expiry }]
      : []);
  return {
    // The one to ask about counts too: with none, the screen shows no buttons.
    availableCount: Math.max(1, availableCount),
    ...(nextExpiresAt ? { nextExpiresAt } : {}),
    nextCreditId: reset.grantId,
    unconfirmed: accountOf(reset),
    options: [
      {
        creditId: reset.grantId,
        label: `${reset.label} (not confirmed)`,
        description: `Asks ${provider} about the one you already started. It doesn't start another.`,
        availableCount: 1,
      },
      ...left.map((option) => ({
        ...option,
        creditId: startNewId(reset, option.creditId),
        label: `${option.label}: ${START_NEW_LABEL}`,
        description:
          "Only if your limits show that the last one was not used. Otherwise this uses a second one.",
      })),
    ],
  };
};

/** Any reset can be in a record that can't be read, so all are held back, here and elsewhere. */
const holdAll = (shown: KnownAccount): ServerProviderResetCredits => {
  const creditId = "check-record";
  return {
    availableCount: 1,
    nextCreditId: creditId,
    unconfirmed: accountOf(shown),
    options: [
      {
        creditId,
        label: "Resets are on hold",
        description:
          "This computer can't read which resets were used, so one can still be on its way. This checks again and uses none.",
        availableCount: 1,
      },
    ],
  };
};

/** `resets` is undefined while the record can't be read. */
export const markUsageLimits = (
  claims: Pick<ResetClaims, "bindingOf">,
  { provider, holder }: Holder,
  shown: KnownAccount,
  limits: ServerProviderUsageLimits,
  resets: SavedResets | undefined,
): ServerProviderUsageLimits => {
  const reset = resets && findUnconfirmed(holder, shown, resets);
  const resetCredits = !resets
    ? holdAll(shown)
    : reset
      ? markUnconfirmed(provider, limits.resetCredits, reset)
      : limits.resetCredits;
  if (!resetCredits) return limits;
  // After a failed check, only the reset itself still names its account.
  const binding = claims.bindingOf(provider, { ...reset, ...accountOf(shown) }, resets);
  return { ...limits, resetCredits: { ...resetCredits, ...(binding ? { binding } : {}) } };
};

const markSnapshot = (
  claims: Pick<ResetClaims, "bindingOf">,
  where: Holder,
  snapshot: ServerProvider,
  resets: SavedResets | undefined,
): ServerProvider => {
  // Clients leave out a disabled agent, so its mark couldn't send anyone back here.
  if (!snapshot.enabled) return snapshot;
  const { auth, checkedAt } = snapshot;
  const limits =
    snapshot.usageLimits ?? makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
  const marked = markUsageLimits(claims, where, auth, limits, resets);
  return marked === limits ? snapshot : { ...snapshot, usageLimits: marked };
};

export const showUnconfirmedResets = Effect.fnUntraced(function* (
  managed: ManagedServerProvider,
  claims: Pick<ResetClaims, "saved" | "bindingOf" | "changes">,
  where: Holder,
) {
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const mark = (snapshot: ServerProvider) =>
    claims.saved(where).pipe(
      Effect.map((resets) => markSnapshot(claims, where, snapshot, resets)),
      Effect.provide(services),
    );
  const getSnapshot = Effect.flatMap(managed.getSnapshot, mark);
  return {
    ...managed,
    getSnapshot,
    refresh: Effect.flatMap(managed.refresh, mark),
    // A reset starts and ends without a new reading of the limits.
    streamChanges: Stream.merge(
      Stream.mapEffect(managed.streamChanges, mark),
      Stream.mapEffect(claims.changes, () => getSnapshot),
    ),
  } satisfies ManagedServerProvider;
});
