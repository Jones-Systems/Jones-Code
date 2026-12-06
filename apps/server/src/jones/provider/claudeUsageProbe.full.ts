import type { ServerProviderResetCredits } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";

import type { ClaudeCapabilitiesProbe } from "../../provider/ClaudeProvider.ts";
import {
  accountChanged,
  probeAccount,
  readVerifiedResetCredits,
  stillSignedInTo,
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
      readonly recordModels: (
        models: NonNullable<ClaudeCapabilitiesProbe["models"]>,
      ) => Effect.Effect<void>;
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

    const check = Effect.fn("ClaudeFullCapabilitiesProbe.check")(function* <A, R>(
      forceFresh: boolean,
      checkStatus: (probe: {
        readonly capabilities: Effect.Effect<ClaudeCapabilitiesProbe | undefined, E>;
        readonly resetCredits: (
          version: string,
        ) => Effect.Effect<ServerProviderResetCredits | undefined, typeof accountChanged>;
      }) => Effect.Effect<A, typeof accountChanged, R>,
    ) {
      if (forceFresh) yield* discardAccountCaches;
      const { generation, lastGood, fresh } = yield* Ref.get(cache);
      let selected: VerifiedCapabilities | undefined;
      let freshProbe = false;
      let discard = false;
      const status = yield* checkStatus({
        capabilities: Effect.gen(function* () {
          const allowed = yield* input.usageAccess;
          const key = `${input.cacheKey}\0${allowed}`;
          const allowSavedOAuth = allowed && !input.oauthTokenOverridesSavedSignIn;
          const organizationBefore = allowSavedOAuth ? yield* input.readOrganizationId : undefined;
          if (
            fresh?.key === key &&
            fresh.expiresAt > (yield* Clock.currentTimeMillis) &&
            (!fresh.account.usesSavedOAuth || fresh.account.workspaceId === organizationBefore)
          ) {
            selected = fresh;
            return selected.capabilities;
          }
          const result = yield* input.probeCapabilities.pipe(Effect.result);
          if (Result.isFailure(result)) {
            // A transient miss may reuse the last account once, without re-dating its usage.
            yield* Ref.update(cache, (state) =>
              state.generation === generation ? { generation } : state,
            );
            if (lastGood?.key !== key || !(yield* stillSignedInTo(lastGood.account, input))) {
              return yield* Effect.fail(result.failure);
            }
            const { usage: _usage, ...capabilities } = lastGood.capabilities;
            selected = { ...lastGood, capabilities };
            return capabilities;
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
          return capabilities;
        }),
        resetCredits: Effect.fnUntraced(function* (version: string) {
          if (selected === undefined) return undefined;
          const credits = yield* readVerifiedResetCredits(selected.account, input, version, true);
          if (credits === accountChanged) return yield* Effect.fail(accountChanged);
          return credits;
        }),
      }).pipe(Effect.result);

      if (
        Result.isFailure(status) ||
        discard ||
        (selected && !(yield* stillSignedInTo(selected.account, input)))
      ) {
        yield* discardAccountCaches;
        return undefined;
      }
      if (!selected) return status.success;
      if ((yield* Ref.get(cache)).generation !== generation) return undefined;
      if (freshProbe) {
        const value = selected;
        const expiresAt = (yield* Clock.currentTimeMillis) + CACHE_TTL_MS;
        const admitted = yield* Ref.modify(cache, (state) =>
          state.generation !== generation
            ? [false, state]
            : [
                true,
                {
                  generation,
                  lastGood: value,
                  ...(value.capabilities.usage === undefined
                    ? {}
                    : { fresh: { ...value, expiresAt } }),
                },
              ],
        );
        if (!admitted) return undefined;
        yield* input.recordModels(value.capabilities.models ?? []);
      }
      return status.success;
    });
    return { check, discardAccountCaches, invalidate };
  },
);
