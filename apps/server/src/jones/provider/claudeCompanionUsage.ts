import type { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ClaudeCapabilitiesProbe } from "../../provider/ClaudeProvider.ts";
import { resolveClaudeAccountFiles } from "../../provider/Drivers/ClaudeHome.ts";
import {
  hasCompanion,
  readClaudeCompanion,
  verifyClaudeAccount,
} from "../accountRouting/claudeEvidence.ts";
import { claudeFleetLauncherAlias } from "../accountRouting/claudeFleetIdentity.ts";
import { claudeUsesApiKey, type ClaudeCompanionUsage } from "./claudeUsageProbe.ts";

type ReadServices = ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path;

const READ_INTERVAL_MS = Duration.toMillis(Duration.minutes(5));

const SIGN_IN_WITHOUT_USAGE = {
  reason: "unsupported",
  message: "Usage isn't available from this sign-in.",
} as const;
const COMPANION_UNVERIFIED = {
  reason: "unsupported",
  message: "This account's usage sign-in couldn't be verified. It may be signed out.",
} as const;

/** Whether a Claude account stands behind a sign-in that reports no limits, as with a setup token. */
function hasClaudeAccount(capabilities: ClaudeCapabilitiesProbe, binaryPath: string): boolean {
  if (
    claudeUsesApiKey(capabilities) ||
    (capabilities.apiProvider !== undefined && capabilities.apiProvider !== "firstParty")
  )
    return false;
  const plan = capabilities.subscriptionType?.toLowerCase().replace(/[\s_-]+/g, "");
  if (plan) return plan !== "free" && plan !== "claudefreesubscription";
  const token = capabilities.tokenSource?.toLowerCase().replace(/[.\s_-]+/g, "");
  return (
    token === "oauthtoken" ||
    token === "claudecodeoauthtoken" ||
    claudeFleetLauncherAlias(binaryPath) !== undefined
  );
}

/**
 * Fleet launchers run on setup tokens, which cannot read plan usage. Read it through the account's
 * usage companion instead. The account is verified on every call; the companion itself is launched
 * at most once per interval, whatever it answers.
 */
export const makeClaudeCompanionUsage = Effect.fn("makeClaudeCompanionUsage")(function* (input: {
  readonly settings: ClaudeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly configDir: string;
  readonly usageAccess: Effect.Effect<boolean>;
}) {
  const { usageAccess } = input;
  const { binaryPath } = input.settings;
  // The full check and the usage refresh run side by side and share one read.
  const semaphore = yield* Semaphore.make(1);
  let last:
    | { readonly key: string; readonly result: ClaudeCompanionUsage; readonly expiresAt: number }
    | undefined;

  const readCompanion = Effect.fnUntraced(function* (capabilities: ClaudeCapabilitiesProbe) {
    if (!claudeFleetLauncherAlias(binaryPath) || !(yield* usageAccess)) return undefined;
    const launch = { ...input, ...(yield* resolveClaudeAccountFiles(input)) };
    const account = yield* verifyClaudeAccount({
      ...launch,
      binaryPath,
      account: capabilities,
      discoverCompanion: true,
    });
    // A busy host says nothing about this sign-in, so the next refresh tries again.
    if (account === "timeout") return { unavailable: { reason: "probeFailed" } } as const;
    if (!hasCompanion(account)) return undefined;
    const { identity, companionBinary } = account;
    const key = `${identity}\0${companionBinary}`;
    if (last?.key === key && last.expiresAt > (yield* Clock.currentTimeMillis)) return last.result;
    const companion = yield* readClaudeCompanion(launch, account, usageAccess);
    // Revoked access also reads as unverified, so it must not be remembered.
    if (!(yield* usageAccess)) return undefined;
    const result: ClaudeCompanionUsage =
      companion === "unverified"
        ? { usageScope: null, unavailable: COMPANION_UNVERIFIED }
        : companion?.usage && companion.usageCheckedAt
          ? companion.usage.rate_limits_available
            ? {
                usageScope: identity,
                usage: companion.usage,
                usageCheckedAt: companion.usageCheckedAt,
              }
            : { unavailable: SIGN_IN_WITHOUT_USAGE }
          : // The scope lets the last good bars for this account survive one failed read.
            { usageScope: identity, unavailable: { reason: "probeFailed" } };
    last = { key, result, expiresAt: (yield* Clock.currentTimeMillis) + READ_INTERVAL_MS };
    return result;
  }, semaphore.withPermits(1));

  return Effect.fn("ClaudeCompanionUsage.read")(function* (
    capabilities: ClaudeCapabilitiesProbe,
  ): Effect.fn.Return<ClaudeCompanionUsage | undefined, never, ReadServices> {
    if (capabilities.usage?.rate_limits_available !== false || capabilities.usage.rate_limits)
      return undefined;
    const companion = yield* readCompanion(capabilities);
    if (companion) return companion;
    return hasClaudeAccount(capabilities, binaryPath)
      ? { unavailable: SIGN_IN_WITHOUT_USAGE }
      : undefined;
  });
});
