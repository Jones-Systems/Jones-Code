import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type { AccountKey } from "@t3tools/contracts/jones/accountRouting";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { classifyClaudeEvaluatorLaunchArgs } from "../../textGeneration/jones/claudeEvaluatorLaunch.ts";
import type { JonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { NO_ACCOUNT_LINKS, relink, savedKeys } from "./accountLinks.ts";
import { claudeFleetLauncherAlias } from "./claudeFleetIdentity.ts";
import type { ReportedBilling } from "./policy.ts";

const ENABLED_READING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Claude can take minutes to start and name its account.
const VERIFY_TIMEOUT = "6 minutes";
// A failed check waits 30 seconds, then twice as long each time.
const VERIFY_RETRY_MS = 30_000;
const VERIFY_RETRY_MAX_MS = 15 * 60_000;

type OverageDisabledReason = NonNullable<SDKRateLimitInfo["overageDisabledReason"]>;

// Every reason in the installed SDK type. One it adds later fails to compile here, and one a
// newer Claude Code sends is unknown.
const DISABLED_REASONS: Readonly<Record<OverageDisabledReason, "off" | "limited" | undefined>> = {
  overage_not_provisioned: "off",
  org_level_disabled: "off",
  org_service_level_disabled: "off",
  seat_tier_level_disabled: "off",
  member_level_disabled: "off",
  // Extra usage is on, but its credits or spend cap stop it for now.
  out_of_credits: "limited",
  org_level_disabled_until: "limited",
  seat_tier_zero_credit_limit: "limited",
  group_zero_credit_limit: "limited",
  member_zero_credit_limit: "limited",
  no_limits_configured: undefined,
  fetch_error: undefined,
  unknown: undefined,
};

/** What a turn's rate limit event says about paid extra usage. Undefined says nothing. */
export function claudeReportedBilling(info: SDKRateLimitInfo): ReportedBilling | undefined {
  if (
    info.overageStatus === "allowed" ||
    info.overageStatus === "allowed_warning" ||
    info.isUsingOverage === true ||
    info.overageInUse === true
  )
    return "on";
  const reason = info.overageDisabledReason;
  if (info.overageStatus !== "rejected" || reason === undefined) return undefined;
  const reported = Object.hasOwn(DISABLED_REASONS, reason) ? DISABLED_REASONS[reason] : undefined;
  return reported === "off" && info.overageEnabled === true ? undefined : reported;
}

export interface ClaudeBillingReading {
  readonly accountKey: AccountKey;
  readonly state: ReportedBilling;
  readonly observedAt: number;
}

export type ReportedBillingByAccount = ReadonlyMap<AccountKey, ClaudeBillingReading>;

/** Whether a reading saved under one of an account's keys replaces one saved under another. */
function supersedes(row: ClaudeBillingReading, other: ClaudeBillingReading, now: number) {
  // A row dated after now predates a clock correction, so any other row replaces it.
  if (row.observedAt > now !== other.observedAt > now) return other.observedAt > now;
  return row.observedAt === other.observedAt
    ? row.state !== "off"
    : row.observedAt > other.observedAt;
}

/** The latest reading for each account on this server. Without the Jones table nothing is saved. */
export function makeClaudeBillingStore(sql: SqlClient.SqlClient, tables: JonesTablePresence) {
  const available = tables("jones_claude_billing_readings");

  /** An off reading stands until a newer one. The others lapse, so a stale one cannot block. */
  const read = Effect.fn("ClaudeBilling.read")(function* (now: number, links = NO_ACCOUNT_LINKS) {
    if (!(yield* available)) return new Map() as ReportedBillingByAccount;
    const rows = yield* sql<ClaudeBillingReading>`SELECT account_key AS accountKey, state,
      observed_at AS observedAt FROM jones_claude_billing_readings`;
    const latest = new Map<AccountKey, ClaudeBillingReading>();
    for (const row of relink(links, rows)) {
      const other = latest.get(row.accountKey);
      if (other === undefined || supersedes(row, other, now)) latest.set(row.accountKey, row);
    }
    return new Map(
      [...latest.values()]
        .filter(
          ({ state, observedAt }) =>
            // Either side of now, so a clock set back cannot drop or extend a veto.
            state === "off" || Math.abs(now - observedAt) < ENABLED_READING_MAX_AGE_MS,
        )
        .map((reading) => [reading.accountKey, reading]),
    ) as ReportedBillingByAccount;
  });

  const record = Effect.fn("ClaudeBilling.record")(function* (reading: ClaudeBillingReading) {
    if (!(yield* available)) return;
    const now = yield* Clock.currentTimeMillis;
    // Sessions finish out of order. A row dated after now predates a clock correction.
    yield* sql`INSERT INTO jones_claude_billing_readings (account_key, state, observed_at)
      VALUES (${reading.accountKey}, ${reading.state}, ${reading.observedAt})
      ON CONFLICT(account_key) DO UPDATE SET state = excluded.state,
        observed_at = excluded.observed_at
      WHERE observed_at < excluded.observed_at OR observed_at > ${now}
        OR (observed_at = excluded.observed_at AND excluded.state <> 'off')`;
  });

  /** Forgets a report that a newer live check contradicts. A report saved since then stays. */
  const clear = Effect.fn("ClaudeBilling.clear")(function* (
    { accountKey, state, observedAt }: ClaudeBillingReading,
    links = NO_ACCOUNT_LINKS,
  ) {
    if (!(yield* available)) return;
    // The account's earlier key can hold this report, or an older one that would resurface.
    yield* sql`DELETE FROM jones_claude_billing_readings
      WHERE ${sql.in("account_key", savedKeys(links, accountKey))}
        AND state = ${state} AND observed_at <= ${observedAt}`;
  });

  return { available, read, record, clear };
}

interface ProcessAccount {
  account: Effect.Effect<AccountKey | undefined>;
  failures: number;
  /** When an event may start another check. Infinity while one runs, and once one succeeds. */
  retryAt: number;
}

/**
 * Saves what each running Claude process reports about extra usage, under the account that process
 * was verified to use. `Process` is the adapter's record of one process.
 */
export function makeClaudeBillingLearner<Process extends object>(input: {
  readonly store: ReturnType<typeof makeClaudeBillingStore> | undefined;
  readonly usageAccess: Effect.Effect<boolean>;
  readonly settings: ClaudeSettings;
  /** The digest Auto already verified when it opened this process. */
  readonly openedAs: (process: Process) => AccountKey | undefined;
  /** Verifies the account a process signed in with, by the same rules Auto uses. */
  readonly verify: (process: Process) => Effect.Effect<AccountKey | undefined>;
}) {
  const { store, usageAccess, openedAs } = input;
  // Launch arguments can change the account. Auto refuses them, so a pinned process with them
  // stays unverified too.
  const launch = classifyClaudeEvaluatorLaunchArgs(input.settings);
  const verifiable = launch.qualified && launch.args.length === 0;
  // A fleet launcher's token is fixed when it starts. Any other Claude follows a later login.
  const followsLogin = claudeFleetLauncherAlias(input.settings.binaryPath) === undefined;
  const verify = (process: Process) =>
    input.verify(process).pipe(
      Effect.timeout(VERIFY_TIMEOUT),
      Effect.orElseSucceed(() => undefined),
    );
  const accounts = new WeakMap<Process, ProcessAccount>();
  const check = Effect.fnUntraced(function* (process: Process, bound: ProcessAccount) {
    bound.retryAt = Infinity;
    bound.account = yield* Effect.cached(
      verify(process).pipe(
        Effect.tap(
          Effect.fnUntraced(function* (account) {
            if (account !== undefined) return;
            const wait = Math.min(VERIFY_RETRY_MS * 2 ** bound.failures++, VERIFY_RETRY_MAX_MS);
            bound.retryAt = (yield* Clock.currentTimeMillis) + wait;
          }),
        ),
      ),
    );
  });

  /** Call once for each process that opens. Verification runs beside the turn, not before it. */
  const bind = Effect.fn("ClaudeBilling.bind")(function* (process: Process) {
    if (store === undefined || !verifiable) return;
    if (!(yield* store.available.pipe(Effect.orElseSucceed(() => false)))) return;
    const opened = openedAs(process);
    const bound = { account: Effect.succeed(opened), failures: 0, retryAt: Infinity };
    accounts.set(process, bound);
    if (opened !== undefined) return;
    yield* check(process, bound);
    yield* bound.account.pipe(Effect.forkDetach);
  });

  /** Call for every rate limit event, with or without an active turn. Never delays the caller. */
  const learn = Effect.fn("ClaudeBilling.learn")(
    function* (process: Process, info: SDKRateLimitInfo) {
      const state = claudeReportedBilling(info);
      const bound = accounts.get(process);
      if (store === undefined || state === undefined || bound === undefined) return;
      const observedAt = yield* Clock.currentTimeMillis;
      if (observedAt >= bound.retryAt) yield* check(process, bound);
      const accountKey = yield* bound.account;
      if (accountKey === undefined) return;
      if (followsLogin && (yield* verify(process)) !== accountKey) return;
      if (!(yield* usageAccess)) return;
      yield* store.record({ accountKey, state, observedAt });
    },
    Effect.catch(() => Effect.logWarning("Could not save Claude's extra usage state.")),
    Effect.forkDetach({ startImmediately: true }),
  );

  return { bind, learn };
}
