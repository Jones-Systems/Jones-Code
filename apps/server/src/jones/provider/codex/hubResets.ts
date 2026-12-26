/**
 * A reset used through a CLIProxy hub keeps the same record as one used through Codex itself. The hub
 * offers the next reset on every read, so without one, a press after a lost answer uses another.
 */
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  type ProviderConsumeResetCreditResult,
  type UsageLimitSourceConsumeResetCreditInput,
  UsageLimitSourceError,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import * as Effect from "effect/Effect";
import type * as Digest from "effect/crypto/Digest";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import * as ResetCreditCoordinator from "../../../provider/resetCreditCoordinator.ts";
import { creditRedeemRequestId } from "../../../usage/cliproxyApi.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import { refuse, type ResetAccount } from "../resetClaims.ts";
import { markUsageLimits } from "../unconfirmedResets.ts";
import { CODEX_RESET, codexOutcome } from "./codexResetAccount.ts";

const CODEX = ProviderDriverKind.make("codex");

const make = Effect.gen(function* () {
  const hubs = yield* UsageLimitSources.UsageLimitSources;
  const { resets } = yield* ResetCreditCoordinator.ResetCreditCoordinator;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const services = yield* Effect.context<Digest.Digest | FileSystem.FileSystem | Path.Path>();
  const recordsOf = (sourceId: string, accountId: string) => ({
    provider: "Codex" as const,
    stateDir,
    holder: `hub:${sourceId}:${accountId}`,
  });

  const mark = (sources: ReadonlyArray<UsageLimitSourceSnapshot>) =>
    resets.saved({ provider: "Codex", stateDir }).pipe(
      Effect.map((saved) =>
        sources.map((source) => ({
          ...source,
          accounts: source.accounts.map((account) =>
            account.driver === CODEX
              ? {
                  ...account,
                  usageLimits: markUsageLimits(
                    resets,
                    recordsOf(source.id, account.id),
                    account,
                    account.usageLimits,
                    saved,
                  ),
                }
              : account,
          ),
        })),
      ),
      Effect.provide(services),
    );
  const current = Effect.flatMap(hubs.current, mark);

  const consumeResetCredit = Effect.fn("HubResets.consumeResetCredit")(function* (
    input: UsageLimitSourceConsumeResetCreditInput,
  ) {
    let last: ProviderConsumeResetCreditResult | undefined;
    const readAccount = Effect.gen(function* () {
      const source = (yield* hubs.current).find(({ id }) => id === input.sourceId);
      const account = source?.accounts.find(({ id }) => id === input.accountId);
      if (!account) {
        return yield* refuse(
          "This account is not in the hub's latest limits, so nothing was used now. Refresh them and try again.",
        );
      }
      const { email, workspaceId, usageLimits } = account;
      if (!email || !workspaceId) {
        return yield* refuse(
          "The hub doesn't say which account this is, so nothing was used now. Sign in to it again on the hub, or use the reset in Codex.",
        );
      }
      const next = usageLimits.resetCredits?.nextCreditId;
      return {
        identity: { workspaceId, email },
        // The hub's login is compared in `use`, in the same list that the request is sent with.
        isStillSignedIn: Effect.succeed(true),
        onlyKind: CODEX_RESET.kind,
        next,
        list: Effect.succeed(next ? [{ id: next, ...CODEX_RESET }] : []),
        requestIdFor: (id) => creditRedeemRequestId(workspaceId, id).pipe(Effect.provide(services)),
        use: ({ id, requestId, isRetry }) =>
          hubs
            .consumeResetCredit({ ...input, creditId: id }, { requestId, email, workspaceId })
            .pipe(
              Effect.tap((result) =>
                Effect.sync(() => {
                  last = result;
                }),
              ),
              Effect.map(({ outcome }) => codexOutcome(outcome, isRetry)),
              Effect.mapError((error) => (error.unconfirmed ? error : refuse(error.detail, error))),
            ),
      } satisfies ResetAccount;
    });
    const outcome = yield* resets
      .use({
        ...recordsOf(input.sourceId, input.accountId),
        account: readAccount,
        usageAccess: Effect.succeed(true),
        requested: input.creditId,
        binding: input.binding,
        // The hub's accounts are read again after every answer, but not after a failure.
        refresh: () => Effect.as(last ? Effect.void : hubs.refresh, true),
      })
      .pipe(
        Effect.provide(services),
        Effect.mapError(
          (error) =>
            new UsageLimitSourceError({
              detail:
                error._tag === "ResetRefused" ? error.message : "The hub could not use the reset.",
            }),
        ),
      );
    return { ...(last?.warning ? { warning: last.warning } : {}), outcome };
  });

  return UsageLimitSources.UsageLimitSources.of({
    ...hubs,
    current,
    consumeResetCredit,
    get streamChanges() {
      return Stream.merge(
        Stream.mapEffect(hubs.streamChanges, mark),
        // A reset starts and ends without a new reading of the limits.
        Stream.mapEffect(resets.changes, () => current),
      ).pipe(Stream.changes);
    },
  });
});

export const layer = Layer.effect(UsageLimitSources.UsageLimitSources, make).pipe(
  Layer.provide(UsageLimitSources.layer),
);
