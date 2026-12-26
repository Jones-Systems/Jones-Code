import { msg, type M, type Msg } from "gt-i18n";

import { formatCompactRelativeTime, formatRelativeTimeLabel } from "../../relativeTime.ts";
import type { MainAction, MainDoubt, MainRow, Mains } from "./mains.ts";

export const MAIN_ACTION_LABELS: Record<MainAction, string | Msg> = {
  needs_you: msg("Needs you"),
  diagnosing: msg("Diagnosing"),
  fix_open: msg("Fix PR open"),
  reported: msg({ context: "the agent told the owner about this failure" })`Reported`,
};

const DOUBT_LABELS: Record<MainDoubt, string | Msg> = {
  disconnected: msg("Can't check · computer not connected"),
  stale: msg("Can't check · checks stopped"),
  unreported: msg("Can't check · last check gave no result"),
};

const brokenLabel = (count: number, resolve: M) => resolve(msg`${{ count }} broken`);
const greenLabel = (count: number, resolve: M) => resolve(msg`${{ count }} green`);
const unknownLabel = (count: number, resolve: M) => resolve(msg`${{ count }} can't be checked`);

/** What the badge on the icon says; null for all green. Two characters at most, so it never grows. */
export function mainsBadge(mains: Mains): string | null {
  if (mains.tone === "green") return null;
  if (mains.tone === "unknown") return "?";
  return mains.red.length > 9 ? "9+" : String(mains.red.length);
}

/** One sentence for the icon's label and tooltip. */
export function mainsSummary(mains: Mains, resolve: M, nowMs: number): string {
  const { red, unknown, green, oldestAsOf } = mains;
  const age = oldestAsOf === null ? "" : formatRelativeTimeLabel(oldestAsOf, resolve, nowMs);
  if (mains.tone === "green") {
    return green.length === 1
      ? resolve(msg`Mains: ${{ name: green[0]!.name }} green as of ${{ age }}`)
      : resolve(msg`Mains: all ${{ count: green.length }} green as of ${{ age }}`);
  }
  const counts = [
    ...(red.length > 0 ? [brokenLabel(red.length, resolve)] : []),
    ...(green.length > 0 ? [greenLabel(green.length, resolve)] : []),
    ...(unknown.length > 0 ? [unknownLabel(unknown.length, resolve)] : []),
  ].join(", ");
  return age === ""
    ? resolve(msg`Mains: ${{ counts }}`)
    : resolve(msg`Mains: ${{ counts }}. Oldest result ${{ age }}`);
}

/** The list's heading. */
export function mainsHeading(mains: Mains, resolve: M): string {
  if (mains.tone === "red") return brokenLabel(mains.red.length, resolve);
  if (mains.tone === "unknown") return unknownLabel(mains.unknown.length, resolve);
  return mains.green.length === 1
    ? greenLabel(1, resolve)
    : resolve(msg`All ${{ count: mains.green.length }} green`);
}

export function mainsCheckedLabel(mains: Mains, resolve: M, nowMs: number): string {
  const age = formatRelativeTimeLabel(mains.lastCheckedAt, resolve, nowMs);
  return resolve(msg`Checked ${{ age }}`);
}

/** A row's second line: its state in words, then how old that is. */
export function mainRowDetail(row: MainRow, resolve: M, nowMs: number): string {
  const asOf = row.asOf === null ? null : formatRelativeTimeLabel(row.asOf, resolve, nowMs);
  if (row.doubt !== null) {
    const doubt = resolve(DOUBT_LABELS[row.doubt]);
    if (asOf === null) return doubt;
    const last = row.lastSeenRed
      ? resolve(msg`last seen broken ${{ age: asOf }}`)
      : resolve(msg`last result ${{ age: asOf }}`);
    return `${doubt} · ${last}`;
  }
  if (row.state === "green") return resolve(msg`Green as of ${{ age: asOf ?? "" }}`);
  const red =
    row.redSince === null
      ? resolve(msg({ context: "a failing main branch" })`red`)
      : resolve(msg`red ${{ duration: formatCompactRelativeTime(row.redSince, resolve, nowMs) }}`);
  return [
    ...(row.failure === null ? [] : [row.failure]),
    red,
    resolve(msg`as of ${{ age: asOf ?? "" }}`),
  ].join(" · ");
}
