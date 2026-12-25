/**
 * Marks a reset that nobody knows the result of on every status a server publishes. The mark comes
 * from the saved record, so a limits read that fails, or a request that is still on its way, can't
 * hide it from another computer, which would then use a second one.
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
  type ResetClaims,
  type ResetRecords,
  type SavedReset,
  START_NEW_LABEL,
  startNewId,
} from "./resetClaims.ts";

type Holder = Pick<ResetRecords, "provider"> & { readonly holder: string };

interface ShownAccount {
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
}

/** A status that names no account comes from a failed check, so it is about the last one there. */
const findUnconfirmed = (
  holder: string,
  shown: ShownAccount,
  resets: ReadonlyArray<SavedReset>,
): SavedReset | undefined => {
  const email = shown.email?.toLowerCase();
  const isShown = (reset: SavedReset) =>
    email || shown.workspaceId
      ? (!email || !reset.email || reset.email.toLowerCase() === email) &&
        (!shown.workspaceId || reset.workspaceId === shown.workspaceId)
      : reset.holder === holder;
  return resets.filter(isShown).toSorted((a, b) => b.startedAt - a.startedAt)[0];
};

/** The person can ask about it again, or give up on it and use any reset they have left. */
const markResetCredits = (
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
    unconfirmed: {
      ...(reset.email ? { email: reset.email } : {}),
      ...(reset.workspaceId ? { workspaceId: reset.workspaceId } : {}),
    },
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

/** Returns the same limits when no reset of this account is unconfirmed. */
export const markUsageLimits = (
  { provider, holder }: Holder,
  shown: ShownAccount,
  limits: ServerProviderUsageLimits,
  resets: ReadonlyArray<SavedReset>,
): ServerProviderUsageLimits => {
  const reset = findUnconfirmed(holder, shown, resets);
  if (!reset) return limits;
  return { ...limits, resetCredits: markResetCredits(provider, limits.resetCredits, reset) };
};

const markSnapshot = (
  where: Holder,
  snapshot: ServerProvider,
  resets: ReadonlyArray<SavedReset>,
): ServerProvider => {
  // Clients leave out a disabled agent, so its mark couldn't send anyone back here.
  if (!snapshot.enabled) return snapshot;
  const { auth, checkedAt } = snapshot;
  const limits =
    snapshot.usageLimits ?? makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
  const marked = markUsageLimits(where, auth, limits, resets);
  return marked === limits ? snapshot : { ...snapshot, usageLimits: marked };
};

export const showUnconfirmedResets = Effect.fnUntraced(function* (
  managed: ManagedServerProvider,
  claims: Pick<ResetClaims, "unconfirmed" | "changes">,
  where: ResetRecords & Holder,
) {
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const mark = (snapshot: ServerProvider) =>
    claims.unconfirmed(where).pipe(
      Effect.map((resets) => markSnapshot(where, snapshot, resets)),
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
