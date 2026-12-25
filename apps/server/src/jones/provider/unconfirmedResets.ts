/**
 * Marks a reset that nobody knows the result of on every status a server publishes. The mark comes
 * from the saved record, so a limits read that fails, or a request that is still on its way, can't
 * hide it from another computer, which would then use a second one.
 */
import type { ServerProviderResetCredits } from "@t3tools/contracts/providerUsageLimits";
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
  const { availableCount = 0, nextExpiresAt } = credits ?? {};
  const expiry = nextExpiresAt ? { expiresAt: nextExpiresAt } : {};
  // Without options, every reset is of the same kind.
  const left =
    credits?.options ??
    (availableCount > 0 ? [{ creditId: "", label: reset.label, availableCount, ...expiry }] : []);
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

const markSnapshot = (
  provider: ResetRecords["provider"],
  holder: string,
  snapshot: ServerProvider,
  resets: ReadonlyArray<SavedReset>,
): ServerProvider => {
  // Clients leave out a disabled agent, so its mark couldn't send anyone back here.
  const reset = snapshot.enabled ? findUnconfirmed(holder, snapshot.auth, resets) : undefined;
  if (!reset) return snapshot;
  const { checkedAt, usageLimits } = snapshot;
  const limits = usageLimits ?? makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
  const resetCredits = markResetCredits(provider, limits.resetCredits, reset);
  return { ...snapshot, usageLimits: { ...limits, resetCredits } };
};

export const showUnconfirmedResets = Effect.fnUntraced(function* (
  managed: ManagedServerProvider,
  claims: Pick<ResetClaims, "unconfirmed" | "changes">,
  where: ResetRecords & { readonly holder: string },
) {
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const mark = (snapshot: ServerProvider) =>
    claims.unconfirmed(where).pipe(
      Effect.map((resets) => markSnapshot(where.provider, where.holder, snapshot, resets)),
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
