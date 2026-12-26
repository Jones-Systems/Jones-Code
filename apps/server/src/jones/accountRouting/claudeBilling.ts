import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type { AccountKey } from "@t3tools/contracts/jones/accountRouting";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { classifyClaudeEvaluatorLaunchArgs } from "../../textGeneration/jones/claudeEvaluatorLaunch.ts";
import type { JonesTablePresence } from "../persistence/JonesTablePresence.ts";
import {
  earlierKeys,
  isShared,
  mayBeSameAccount,
  NO_ACCOUNT_LINKS,
  type AccountLinks,
} from "./accountLinks.ts";
import { claudeFleetLauncherAlias } from "./claudeFleetIdentity.ts";
import type { ObservedPaidSafety, ReportedBilling } from "./policy.ts";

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

/** What counts for each account now, by the key that account can prove. */
export type ReportedBillingByAccount = ReadonlyMap<AccountKey, ClaudeBillingReading>;

/** A live check, under the key its launcher can prove. */
export interface LiveBilling {
  readonly accountKey: AccountKey;
  readonly safety: ObservedPaidSafety;
}

/**
 * When a live check last found extra usage off for each account, unless a launcher that may be on
 * the same account still finds it on. A live off can also mean out of credits, so it answers an
 * "on" and never stands in for an "off".
 */
export function billingAnswers(
  links: AccountLinks,
  live: ReadonlyArray<LiveBilling>,
): ReadonlyMap<AccountKey, number> {
  const answers = new Map<AccountKey, number>();
  for (const { accountKey, safety } of live) {
    if (safety.offAt === undefined) continue;
    if (
      live.some(
        (other) =>
          other.safety.status === "on" && mayBeSameAccount(links, other.accountKey, accountKey),
      )
    )
      continue;
    answers.set(accountKey, Math.max(safety.offAt, answers.get(accountKey) ?? -Infinity));
  }
  return answers;
}

/**
 * A live check without its time, for a launcher that only a fleet receipt names. The receipt
 * cannot say which organization the check was about, so it must not answer anyone's "on".
 */
export function withoutAnswer({ offAt: _, ...safety }: ObservedPaidSafety): ObservedPaidSafety {
  return safety;
}

const PAID_SUFFIX = ":paid";

/**
 * Where the newest "on" or "limited" for a key stays after an "off" replaces it. Two accounts can
 * report under one receipt's key, and the server may learn that only after it saved both reports.
 */
const paidKey = (key: AccountKey): AccountKey => `${key}${PAID_SUFFIX}`;

const SEVERITY: Readonly<Record<ReportedBilling, number>> = { off: 0, limited: 1, on: 2 };

/** Whether an account's own reading replaces one that a launcher with only a receipt saved. */
function supersedes(own: ClaudeBillingReading, other: ClaudeBillingReading, now: number) {
  // A row dated after now predates a clock correction, so any other row replaces it.
  if (own.observedAt > now !== other.observedAt > now) return other.observedAt > now;
  return own.observedAt > other.observedAt;
}

/**
 * The reading that counts for one account. An "off" speaks only for the key it was saved under.
 * An "on" or "limited" also speaks for each account that key may name: a receipt's key names an
 * email, which can belong to several organizations. Only an account that proves its own full key
 * can answer what was saved under its receipt.
 */
function countedReading(
  key: AccountKey,
  rows: ReadonlyMap<AccountKey, ClaudeBillingReading>,
  links: AccountLinks,
  answers: ReadonlyMap<AccountKey, number>,
  now: number,
) {
  const own = rows.get(key);
  const answered = ({ state, observedAt }: ClaudeBillingReading, by: AccountKey) =>
    state === "on" && (answers.get(by) ?? -Infinity) > observedAt;
  const related = (keys: ReadonlyArray<AccountKey>) =>
    keys.flatMap((other) => {
      const row = other === key ? undefined : rows.get(other);
      return row === undefined || row.state === "off" ? [] : [row];
    });
  const counted = [
    ...(own === undefined || answered(own, key) ? [] : [own]),
    // Only a receipt names this launcher, so it may be on any account the receipt leads to.
    ...related(links.get(key) ?? []).filter((row) => !answered(row, row.accountKey)),
    ...related(earlierKeys(links, key)).filter(
      (row) => !answered(row, key) && !(own && supersedes(own, row, now)),
    ),
  ];
  return counted.toSorted(
    (a, b) => SEVERITY[b.state] - SEVERITY[a.state] || b.observedAt - a.observedAt,
  )[0];
}

/** The latest reading for each account on this server. Without the Jones table nothing is saved. */
export function makeClaudeBillingStore(sql: SqlClient.SqlClient, tables: JonesTablePresence) {
  const available = tables("jones_claude_billing_readings");
  const linksAvailable = tables("jones_claude_account_links");

  /** An off reading stands until a newer one. The others lapse, so a stale one cannot block. */
  const read = Effect.fn("ClaudeBilling.read")(function* (
    now: number,
    links = NO_ACCOUNT_LINKS,
    answers: ReturnType<typeof billingAnswers> = new Map(),
  ) {
    const reported = new Map<AccountKey, ClaudeBillingReading>();
    if (!(yield* available)) return reported as ReportedBillingByAccount;
    const saved = yield* sql<ClaudeBillingReading>`SELECT account_key AS accountKey, state,
      observed_at AS observedAt FROM jones_claude_billing_readings`;
    const current = new Map(
      saved.flatMap((row) =>
        // Either side of now, so a clock set back cannot drop or extend a veto.
        row.state === "off" || Math.abs(now - row.observedAt) < ENABLED_READING_MAX_AGE_MS
          ? [[row.accountKey, row]]
          : [],
      ),
    );
    const rows = new Map([...current].filter(([key]) => !key.endsWith(PAID_SUFFIX)));
    // An "off" under a shared key may be about only one of its accounts.
    for (const key of links.keys()) {
      const paid = isShared(links, key) ? current.get(paidKey(key)) : undefined;
      if (paid !== undefined) rows.set(key, { ...paid, accountKey: key });
    }
    const known = new Map(answers);
    if (links.size > 0 && (yield* linksAvailable)) {
      // A check dated after now predates a clock correction, so it answers nothing.
      const checks = yield* sql<{ accountKey: AccountKey; checkedOffAt: number }>`
        SELECT account_key AS accountKey, checked_off_at AS checkedOffAt
        FROM jones_claude_account_links WHERE checked_off_at <= ${now}`;
      for (const { accountKey, checkedOffAt } of checks)
        known.set(accountKey, Math.max(checkedOffAt, known.get(accountKey) ?? -Infinity));
    }
    for (const key of new Set([...rows.keys(), ...links.keys(), ...[...links.values()].flat()])) {
      const reading = countedReading(key, rows, links, known, now);
      if (reading !== undefined) reported.set(key, reading);
    }
    return reported as ReportedBillingByAccount;
  });

  const record = Effect.fn("ClaudeBilling.record")(function* ({
    accountKey,
    state,
    observedAt,
  }: ClaudeBillingReading) {
    if (!(yield* available)) return;
    const now = yield* Clock.currentTimeMillis;
    const row = { account_key: accountKey, state, observed_at: observedAt };
    const paid = { ...row, account_key: paidKey(accountKey) };
    // Sessions finish out of order. A row dated after now predates a clock correction.
    yield* sql`INSERT INTO jones_claude_billing_readings ${sql.insert(state === "off" ? [row] : [row, paid])}
      ON CONFLICT(account_key) DO UPDATE SET state = excluded.state,
        observed_at = excluded.observed_at
      WHERE observed_at < excluded.observed_at OR observed_at > ${now}
        OR (observed_at = excluded.observed_at AND excluded.state <> 'off')`;
    // Drop what a wrong clock dated ahead, or it would start to count once the clock gets there.
    yield* sql`DELETE FROM jones_claude_billing_readings WHERE account_key = ${paidKey(accountKey)}
      AND observed_at >= ${now + ENABLED_READING_MAX_AGE_MS}`;
    if (yield* linksAvailable)
      yield* sql`UPDATE jones_claude_account_links SET checked_off_at = NULL
        WHERE checked_off_at > ${now}`;
  });

  /** Keeps a live check's answer for the next launch. A report saved since the check stays. */
  const clear = Effect.fn("ClaudeBilling.clear")(function* (
    accountKey: AccountKey,
    checkedOffAt: number,
    links = NO_ACCOUNT_LINKS,
  ) {
    if (!(yield* available)) return;
    yield* sql`DELETE FROM jones_claude_billing_readings
      WHERE account_key = ${accountKey} AND state = 'on' AND observed_at < ${checkedOffAt}`;
    const earlier = earlierKeys(links, accountKey);
    if (earlier.length === 0 || !(yield* linksAvailable)) return;
    const now = yield* Clock.currentTimeMillis;
    // Another account can share the receipt, so its report stays. It no longer counts here.
    for (const receipt of earlier)
      yield* sql`INSERT INTO jones_claude_account_links (account_key, earlier_key, checked_off_at)
        SELECT ${accountKey}, ${receipt}, ${checkedOffAt} FROM jones_claude_billing_readings
        WHERE ${sql.in("account_key", [receipt, paidKey(receipt)])} AND state = 'on'
          AND observed_at < ${checkedOffAt}
        ON CONFLICT(account_key) DO UPDATE SET checked_off_at = excluded.checked_off_at
        WHERE checked_off_at IS NULL OR checked_off_at < excluded.checked_off_at
          OR checked_off_at > ${now}`;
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
