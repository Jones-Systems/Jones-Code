/**
 * The Codex account whose banked resets `resetClaims.ts` can use.
 *
 * Codex hands the request ID to OpenAI and documents that repeating it can't use a second reset
 * (`alreadyRedeemed`). It doesn't say for how long, so each request also names its reset, which
 * can only be used once.
 */
import type { ProviderConsumeResetCreditOutcome } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import type { CodexAppServerError } from "effect-codex-app-server/errors";

import { withCodexAppServerClient } from "../../../provider/CodexProvider.ts";
import { accountIdentityDigest } from "../../accountRouting/accountBinding.ts";
import { refuse, type ResetAccount } from "../resetClaims.ts";

const TIMEOUT = "20 seconds";
/** The screen has one button for all Codex resets, and it doesn't name one. */
export const CODEX_RESET = { kind: "codex", label: "Full reset" };

/**
 * Codex answers -32600 only before it asks OpenAI. Its other errors, and an answer that can't be
 * read here, say nothing about whether the reset was used.
 */
const wasNeverAsked = (error: CodexAppServerError | { readonly _tag: "TimeoutError" }) =>
  error._tag === "CodexAppServerRequestError" &&
  error.operation === "receive-response" &&
  error.code === -32600;

// One workspace can hold several people, each with their own resets.
export const codexRecordKey = (workspaceId: string, email: string | undefined) =>
  accountIdentityDigest(
    "codex-reset",
    [workspaceId, email?.toLowerCase() ?? ""].map(encodeURIComponent).join("_"),
  );

/** A retry that was "already redeemed" means that the first request used the reset it asked for. */
export const codexOutcome = (outcome: ProviderConsumeResetCreditOutcome, isRetry: boolean) =>
  isRetry && outcome === "alreadyRedeemed" ? "reset" : outcome;

/** One Codex process reads the account and uses its reset: a running Codex never changes account. */
export const codexResetAccount = Effect.fn("codexResetAccount")(function* ({
  shown,
  ...launch
}: Omit<Parameters<typeof withCodexAppServerClient>[0], "cwd"> & {
  /** The limits the person sees, which can be of someone who has signed out since. */
  readonly shown: Effect.Effect<ServerProvider>;
}) {
  const { client, account, limits } = yield* Effect.gen(function* () {
    const { client } = yield* withCodexAppServerClient({ ...launch, cwd: process.cwd() });
    const { account } = yield* client.request("account/read", {});
    return { client, account, limits: yield* client.request("account/rateLimits/read", null) };
  }).pipe(
    Effect.timeout(TIMEOUT),
    Effect.mapError((cause) =>
      refuse("Codex could not read this account's resets, so nothing was used now.", cause),
    ),
  );
  const workspaceId = limits.accountId?.trim();
  if (!workspaceId) {
    return yield* refuse(
      "Codex did not say which account is signed in, so nothing was used now. Update Codex and try again.",
    );
  }
  const email = (account?.type === "chatgpt" && account.email) || undefined;
  const { availableCount, credits } = limits.rateLimitResetCredits ?? {};
  const offered = (credits ?? (availableCount === 0 ? [] : undefined))
    ?.filter(({ status }) => status === "available")
    // The screen shows when the next one expires, so that one goes first.
    .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))
    .map(({ id, title }) => ({
      id,
      kind: CODEX_RESET.kind,
      label: title?.trim() || CODEX_RESET.label,
    }));
  return {
    key: codexRecordKey(workspaceId, email),
    email,
    workspaceId,
    resets: Effect.map(shown, ({ auth }) =>
      auth.workspaceId === workspaceId && auth.email === email
        ? {
            onlyKind: CODEX_RESET.kind,
            next: offered?.[0]?.id,
            list: offered
              ? Effect.succeed(offered)
              : refuse(
                  "Codex did not say which resets you have left, so nothing was used now. Try again soon.",
                ),
            use: ({ id, requestId, isRetry }) =>
              client
                .request("account/rateLimitResetCredit/consume", {
                  idempotencyKey: requestId,
                  creditId: id,
                })
                .pipe(
                  Effect.timeout(TIMEOUT),
                  Effect.map(({ outcome }) => codexOutcome(outcome, isRetry)),
                  Effect.mapError((error) =>
                    wasNeverAsked(error)
                      ? refuse("Codex refused the reset, so nothing was used now.", error)
                      : error,
                  ),
                ),
          }
        : undefined,
    ),
  } satisfies ResetAccount;
});
