/**
 * The Codex account whose banked resets `resetClaims.ts` can use.
 *
 * Codex hands the request ID to OpenAI and documents that repeating it can't use a second reset
 * (`alreadyRedeemed`). It doesn't say for how long, so each request also names its reset, which
 * can only be used once.
 */
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import * as Effect from "effect/Effect";
import type { CodexAppServerError } from "effect-codex-app-server/errors";

import { withCodexAppServerClient } from "../../../provider/CodexProvider.ts";
import { accountIdentityDigest } from "../../accountRouting/accountBinding.ts";
import { refuse, type ResetAccount, type ResetClaims } from "../resetClaims.ts";

const TIMEOUT = "20 seconds";
/** The screen has one button for all Codex resets, and it doesn't name one. */
const KIND = "codex";

/**
 * Codex answers -32600 only before it asks OpenAI. Its other errors, and an answer that can't be
 * read here, say nothing about whether the reset was used.
 */
const wasNeverAsked = (error: CodexAppServerError | { readonly _tag: "TimeoutError" }) =>
  error._tag === "CodexAppServerRequestError" &&
  error.operation === "receive-response" &&
  error.code === -32600;

// One workspace can hold several people, each with their own resets.
const recordKey = (workspaceId: string, email: string | undefined) =>
  accountIdentityDigest(
    "codex-reset",
    [workspaceId, email ?? ""].map(encodeURIComponent).join("_"),
  );

interface CheckedAccount {
  readonly auth?:
    | { readonly workspaceId?: string | undefined; readonly email?: string | undefined }
    | undefined;
  readonly usageLimits?: ServerProviderUsageLimits | undefined;
}

/** Adds an unconfirmed reset to the limits that were just read, when it is known whose they are. */
export const showCodexReset = (show: ResetClaims["show"], stateDir: string) =>
  Effect.fnUntraced(function* <
    Checked extends CheckedAccount | ServerProviderUsageLimits | undefined,
  >(
    checked: Checked,
  ): Effect.fn.Return<Checked, never, Effect.Services<ReturnType<ResetClaims["show"]>>> {
    const { auth, usageLimits }: CheckedAccount =
      checked && "windows" in checked ? {} : (checked ?? {});
    if (!auth?.workspaceId || !usageLimits) return checked;
    const key = recordKey(auth.workspaceId, auth.email);
    const resetCredits = yield* show(
      { provider: "Codex", stateDir, account: Effect.succeed({ key }) },
      usageLimits.resetCredits,
    );
    return resetCredits ? { ...checked, usageLimits: { ...usageLimits, resetCredits } } : checked;
  });

/** One Codex process reads the account and uses its reset: a running Codex never changes account. */
export const codexResetAccount = Effect.fn("codexResetAccount")(function* (
  launch: Omit<Parameters<typeof withCodexAppServerClient>[0], "cwd">,
) {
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
    .map(({ id, title }) => ({ id, kind: KIND, label: title?.trim() || "Full reset", left: 1 }));
  return {
    key: recordKey(workspaceId, email),
    resetsFor: ({ auth }) =>
      auth.workspaceId === workspaceId && auth.email === email
        ? {
            onlyKind: KIND,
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
                  // The first request went through, so this is the reset the person asked for.
                  Effect.map(({ outcome }) =>
                    isRetry && outcome === "alreadyRedeemed" ? "reset" : outcome,
                  ),
                  Effect.mapError((error) =>
                    wasNeverAsked(error)
                      ? refuse("Codex refused the reset, so nothing was used now.", error)
                      : error,
                  ),
                ),
          }
        : undefined,
  } satisfies ResetAccount;
});
