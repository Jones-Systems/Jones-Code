import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ClaudeCapabilitiesProbe } from "../../provider/ClaudeProvider.ts";
import {
  claudeUsageResponseToLimits,
  type ClaudeScopedLimitNames,
} from "../../provider/claudeUsageLimits.ts";

/** The saved profile directory stays the same across sign-ins. A late query must
 * still match the member and workspace shown when its process opened. */
export const captureClaudeUsageLogin = Effect.fnUntraced(function* (input: {
  readonly launchHash: string | undefined;
  readonly currentHash: Effect.Effect<string | undefined>;
  readonly savedLoginKey: string;
  readonly auth: Effect.Effect<ServerProvider["auth"]>;
}) {
  const launch = input.launchHash === undefined ? yield* input.auth : undefined;
  return (key?: string | null) =>
    Effect.gen(function* () {
      if (key === undefined) {
        if (input.launchHash !== (yield* input.currentHash)) return false;
      } else if (input.launchHash !== undefined) {
        return key === `token:${input.launchHash}`;
      } else if (key !== null && key !== input.savedLoginKey) return false;
      if (launch === undefined) return true;
      const current = yield* input.auth;
      return (
        launch.status === current.status &&
        launch.type === current.type &&
        launch.email?.toLowerCase() === current.email?.toLowerCase() &&
        launch.profileId === current.profileId &&
        launch.workspaceId === current.workspaceId
      );
    });
});

type ResetCredits = NonNullable<ServerProviderUsageLimits["resetCredits"]>;

export type ClaudeProbeAccount = {
  readonly usesSavedOAuth: boolean;
  readonly workspaceId: string | undefined;
};

/** What a sign-in that cannot report its own usage shows instead. */
export type ClaudeCompanionUsage = {
  /**
   * The verified account the reading belongs to, or null when the companion is not that account.
   * Absent when no companion was read, so the probed sign-in's own scope stands.
   */
  readonly usageScope?: string | null;
} & (
  | Required<Pick<ClaudeCapabilitiesProbe, "usage" | "usageCheckedAt">>
  | {
      readonly unavailable: {
        readonly reason: "unsupported" | "probeFailed";
        readonly message?: string;
      };
    }
);

export type ClaudeProbeIdentity = {
  /** Undefined when the probed sign-in's own answer stands. */
  readonly readCompanionUsage?: (
    capabilities: ClaudeCapabilitiesProbe,
  ) => Effect.Effect<ClaudeCompanionUsage | undefined>;
  /** An environment token replaces the saved sign-in, so its organization is not the file's. */
  readonly oauthTokenOverridesSavedSignIn: boolean;
  readonly usageAccess: Effect.Effect<boolean>;
  readonly readOrganizationId: Effect.Effect<string | undefined>;
  readonly readResetCredits: (version: string) => Effect.Effect<ResetCredits | undefined>;
};

export function claudeUsesApiKey(
  capabilities: Pick<ClaudeCapabilitiesProbe, "tokenSource" | "apiKeySource">,
): boolean {
  const method = capabilities.tokenSource?.toLowerCase().replace(/[\s_-]+/g, "");
  return (
    method === "apikey" ||
    method === "anthropicapikey" ||
    method === "anthropicauthtoken" ||
    (Boolean(capabilities.apiKeySource) && capabilities.apiKeySource !== "none")
  );
}

export const probeAccount = (
  capabilities: ClaudeCapabilitiesProbe,
  organizationBefore: string | undefined,
  allowSavedOAuth: boolean,
): ClaudeProbeAccount => {
  const token = capabilities.tokenSource?.toLowerCase().replace(/[.\s_-]+/g, "");
  const usesSavedOAuth =
    allowSavedOAuth &&
    Boolean(capabilities.subscriptionType) &&
    (capabilities.apiProvider === undefined || capabilities.apiProvider === "firstParty") &&
    !claudeUsesApiKey(capabilities) &&
    (token === undefined || token === "oauth" || token === "claudeai");
  return { usesSavedOAuth, workspaceId: usesSavedOAuth ? organizationBefore : undefined };
};

export const stillSignedInTo = (account: ClaudeProbeAccount, identity: ClaudeProbeIdentity) =>
  account.usesSavedOAuth
    ? identity.readOrganizationId.pipe(Effect.map((current) => current === account.workspaceId))
    : Effect.succeed(true);

export const claudeUsageScope = (account: ClaudeProbeAccount, email: string | undefined) =>
  account.usesSavedOAuth && (email || account.workspaceId)
    ? JSON.stringify([email?.toLowerCase(), account.workspaceId])
    : null;

export const accountChanged = Symbol("Claude sign-in changed");

export const readVerifiedResetCredits = Effect.fnUntraced(function* (
  account: ClaudeProbeAccount,
  identity: ClaudeProbeIdentity,
  version: string | null | undefined,
  hasUsage: boolean,
): Effect.fn.Return<ResetCredits | typeof accountChanged | undefined> {
  if (
    !account.usesSavedOAuth ||
    !account.workspaceId?.trim() ||
    !hasUsage ||
    !version ||
    !(yield* identity.usageAccess)
  ) {
    return undefined;
  }
  if (!(yield* stillSignedInTo(account, identity))) return accountChanged;
  const credits = yield* identity.readResetCredits(version);
  return (yield* stillSignedInTo(account, identity)) ? credits : accountChanged;
});

/**
 * Reads Claude's usage limits with the organization they belong to. The organization file is read
 * before the probe and again after it and after the reset-credit read; a result the organization
 * changed under is discarded (`undefined`), never published for either account.
 */
export const checkClaudeUsageLimits = Effect.fnUntraced(function* <E>(
  input: ClaudeProbeIdentity & {
    readonly enabled: boolean;
    readonly readCurrentSnapshot: Effect.Effect<ServerProvider | undefined>;
    readonly probeCapabilities: Effect.Effect<ClaudeCapabilitiesProbe, E>;
    readonly recordLimitNames: (names: ClaudeScopedLimitNames) => Effect.Effect<void>;
    /** Cached probe results describe the previous account once it changes. */
    readonly discardAccountCaches: Effect.Effect<void>;
  },
) {
  if (!input.enabled) return undefined;
  const current = yield* input.readCurrentSnapshot;
  const version = current?.version ?? undefined;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const allowed = yield* input.usageAccess;
  const allowSavedOAuth = !input.oauthTokenOverridesSavedSignIn && allowed;
  const invalidateSavedWorkspace = current?.auth.workspaceId
    ? input.discardAccountCaches
    : Effect.void;
  const organizationBefore = allowSavedOAuth ? yield* input.readOrganizationId : undefined;
  const probed = yield* input.probeCapabilities.pipe(Effect.result);
  if ((yield* input.usageAccess) !== allowed) return undefined;
  if (probed._tag === "Failure") {
    const usageLimits = makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
    if (!allowSavedOAuth) {
      return { usageLimits, usageScope: null, onCommit: invalidateSavedWorkspace };
    }
    const previousWorkspace = current?.auth.workspaceId;
    if (
      organizationBefore === undefined ||
      previousWorkspace === undefined ||
      organizationBefore === previousWorkspace
    ) {
      return { usageLimits };
    }
    // The failed probe names no account, but the saved sign-in is in another organization now, so
    // the previous organization's workspace, limits and reset credits must not carry over. That
    // holds only if the organization stayed put during the probe and access was not revoked.
    const observed = { usesSavedOAuth: true, workspaceId: organizationBefore };
    if (!(yield* stillSignedInTo(observed, input)) || (yield* input.usageAccess) !== allowed) {
      return undefined;
    }
    return {
      usageLimits,
      auth: { workspaceId: organizationBefore },
      usageScope: null,
      onCommit: input.discardAccountCaches,
    };
  }
  const capabilities = probed.success;
  const account = probeAccount(capabilities, organizationBefore, allowSavedOAuth);
  // Access revoked while the organization was read must not publish the saved workspace.
  if (!(yield* stillSignedInTo(account, input)) || (yield* input.usageAccess) !== allowed) {
    return undefined;
  }
  const { workspaceId } = account;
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
  const usageScope = claudeUsageScope(account, capabilities.email);
  const invalidate = switchedAccount
    ? input.discardAccountCaches
    : workspaceId === undefined
      ? invalidateSavedWorkspace
      : Effect.void;
  if (!capabilities.usage) {
    return {
      usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" }),
      ...(auth ? { auth } : {}),
      usageScope,
      onCommit: invalidate,
    };
  }
  const companion = yield* input.readCompanionUsage?.(capabilities) ?? Effect.undefined;
  if (companion) {
    if (!(yield* stillSignedInTo(account, input)) || (yield* input.usageAccess) !== allowed) {
      return undefined;
    }
    // The companion supplies usage only: reset credits stay with the sign-in that redeems them.
    const read =
      "usage" in companion
        ? claudeUsageResponseToLimits({
            response: companion.usage,
            checkedAt: companion.usageCheckedAt,
          })
        : {
            limits: makeUnavailableUsageLimits({ checkedAt, ...companion.unavailable }),
            names: { overageIncluded: undefined },
          };
    return {
      usageLimits: read.limits,
      ...(auth ? { auth } : {}),
      usageScope: companion.usageScope === undefined ? usageScope : companion.usageScope,
      onCommit: invalidate.pipe(Effect.andThen(input.recordLimitNames(read.names))),
    };
  }
  const { limits, names } = claudeUsageResponseToLimits({
    response: capabilities.usage,
    checkedAt: capabilities.usageCheckedAt ?? checkedAt,
  });
  const resetCredits = yield* readVerifiedResetCredits(
    account,
    input,
    version,
    !limits.unavailable,
  );
  if (resetCredits === accountChanged || (yield* input.usageAccess) !== allowed) return undefined;
  return {
    usageLimits: resetCredits ? { ...limits, resetCredits } : limits,
    ...(auth ? { auth } : {}),
    usageScope,
    onCommit: invalidate.pipe(Effect.andThen(input.recordLimitNames(names))),
  };
});
