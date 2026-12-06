import type { ServerProvider, ServerProviderUsageLimits } from "@t3tools/contracts";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ClaudeCapabilitiesProbe } from "../../provider/ClaudeProvider.ts";

type ResetCredits = NonNullable<ServerProviderUsageLimits["resetCredits"]>;

/**
 * Reads Claude's usage limits with the organization they belong to. The organization file is read
 * before the probe and again after it and after the reset-credit read; a result the organization
 * changed under is discarded (`undefined`), never published for either account.
 */
export const checkClaudeUsageLimits = Effect.fnUntraced(function* <E>(input: {
  readonly enabled: boolean;
  readonly readCurrentSnapshot: Effect.Effect<ServerProvider | undefined>;
  readonly probeCapabilities: Effect.Effect<ClaudeCapabilitiesProbe, E>;
  /** An environment token replaces the saved sign-in, so its organization is not the file's. */
  readonly oauthTokenOverridesSavedSignIn: boolean;
  readonly usageAccess: Effect.Effect<boolean>;
  readonly readOrganizationId: Effect.Effect<string | undefined>;
  readonly recordUsage: (response: {
    readonly response: NonNullable<ClaudeCapabilitiesProbe["usage"]>;
    readonly checkedAt: string;
  }) => Effect.Effect<ServerProviderUsageLimits>;
  readonly readResetCredits: (version: string) => Effect.Effect<ResetCredits | undefined>;
  /** Cached probe results describe the previous account once it changes. */
  readonly discardAccountCaches: Effect.Effect<void>;
}) {
  if (!input.enabled) return undefined;
  const current = yield* input.readCurrentSnapshot;
  const version = current?.version ?? undefined;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const organizationBefore = yield* input.readOrganizationId;
  const probed = yield* input.probeCapabilities.pipe(Effect.result);
  if (probed._tag === "Failure") {
    return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
  }
  const capabilities = probed.success;
  const usesSavedOAuth =
    Boolean(capabilities.subscriptionType) &&
    !capabilities.apiKeySource &&
    !input.oauthTokenOverridesSavedSignIn;
  const stillSignedInTo = input.readOrganizationId.pipe(
    Effect.map((organization) => organization === organizationBefore),
  );
  // Only the saved sign-in's organization is read here, so only it can move under the probe.
  const accountChanged = usesSavedOAuth
    ? stillSignedInTo.pipe(Effect.map((same) => !same))
    : Effect.succeed(false);
  if (yield* accountChanged) {
    yield* input.discardAccountCaches;
    return undefined;
  }
  const workspaceId = usesSavedOAuth ? organizationBefore : undefined;
  const auth =
    capabilities.email || workspaceId
      ? {
          ...(capabilities.email ? { email: capabilities.email } : {}),
          ...(workspaceId ? { workspaceId } : {}),
        }
      : undefined;
  const switchedAccount =
    (capabilities.email !== undefined &&
      current?.auth.email !== undefined &&
      capabilities.email.toLowerCase() !== current.auth.email.toLowerCase()) ||
    (workspaceId !== undefined &&
      current?.auth.workspaceId !== undefined &&
      workspaceId !== current.auth.workspaceId);
  if (switchedAccount) yield* input.discardAccountCaches;
  if (!capabilities.usage) {
    return {
      usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" }),
      ...(auth ? { auth } : {}),
    };
  }
  const usageLimits = yield* input.recordUsage({
    response: capabilities.usage,
    checkedAt: capabilities.usageCheckedAt ?? checkedAt,
  });
  // Reset credits need Claude's sign-in token, which T3 reads only with usage access.
  const resetCredits =
    usesSavedOAuth && !usageLimits.unavailable && version && (yield* input.usageAccess)
      ? yield* input.readResetCredits(version)
      : undefined;
  // The credits came from whichever sign-in was current when the token was read.
  if (resetCredits !== undefined && (yield* accountChanged)) {
    yield* input.discardAccountCaches;
    return undefined;
  }
  return {
    usageLimits: resetCredits ? { ...usageLimits, resetCredits } : usageLimits,
    ...(auth ? { auth } : {}),
  };
});
