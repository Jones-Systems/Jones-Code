import {
  ProviderDriverKind,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { sortUsageWindows } from "@t3tools/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import {
  antigravityUsageFingerprint,
  type AntigravityUsageIdentityScope,
} from "../jones/provider/antigravityUsageIdentity.ts";
import {
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const PROBE_TIMEOUT_MS = 30_000;
const STATUS_TIMEOUT_MS = 5_000;

const UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh provider status to retry.";

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
});

const UsageOutput = Schema.Struct({
  status: Schema.String,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          buckets: Schema.optional(Schema.Array(UsageBucket)),
        }),
      ),
    }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));
const decodeTokenEmail = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id_token_email: Schema.optional(Schema.String) })),
);

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "Session", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

/** Maps `agy usage --json` output; groups such as Gemini and Claude/GPT are metered apart. */
function antigravityUsageOutputToLimits(
  stdout: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  const decoded = decodeUsageOutput(stdout.trim());
  if (Option.isNone(decoded) || decoded.value.status !== "SUCCESS") {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of decoded.value.command.data.groups) {
    const name = group.name?.trim().replace(/^(gemini|claude and gpt)\s+models$/i, "$1");
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      const family =
        name ||
        (bucket.id.startsWith("gemini-")
          ? "Gemini"
          : bucket.id.startsWith("3p-")
            ? "Claude and GPT"
            : "Antigravity");
      const reset = DateTime.make(bucket.reset_time ?? "");
      // An untouched bucket reports the Unix epoch: its window has not started.
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      windows.push({
        id: bucket.id,
        kind: window?.kind ?? "other",
        label:
          window && family.toLowerCase() === "gemini"
            ? window.label
            : `${family} ${window?.kind ?? (bucket.name?.trim() || "quota")}`,
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(resetsAt ? { resetsAt } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return windows.length > 0
    ? { checkedAt, windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows) }
    : makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Antigravity did not return usable quota information.",
      });
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly auth: AntigravityUsageIdentityScope;
  readonly environment: NodeJS.ProcessEnv;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const caBundlePath = yield* resolveAntigravityCaBundle(
    yield* HostProcess.Platform,
    input.environment,
  );
  const tokenPath = path.join(input.profileDirectory, "antigravity-acp", "antigravity-oauth-token");
  const usageHome = path.join(input.profileDirectory, "usage-home");
  const usageTokenPath = (home: string) =>
    path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  const clear = fs.remove(usageTokenPath(usageHome), { force: true }).pipe(Effect.ignore);

  let cliEmail: string | undefined;
  const run = Effect.fn("AntigravityUsage.run")(function* (
    executablePath: string,
    env: NodeJS.ProcessEnv,
    args: readonly string[],
  ) {
    const resolved = yield* resolveSpawnCommand(executablePath, args, { env });
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        cwd: usageHome,
        env,
        extendEnv: false,
        shell: resolved.shell,
        stdin: "ignore",
      }),
    );
    return yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
  });

  const read = Effect.gen(function* () {
    const started = yield* DateTime.now;
    const checkedAt = DateTime.formatIso(started);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    const hasToken = yield* fs.exists(tokenPath);
    if (!hasToken) {
      yield* fs.remove(usageTokenPath, { force: true });
      // Personal sign-ins only: for Gemini Enterprise, agy reports buckets that ignore the shared quota pool.
      if (input.authMethod !== "oauth-personal") {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: SIGN_IN_MESSAGE,
        });
      }
    }
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    yield* fs.makeDirectory(path.dirname(usageTokenPath), { recursive: true, mode: 0o700 });
    if (hasToken) {
      cliEmail = undefined;
      // Copy each time so the read follows the instance's current sign-in, not an older account.
      yield* fs.copyFile(tokenPath, usageTokenPath);
      yield* fs.chmod(usageTokenPath, 0o600);
    }
    // No token file means the CLI keeps the sign-in itself (the 1.5 CLI prefers an unlocked macOS
    // Keychain), so it reads from the real home. A signed-out CLI answers "Please sign in".
    const env = antigravityUsageEnvironment(
      input.environment,
      hasToken ? usageHome : undefined,
      caBundlePath,
    );
    // Status verifies the login online. Keep it off the session and health check paths.
    const statusEmail = run(executable.executablePath, env, ["login", "--status"]).pipe(
      Effect.scoped,
      Effect.timeout(STATUS_TIMEOUT_MS),
      Effect.map(([status, , code]) =>
        Number(code) === 0
          ? /^Signed in as ([^\s@]+@[^\s@]+) \(Google OAuth\)\.$/u.exec(status.text.trim())?.[1]
          : undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );
    const before = hasToken ? undefined : yield* statusEmail;
    const [stdout, stderr, exitCode] = yield* run(executable.executablePath, env, [
      "usage",
      "--json",
    ]);
    if (Number(exitCode) === 0) {
      const limits = antigravityUsageOutputToLimits(stdout.text, checkedAt);
      if (hasToken || !limits.windows.length) return limits;

      // A shared Keychain login can change outside T3 during the quota read. Only merge
      // windows when both checks agree, and never let the last check time out the quota.
      const elapsed = DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(started);
      cliEmail =
        before && elapsed + STATUS_TIMEOUT_MS < PROBE_TIMEOUT_MS && (yield* statusEmail) === before
          ? before
          : undefined;
      return { ...limits, cliEmail };
    }
    if (/please sign in/i.test(stderr.text)) {
      cliEmail = undefined;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    if (Number(exitCode) === 0) return antigravityUsageOutputToLimits(stdout.text, checkedAt);
    // An unversioned custom or PATH executable has no known version until it rejects the subcommand.
    if (/unexpected argument "usage"/.test(stderr.text)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    return yield* Effect.logWarning("Antigravity usage read failed.", {
      exitCode: Number(exitCode),
    }).pipe(
      Effect.as(
        makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message: FAILED_MESSAGE }),
      ),
    );
  });

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const signInRequired = makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: SIGN_IN_MESSAGE,
    });
    const failed = makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
    if (input.auth.authMethod !== "oauth-personal" && input.auth.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    yield* clear;
    const hasToken = yield* fs.exists(tokenPath);
    // Personal sign-ins only: for Gemini Enterprise, agy reports buckets that ignore the shared quota pool.
    if (!hasToken && input.auth.authMethod !== "oauth-personal") return signInRequired;
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    yield* fs.makeDirectory(usageHome, { recursive: true, mode: 0o700 });
    // No token file means the CLI keeps the sign-in itself (the 1.5 CLI prefers an unlocked macOS
    // Keychain), so it reads from the real home. A signed-out CLI answers "Please sign in". The
    // app cannot see that credential, so the read carries no credential fingerprint.
    if (!hasToken) {
      return yield* runUsage(executable.executablePath, undefined, checkedAt).pipe(
        Effect.orElseSucceed(() => failed),
      );
    }
    // Each CLI gets a private copy that it may refresh without changing the account sampled by another probe.
    const home = yield* fs.makeTempDirectoryScoped({ directory: usageHome, prefix: "probe-" });
    const copyPath = usageTokenPath(home);
    yield* fs.makeDirectory(path.dirname(copyPath), { recursive: true, mode: 0o700 });
    yield* fs.copyFile(tokenPath, copyPath);
    yield* fs.chmod(copyPath, 0o600);
    const snapshot = yield* fs.readFileString(copyPath);
    const credentialFingerprint = yield* antigravityUsageFingerprint(snapshot, input.auth);
    const limits = yield* runUsage(executable.executablePath, home, checkedAt).pipe(
      Effect.orElseSucceed(() => failed),
    );
    if (limits.unavailable?.reason === "unsupported") return limits;

    // A sign-in may also change outside the app. A renewal of the same verified account is safe.
    if (!(yield* fs.exists(tokenPath))) return signInRequired;
    const current = yield* fs.readFileString(tokenPath);
    if (
      current !== snapshot &&
      (!credentialFingerprint ||
        credentialFingerprint !== (yield* antigravityUsageFingerprint(current, input.auth)))
    ) {
      return failed;
    }
    return credentialFingerprint ? { ...limits, credentialFingerprint } : limits;
  });

  return {
    probe: read.pipe(
      Effect.scoped,
      Effect.timeout(PROBE_TIMEOUT_MS),
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) =>
          makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(now),
            reason: "probeFailed",
            message: FAILED_MESSAGE,
          }),
        ),
      ),
      Effect.provideService(Digest.Digest, digest),
    ),
    // Only the address is decoded. It names the account and tells a switched sign-in apart;
    // usage limits still group by credential fingerprint.
    accountEmail:
      input.auth.authMethod === "oauth-personal" || input.auth.authMethod === "oauth-business"
        ? fs.readFileString(tokenPath).pipe(
            Effect.map(
              (text) =>
                Option.getOrUndefined(decodeTokenEmail(text))?.id_token_email?.trim() || undefined,
            ),
            Effect.orElseSucceed((error) =>
              error.reason._tag === "NotFound" ? cliEmail : undefined,
            ),
          )
        : Effect.undefined,
    // Sign-out removes the copied credential with the instance's own.
    clear: Effect.gen(function* () {
      cliEmail = undefined;
      yield* fs.remove(usageTokenPath, { force: true }).pipe(Effect.ignore);
    }),
  };
});
