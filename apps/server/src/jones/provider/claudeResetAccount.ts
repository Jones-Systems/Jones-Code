/** The Claude account whose banked resets `resetClaims.ts` can use. */
import type { ServerProvider } from "@t3tools/contracts/server";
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
  /** The limits the person sees, which can be of someone who has signed out since. */
  readonly shown: Effect.Effect<ServerProvider>;
}) {
  const client = yield* HttpClient.HttpClient;
  const account = yield* readClaudeResetAccount(input).pipe(Effect.mapError(refused));
  const { token, organization, member, email } = account;
  return {
    key: [organization, member].map((id) => encodeURIComponent(id.toLowerCase())).join("_"),
    email: email || undefined,
    workspaceId: organization,
    resets: Effect.map(input.shown, ({ auth, usageLimits, version }) =>
      version &&
      auth.workspaceId === organization &&
      (auth.email ?? "").toLowerCase() === email.toLowerCase()
        ? {
            next: usageLimits?.resetCredits?.nextCreditId,
            list: readClaudeResetGrants(token, version).pipe(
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
    ),
  } satisfies ResetAccount;
});
