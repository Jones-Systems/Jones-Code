import { msg, type M } from "gt-i18n";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PauseDecision,
  PauseEntry,
  PauseRecord,
  PauseReport,
  PauseRule,
} from "@t3tools/contracts/jones/usagePause";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";

export const providerName = (driver: PauseRule["driver"]) =>
  PROVIDER_DISPLAY_NAMES[driver] ?? driver;
export const points = (value: number) => String(Math.round(value * 100) / 100);
export function summary(d: PauseDecision, rule: PauseRule, m: M) {
  const missing = d.readings.filter((r) => r.left === null).map((r) => r.label);
  if (d.total === null) return m(msg("No accounts could be read. No new pause was triggered."));
  const left = points(d.total);
  if (missing.length)
    return m(
      msg`${{ left }}% left on readable accounts. Couldn’t read ${{ accounts: missing.join(", ") }}.`,
    );
  const delta = d.total - rule.floor;
  const difference = points(Math.abs(delta));
  if (delta === 0) return m(msg`${{ left }}% left · limit reached`);
  return delta > 0
    ? m(msg`${{ left }}% left · ${{ difference }} points above the floor`)
    : m(msg`${{ left }}% left · ${{ difference }} points below the floor`);
}
export function pauseText(record: PauseRecord, m: M) {
  const { rule, trigger } = record;
  const provider = providerName(rule.driver);
  if (rule.mode === "off") return m(msg("Rule off"));
  if (!trigger) {
    if (rule.mode === "preview") {
      if (record.preview?.reason === "incomplete") return m(msg("Would have held new work"));
      return record.preview ? m(msg("Would have paused")) : m(msg("Preview only"));
    }
    return m(msg("Watching"));
  }
  if (trigger.reason === "incomplete") {
    const accounts = trigger.readings
      .filter((r) => r.left === null)
      .map((r) => r.label)
      .join(", ");
    return m(
      msg`${{ provider }} · Holding new work · couldn’t read ${{ accounts }}. Running work continues.`,
    );
  }
  if (trigger.reason === "fallback")
    return m(
      msg`${{ provider }} · Paused because a readable account fell below ${{ floor: rule.fallback ?? 0 }}% until you resume`,
    );
  return m(
    msg`${{ provider }} · Paused at ${{ left: points(trigger.total ?? 0) }}% left until you resume`,
  );
}
export function entryText(entry: PauseEntry, record: PauseRecord, now: number, m: M) {
  if (entry.releasedAt) return m(msg("Allowed to start"));
  switch (entry.state) {
    case "running":
      return entry.requested
        ? m(msg("Still running after interrupt"))
        : m(
            msg`Finishing · ${{ minutes: Math.max(0, Math.floor((now - (record.trigger?.at ?? now)) / 60000)) }} min`,
          );
    case "held":
      return m(msg("Held"));
    case "interrupted":
      return m(msg("Interrupted"));
    case "released":
      return m(msg("Allowed to start"));
    case "stopped":
      return m(msg("Stopped"));
    case "unverified":
      return m(msg("Unknown"));
  }
}
export function machinesFor(report: PauseReport, origin: EnvironmentId, rule: PauseRule) {
  const paused =
    rule.mode === "on" &&
    report.machines
      .find((m) => m.environmentId === report.here)
      ?.receipt?.records.some((r) => r.origin === origin && r.rule.id === rule.id && r.trigger);
  return report.machines.map((machine) => {
    const record = machine.receipt?.records.find(
      (r) =>
        r.origin === origin &&
        r.rule.id === rule.id &&
        r.rule.mode === rule.mode &&
        (!paused || !!r.trigger) &&
        r.rule.floor === rule.floor &&
        r.rule.fallback === rule.fallback,
    );
    return { ...machine, record };
  });
}
export function coverage(report: PauseReport, origin: EnvironmentId, rule: PauseRule, m: M) {
  const machines = machinesFor(report, origin, rule);
  const missing = machines.filter((machine) => !machine.record);
  const ready = machines.length - missing.length;
  const total = machines.length;
  const confirmed = m(msg`${{ ready }} of ${{ total }} machines confirmed`);
  return [confirmed, ...missing.map((machine) => m(msg`${{ name: machine.label }} unknown`))].join(
    " · ",
  );
}
