/** The Claude account whose banked resets `resetClaims.ts` can use. */
import * as Effect from "effect/Effect";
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
}) {
  const client = yield* HttpClient.HttpClient;
  const account = yield* readClaudeResetAccount(input).pipe(Effect.mapError(refused));
  return {
    key: [account.organization, account.member]
      .map((id) => encodeURIComponent(id.toLowerCase()))
      .join("_"),
    resetsFor: ({ auth, usageLimits, version }) =>
      version &&
      auth.workspaceId === account.organization &&
      (auth.email ?? "").toLowerCase() === account.email.toLowerCase()
        ? {
            next: usageLimits?.resetCredits?.nextCreditId,
            list: readClaudeResetGrants(account.token, version).pipe(
              Effect.mapError(refused),
              Effect.provideService(HttpClient.HttpClient, client),
            ),
            use: ({ id, requestId }) =>
              consumeClaudeResetCredit({ account, version, grantId: id, requestId }).pipe(
                Effect.mapError((error) =>
                  isSettledClaudeResetCreditFailure(error) ? refused(error) : error,
                ),
                Effect.provideService(HttpClient.HttpClient, client),
              ),
          }
        : undefined,
  } satisfies ResetAccount;
});
