/** The Claude account whose banked resets `resetClaims.ts` can use. */
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as HttpClient from "effect/http/HttpClient";

import {
  type ClaudeResetCreditError,
  consumeClaudeResetCredit,
  isSettledClaudeResetCreditFailure,
  readClaudeResetAccount,
  readClaudeResetGrants,
} from "../../provider/claudeResetCredits.ts";
import { refuse, type ResetAccount } from "./resetClaims.ts";

const refused = (error: ClaudeResetCreditError) => refuse(error.message, error);

export const claudeResetAccount = Effect.fn("claudeResetAccount")(function* (input: {
  readonly configDir: string;
  readonly accountConfigPath: string;
  readonly shown: Effect.Effect<ServerProvider>;
}) {
  const services = yield* Effect.context<
    HttpClient.HttpClient | Effect.Services<ReturnType<typeof readClaudeResetAccount>>
  >();
  const account = yield* readClaudeResetAccount(input).pipe(Effect.mapError(refused));
  const { token, organization, member, email } = account;
  if (!member || !email) {
    return yield* refuse(
      "Claude's saved sign-in doesn't say who is signed in, so nothing was used now. Sign in to Claude again, then refresh your limits.",
    );
  }
  const { usageLimits, version } = yield* input.shown;
  if (!version) {
    return yield* refuse(
      "Claude hasn't been checked since this server started, so nothing was used now. Refresh your limits and try again.",
    );
  }
  return {
    identity: { workspaceId: organization, memberId: member, email },
    isStillSignedIn: readClaudeResetAccount(input).pipe(
      Effect.map((current) => Equal.equals(current, account)),
      Effect.orElseSucceed(() => false),
      Effect.provide(services),
    ),
    next: usageLimits?.resetCredits?.nextCreditId,
    list: readClaudeResetGrants(token, version).pipe(
      Effect.mapError(refused),
      Effect.provide(services),
    ),
    use: ({ id, requestId }) =>
      consumeClaudeResetCredit({ account, version, grantId: id, requestId }).pipe(
        Effect.mapError((error) =>
          isSettledClaudeResetCreditFailure(error) ? refused(error) : error,
        ),
        Effect.provide(services),
      ),
  } satisfies ResetAccount;
});
