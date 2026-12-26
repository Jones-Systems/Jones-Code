import type { ServerProviderResetCredits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";

import type { ClaudeCapabilitiesProbe } from "../../provider/ClaudeProvider.ts";
import type { ClaudeScopedLimitNames } from "../../provider/claudeUsageLimits.ts";
import {
  accountChanged,
  claudeUsageScope,
  probeAccount,
  readVerifiedResetCredits,
  stillSignedInTo,
  type ClaudeCompanionUsage,
  type ClaudeProbeAccount,
  type ClaudeProbeIdentity,
} from "./claudeUsageProbe.ts";

const CACHE_TTL_MS = Duration.toMillis(Duration.minutes(5));

interface VerifiedCapabilities {
  readonly key: string;
  readonly account: ClaudeProbeAccount;
  readonly capabilities: ClaudeCapabilitiesProbe;
}

interface CapabilitiesCache {
  readonly generation: number;
  readonly lastGood?: VerifiedCapabilities;
  readonly fresh?: VerifiedCapabilities & { readonly expiresAt: number };
}

/** Stages a full probe until both capabilities and reset credits agree on the sign-in. */
export const makeClaudeFullCapabilitiesProbe = Effect.fn("makeClaudeFullCapabilitiesProbe")(
  function* <E>(
    input: ClaudeProbeIdentity & {
      readonly cacheKey: string;
      readonly probeCapabilities: Effect.Effect<ClaudeCapabilitiesProbe, E>;
      readonly prepareModelRoutes: (
        models: NonNullable<ClaudeCapabilitiesProbe["models"]>,
      ) => Effect.Effect<Effect.Effect<void>>;
      readonly recordLimitNames: (names: ClaudeScopedLimitNames) => Effect.Effect<void>;
    },
  ) {
    const cache = yield* Ref.make<CapabilitiesCache>({ generation: 0 });
    const invalidate = Ref.update(cache, ({ generation, lastGood }) => ({
      generation: generation + 1,
      ...(lastGood ? { lastGood } : {}),
    }));
    const discardAccountCaches = Ref.update(cache, ({ generation }) => ({
      generation: generation + 1,
    }));

    const check = Effect.fn("ClaudeFullCapabilitiesProbe.check")(function* <
      A extends Pick<ServerProvider, "auth" | "usageLimits">,
      R,
    >(
      forceFresh: boolean,
      checkStatus: (probe: {
        readonly capabilities: Effect.Effect<ClaudeCapabilitiesProbe | undefined, E>;
        readonly resetCredits: (
          version: string,
        ) => Effect.Effect<ServerProviderResetCredits | undefined, typeof accountChanged>;
        readonly captureLimitNames: (names: ClaudeScopedLimitNames) => void;
      }) => Effect.Effect<A, typeof accountChanged, R>,
    ) {
      const { generation, lastGood, fresh } = yield* Ref.get(cache);
      const allowed = yield* input.usageAccess;
      let selected: VerifiedCapabilities | undefined;
      let freshProbe = false;
      let discard = false;
      let missed = false;
      let names: ClaudeScopedLimitNames | undefined;
      let companion: ClaudeCompanionUsage | undefined;
      // Applied after the capabilities cache, which keeps only what this sign-in reported itself.
      const withCompanionUsage = Effect.fnUntraced(function* (
        capabilities: ClaudeCapabilitiesProbe,
        reported = capabilities,
      ) {
        companion = yield* input.readCompanionUsage?.(reported) ?? Effect.undefined;
        if (!companion) return capabilities;
        const { usage: _usage, usageCheckedAt: _checkedAt, ...rest } = capabilities;
        return "usage" in companion
          ? { ...rest, usage: companion.usage, usageCheckedAt: companion.usageCheckedAt }
          : rest;
      });
      const status = yield* checkStatus({
        capabilities: Effect.gen(function* () {
          const key = `${input.cacheKey}\0${allowed}`;
          const allowSavedOAuth = allowed && !input.oauthTokenOverridesSavedSignIn;
          const organizationBefore = allowSavedOAuth ? yield* input.readOrganizationId : undefined;
          if (
            !forceFresh &&
            fresh?.key === key &&
            fresh.expiresAt > (yield* Clock.currentTimeMillis) &&
            (!fresh.account.usesSavedOAuth ||
              (organizationBefore !== undefined &&
                fresh.account.workspaceId === organizationBefore))
          ) {
            selected = fresh;
            return yield* withCompanionUsage(selected.capabilities);
          }
          const result = yield* input.probeCapabilities.pipe(Effect.result);
          if (Result.isFailure(result)) {
            // A transient miss may reuse the last account once, without re-dating its usage.
            missed = true;
            if (
              forceFresh ||
              lastGood?.key !== key ||
              (lastGood.account.usesSavedOAuth && lastGood.account.workspaceId === undefined) ||
              !(yield* stillSignedInTo(lastGood.account, input))
            ) {
              return yield* Effect.fail(result.failure);
            }
            const { usage: _usage, ...capabilities } = lastGood.capabilities;
            selected = { ...lastGood, capabilities };
            return yield* withCompanionUsage(capabilities, lastGood.capabilities);
          }
          const account = probeAccount(result.success, organizationBefore, allowSavedOAuth);
          if (!(yield* stillSignedInTo(account, input))) {
            discard = true;
            return undefined;
          }
          const { workspaceId: _workspaceId, ...probed } = result.success;
          const capabilities = account.workspaceId
            ? { ...probed, workspaceId: account.workspaceId }
            : probed;
          selected = { key, account, capabilities };
          freshProbe = true;
          return yield* withCompanionUsage(capabilities);
        }),
        resetCredits: Effect.fnUntraced(function* (version: string) {
          if (selected === undefined || companion) return undefined;
          const credits = yield* readVerifiedResetCredits(selected.account, input, version, true);
          if (credits === accountChanged) return yield* Effect.fail(accountChanged);
          return credits;
        }),
        captureLimitNames: (value) => {
          names = value;
        },
      }).pipe(Effect.result);

      if (Result.isFailure(status) || discard) return undefined;
      const snapshot =
        companion && "unavailable" in companion && status.success.usageLimits?.unavailable
          ? {
              ...status.success,
              usageLimits: { ...status.success.usageLimits, unavailable: companion.unavailable },
            }
          : status.success;
      const verified =
        freshProbe && snapshot.auth.status === "authenticated" ? selected : undefined;
      const recordModels = verified
        ? yield* input.prepareModelRoutes(verified.capabilities.models ?? [])
        : Effect.void;
      const expiresAt = (yield* Clock.currentTimeMillis) + CACHE_TTL_MS;
      // Checked here and again under the provider's commit lock, so a sign-in change, revoked
      // usage access or invalidation before publication discards the snapshot with its writes.
      // The organization is read before access is checked: access revoked mid-read still counts.
      const accept = Effect.gen(function* () {
        if (selected && !(yield* stillSignedInTo(selected.account, input))) return false;
        return (
          (yield* input.usageAccess) === allowed &&
          (yield* Ref.get(cache)).generation === generation
        );
      });
      if (!(yield* accept)) return undefined;

      const recordNames = names === undefined ? Effect.void : input.recordLimitNames(names);
      // Runs only once the snapshot is accepted, so routes and names follow what was published.
      // An invalidation after acceptance still keeps this probe out of the cache.
      const onCommit = Ref.update(cache, (state) => {
        if (state.generation !== generation) return state;
        if (verified) {
          return {
            generation,
            lastGood: verified,
            ...(verified.capabilities.usage === undefined
              ? {}
              : { fresh: { ...verified, expiresAt } }),
          };
        }
        return forceFresh || missed || snapshot.auth.status === "unauthenticated"
          ? { generation }
          : state;
      }).pipe(Effect.andThen(recordModels), Effect.andThen(recordNames));
      return {
        snapshot,
        accept,
        onCommit,
        usageScope:
          selected && snapshot.auth.status === "authenticated"
            ? companion?.usageScope !== undefined
              ? companion.usageScope
              : claudeUsageScope(selected.account, snapshot.auth.email)
            : null,
      };
    });
    return { check, discardAccountCaches, invalidate };
  },
);
