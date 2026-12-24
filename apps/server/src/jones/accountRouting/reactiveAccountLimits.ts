import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { windowLimitsModel } from "@t3tools/shared/usageLimits";
import type { JonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { blockingReset, currentObservation } from "./policy.ts";
import type { RoutingCandidate } from "./routingPolicy.ts";

const UNKNOWN_RESET_COOLDOWN_MS = 5 * 60_000;

export interface ReactiveLimit {
  readonly family: ProviderDriverKind;
  readonly accountKey: string;
  readonly windowKey: string;
  readonly scope: "account" | "window" | "model";
  readonly observedAt: number;
  readonly resetsAt: number | null;
  readonly retryAt: number;
}

export function rejection(
  family: ProviderDriverKind,
  accountKey: string,
  resetsAt: number | null,
  observedAt: number,
  windowId?: string,
  model?: string,
): ReactiveLimit | undefined {
  if (
    resetsAt !== null &&
    (!Number.isFinite(resetsAt) || resetsAt <= observedAt || resetsAt >= 8.64e15)
  )
    return;
  const retryAt = resetsAt ?? observedAt + UNKNOWN_RESET_COOLDOWN_MS;
  const base = { family, accountKey, observedAt, resetsAt, retryAt };
  if (family === "codex") return { ...base, scope: "account", windowKey: "codex" };
  if (windowId === "five_hour" || windowId === "seven_day")
    return { ...base, scope: "account", windowKey: windowId };
  if (
    windowId &&
    /^seven_day_[a-z0-9_]+$/.test(windowId) &&
    windowId !== "seven_day_overage_included"
  )
    return { ...base, scope: "window", windowKey: windowId };
  if (model)
    return {
      ...base,
      scope: "model",
      windowKey: "model:" + model,
      retryAt: Math.min(retryAt, observedAt + UNKNOWN_RESET_COOLDOWN_MS),
      resetsAt:
        resetsAt !== null && retryAt <= observedAt + UNKNOWN_RESET_COOLDOWN_MS ? resetsAt : null,
    };
  return;
}

export function reconciledLimits(
  limits: readonly ReactiveLimit[],
  candidates: readonly RoutingCandidate[],
  now: number,
) {
  return limits.filter(
    (limit) =>
      limit.retryAt > now &&
      !candidates.some(
        ({ accountIdentityDigest, evidence }) =>
          accountIdentityDigest === limit.accountKey &&
          evidence &&
          evidence.observedAt > limit.observedAt &&
          currentObservation(evidence.observedAt, now) &&
          evidence.headroom?.includes(limit.windowKey),
      ),
  );
}

export function matchingLimit(
  limits: readonly ReactiveLimit[],
  candidate: Pick<RoutingCandidate, "accountIdentityDigest" | "allowanceKey">,
) {
  const resets = limits
    .filter(
      (row) =>
        row.accountKey === candidate.accountIdentityDigest &&
        (row.scope === "account" ||
          (row.scope === "model"
            ? row.windowKey === "model:" + candidate.allowanceKey
            : windowLimitsModel({ id: row.windowKey }, candidate.allowanceKey ?? null))),
    )
    .map((row) => row.resetsAt);
  return resets.length
    ? { status: "blocked" as const, resetsAt: blockingReset(resets) }
    : undefined;
}

// Standalone adapters and upstream-only test harnesses have no Jones database.
const transient = new Map<string, ReactiveLimit>();
const keyFor = (row: ReactiveLimit) => JSON.stringify([row.family, row.accountKey, row.windowKey]);
export function transientLimits(family: ProviderDriverKind, now: number) {
  return [...transient.values()].filter((row) => row.family === family && row.retryAt > now);
}
function remember(row: ReactiveLimit) {
  for (const [key, limit] of transient) if (limit.retryAt <= row.observedAt) transient.delete(key);
  const key = keyFor(row);
  const previous = transient.get(key);
  if (previous && previous.observedAt > row.observedAt) return;
  transient.set(
    key,
    previous &&
      (previous.retryAt > row.retryAt || (previous.resetsAt !== null && row.resetsAt === null))
      ? { ...previous, observedAt: row.observedAt }
      : row,
  );
}

export function reactiveAccountLimit(family: ProviderDriverKind, accountKey: string, now: number) {
  return matchingLimit(transientLimits(family, now), { accountIdentityDigest: accountKey });
}

export function makeReactiveLimitStore(sql: SqlClient.SqlClient, tables: JonesTablePresence) {
  const available = tables("jones_reactive_account_limits");
  const read = Effect.fn("ReactiveLimits.read")(function* (
    family: ProviderDriverKind,
    now: number,
  ) {
    if (!(yield* available)) return transientLimits(family, now);
    return yield* sql<ReactiveLimit>`SELECT family, account_key AS accountKey, window_key AS windowKey,
      scope, observed_at AS observedAt, resets_at AS resetsAt, retry_at AS retryAt
      FROM jones_reactive_account_limits WHERE family = ${family}`;
  });
  const record = Effect.fn("ReactiveLimits.record")(function* (row: ReactiveLimit) {
    if (!(yield* available)) return remember(row);
    // Keep the longer block and never replace a known active reset with a guess.
    // Advance observed_at even when retaining the previous deadline, so stale
    // probes cannot clear an account that has since rejected another turn.
    yield* sql`INSERT INTO jones_reactive_account_limits
      (family,account_key,window_key,scope,observed_at,resets_at,retry_at)
      VALUES (${row.family},${row.accountKey},${row.windowKey},${row.scope},${row.observedAt},${row.resetsAt},${row.retryAt})
      ON CONFLICT(family,account_key,window_key) DO UPDATE SET
        observed_at=excluded.observed_at,
        resets_at=CASE WHEN retry_at > excluded.retry_at
          OR (excluded.resets_at IS NULL AND resets_at > excluded.observed_at)
          THEN resets_at ELSE excluded.resets_at END,
        retry_at=CASE WHEN retry_at > excluded.retry_at
          OR (excluded.resets_at IS NULL AND resets_at > excluded.observed_at)
          THEN retry_at ELSE excluded.retry_at END
      WHERE observed_at <= excluded.observed_at`;
  });
  const clear = Effect.fn("ReactiveLimits.clear")(function* (row: ReactiveLimit) {
    if (!(yield* available)) {
      if (transient.get(keyFor(row)) === row) transient.delete(keyFor(row));
      return;
    }
    yield* sql`DELETE FROM jones_reactive_account_limits WHERE family=${row.family}
      AND account_key=${row.accountKey} AND window_key=${row.windowKey} AND observed_at=${row.observedAt}`;
  });
  return { read, record, clear };
}

export const recordReactiveAccountLimit = Effect.fn("ReactiveLimits.learn")(function* (
  store: ReturnType<typeof makeReactiveLimitStore> | undefined,
  row: ReactiveLimit | undefined,
) {
  if (!row) return;
  if (!store) return remember(row);
  yield* store
    .record(row)
    .pipe(Effect.catch(() => Effect.logWarning("Could not persist a reactive account limit.")));
});
