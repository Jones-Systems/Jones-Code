import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PauseDecision,
  PauseReading,
  PauseRecord,
  PauseRule,
} from "@t3tools/contracts/jones/usagePause";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  accountKeyResolver,
  instanceHubs,
  planUsageWindows,
  windowLimitsModel,
} from "@t3tools/shared/usageLimits";
import { accountIdentityDigest } from "../accountRouting/accountBinding.ts";

type Provider = Pick<
  ServerProvider,
  "enabled" | "driver" | "instanceId" | "usageLimits" | "displayName" | "auth"
>;
export interface Inventory {
  readings: readonly PauseReading[];
  bindings: readonly { instanceId: ProviderInstanceId; driver: Provider["driver"] }[];
}

// A failed probe can still carry bars from the previous success. Never spend those twice.
function sample(driver: string, limits?: ServerProviderUsageLimits) {
  const checked = Date.parse(limits?.checkedAt ?? "") || 0;
  const missing = { left: null, reset: null, checked };
  if (!limits || limits.unavailable || limits.needsUsageAccess || limits.resetCredits?.unconfirmed)
    return missing;
  const windows = planUsageWindows(driver, limits.windows).filter(
    (w) => !w.modelIds?.length && windowLimitsModel(w, null),
  );
  const session = windows.find((w) => w.kind === "session");
  const weekly = windows.find((w) => w.kind === "weekly" && !w.overageAllowed);
  const window = weekly && weekly.usedPercent >= 100 ? weekly : session;
  if (!window) return missing;
  return {
    left: 100 - window.usedPercent,
    reset: Date.parse(window.resetsAt ?? "") || null,
    checked,
  };
}

export function inventory(
  here: EnvironmentId,
  providers: readonly ServerProvider[],
  sources: readonly UsageLimitSourceSnapshot[],
): Inventory {
  const native = (p: Provider) => ({
    driver: p.driver,
    email: p.auth.email ?? p.usageLimits?.resetCredits?.unconfirmed?.email,
    workspaceId: p.auth.workspaceId ?? p.usageLimits?.resetCredits?.unconfirmed?.workspaceId,
    usageLimits: p.usageLimits,
  });
  const enabled = providers.filter((p) => p.enabled);
  const resolve = accountKeyResolver([
    ...enabled.map(native),
    ...sources.flatMap((s) => s.accounts),
  ]);
  const readings: PauseReading[] = [];
  for (const source of sources) {
    const accounts = source.accounts.map((a) => ({
      key: accountIdentityDigest(
        a.driver,
        resolve(a) ?? JSON.stringify([source.endpoint ?? source.origin ?? here, source.id, a.id]),
      ),
      driver: a.driver,
      label: a.email ?? a.id,
      ...sample(a.driver, source.error ? undefined : a.usageLimits),
    }));
    readings.push(...accounts);
  }
  const bindings = enabled.map((p) => {
    const routed = instanceHubs(p, sources);
    if (
      !routed.some((source) => source.accounts.some((a) => a.driver === p.driver)) ||
      p.usageLimits ||
      routed.some((source) => source.error || source.unreadProviders?.length)
    ) {
      const key = accountIdentityDigest(
        p.driver,
        resolve(native(p)) ?? JSON.stringify([here, p.instanceId]),
      );
      readings.push({
        key,
        driver: p.driver,
        label: p.displayName ?? p.auth.email ?? p.instanceId,
        ...sample(p.driver, p.usageLimits),
      });
    }
    return { instanceId: p.instanceId, driver: p.driver };
  });
  return { readings, bindings };
}

export function staleKey(readings: readonly PauseReading[], now: number) {
  return readings
    .filter(
      (r) => r.checked > 0 && (now - r.checked > 600_000 || (r.reset !== null && r.reset <= now)),
    )
    .map((r) => r.key + ":" + r.checked)
    .sort()
    .join(",");
}

export function latest(readings: readonly PauseReading[], now: number) {
  const byKey = new Map<string, PauseReading>();
  for (const reading of readings) {
    const known = byKey.get(reading.key);
    const valid =
      reading.checked > 0 &&
      reading.checked <= now + 30_000 &&
      reading.checked >= now - 600_000 &&
      (reading.reset === null || reading.reset > now);
    const next = valid ? reading : { ...reading, left: null };
    if (
      !known ||
      (known.left === null && next.left !== null) ||
      ((known.left === null) === (next.left === null) && next.checked > known.checked)
    )
      byKey.set(reading.key, next);
  }
  return [...byKey.values()];
}

export function decide(
  rule: PauseRule,
  readings: readonly PauseReading[],
  now: number,
): PauseDecision {
  const values = readings.flatMap((r) => (r.left === null ? [] : [r.left]));
  const total = values.length
    ? Math.round(values.reduce((a, b) => a + b, 0) * 1_000_000) / 1_000_000
    : null;
  const partial = values.length !== readings.length;
  const reason =
    total === null
      ? "unknown"
      : !partial
        ? total <= rule.floor
          ? "combined"
          : "clear"
        : rule.fallback !== null
          ? Math.min(...values) < rule.fallback
            ? "fallback"
            : "clear"
          : total <= rule.floor
            ? "incomplete"
            : "clear";
  return { at: now, reason, total, readings };
}

export function evaluate(
  origin: EnvironmentId,
  rule: PauseRule,
  input: Inventory,
  now: number,
  previous?: PauseRecord,
  remote?: PauseDecision,
): PauseRecord {
  const readings = latest(
    input.readings.filter((r) => r.driver === rule.driver),
    now,
  );
  for (const key of new Set([
    ...rule.expected,
    ...(previous?.decision.readings.map((r) => r.key) ?? []),
  ])) {
    if (!readings.some((r) => r.key === key))
      readings.push({
        key,
        driver: rule.driver,
        label: previous?.decision.readings.find((r) => r.key === key)?.label ?? "Missing account",
        left: null,
        reset: null,
        checked: 0,
      });
  }
  const observed = decide(rule, readings, now);
  const decision =
    previous &&
    JSON.stringify(previous.decision.readings) === JSON.stringify(readings) &&
    previous.decision.reason === observed.reason
      ? previous.decision
      : observed;
  // A peer can supply a witnessed trigger. Never use its old samples as a current reading.
  const fired = decision.reason === "clear" || decision.reason === "unknown" ? null : decision;
  const witness =
    remote && remote.reason !== "clear" && remote.reason !== "unknown" ? remote : null;
  const prior = previous?.trigger;
  const trigger =
    rule.mode === "preview"
      ? null
      : rule.mode === "off"
        ? (prior ?? null)
        : prior && prior.reason !== "incomplete"
          ? prior
          : ([fired, witness].find((d) => d && d.reason !== "incomplete") ??
            prior ??
            fired ??
            witness);
  const instances = input.bindings.filter((b) => b.driver === rule.driver).map((b) => b.instanceId);
  const preview = rule.mode === "preview" ? (previous?.preview ?? fired) : null;
  return {
    origin,
    rule,
    trigger,
    decision,
    ...(preview ? { preview } : {}),
    instances,
    entries: previous?.entries ?? [],
  };
}
