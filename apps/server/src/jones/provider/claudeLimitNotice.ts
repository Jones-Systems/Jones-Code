import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

/**
 * Claude Code's limit sentence, e.g. "You've hit your Fable limit · resets 9am (America/New_York)".
 * Its wall-clock reset resolves to the next such instant in that IANA zone; a reset that cannot be
 * read exactly, or that occurred just before the observation, stays unknown rather than guessed.
 */
export interface ClaudeLimitNotice {
  /** The message to show: the CLI's sentence, plus a hedge when it names a model. */
  readonly message: string;
  /** ISO instant of the stated reset, or null when the text gives none we can resolve. */
  readonly resetAt: string | null;
}

const LIMIT_SENTENCE =
  /^You[’']ve hit your (?:([^\s·][^·\r\n]{0,39}?) )?limit(?: · resets ([^\r\n]+?))?\.?$/;
const RESET_TIME =
  /^(?:([A-Z][a-z]{2}) ([1-9]|[12]\d|3[01]), )?([1-9]|1[0-2])(?::([0-5]\d))?(am|pm) \(([A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*)\)$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// A dated reset further out than this is not a usage window we can place in a year.
const MAX_DATED_RESET_MS = 35 * 24 * 60 * 60 * 1000;
// A stated time this recently passed is the window that just cleared, not tomorrow's.
const RESET_GRACE_MS = 15 * 60 * 1000;
const WINDOW_NAMES = new Set(["session", "weekly", "daily", "monthly", "5-hour", "usage"]);

export function parseClaudeLimitNotice(
  text: string,
  observedAtMs: number,
): ClaudeLimitNotice | null {
  for (const line of text.split(/\r?\n/)) {
    const match = LIMIT_SENTENCE.exec(line.trim());
    if (match === null) continue;
    const sentence = line.trim().replace(/\.$/, "");
    const name = match[1];
    // Window names are lowercase ("weekly", "5-hour"); another capitalized name is a model family.
    const modelScoped =
      name !== undefined && /^\p{Lu}/u.test(name) && !WINDOW_NAMES.has(name.toLowerCase());
    return {
      message: modelScoped
        ? `${sentence}. Other Claude models may still be available.`
        : `${sentence}.`,
      resetAt: match[2] === undefined ? null : resolveReset(match[2], observedAtMs),
    };
  }
  return null;
}

function resolveReset(text: string, observedAtMs: number): string | null {
  const match = RESET_TIME.exec(text);
  if (match === null || !Number.isFinite(observedAtMs)) return null;
  const [, monthName, dayText, hourText, minuteText, meridiem, zoneId] = match;
  const zone = DateTime.zoneMakeNamed(zoneId!);
  if (Option.isNone(zone)) return null;
  const hour = (Number(hourText) % 12) + (meridiem === "pm" ? 12 : 0);
  const minute = Number(minuteText ?? 0);
  const today = DateTime.toParts(DateTime.makeZonedUnsafe(observedAtMs, { timeZone: zone.value }));
  // The instant a wall-clock time occurs in the zone, unless the date does not exist.
  const wallClock = (year: number, month: number, day: number) =>
    DateTime.makeZoned(
      { year, month, day, hour, minute },
      { timeZone: zone.value, adjustForTimeZone: true },
    ).pipe(Option.filter((reset) => DateTime.toParts(reset).day === day));
  if (monthName !== undefined) {
    const month = MONTHS.indexOf(monthName) + 1;
    if (month === 0) return null;
    for (const year of [today.year, today.year + 1]) {
      const reset = wallClock(year, month, Number(dayText));
      if (Option.isNone(reset)) return null;
      const resetMs = DateTime.toEpochMillis(reset.value);
      if (resetMs <= observedAtMs && observedAtMs - resetMs < RESET_GRACE_MS) return null;
      if (resetMs > observedAtMs) {
        return resetMs - observedAtMs <= MAX_DATED_RESET_MS
          ? DateTime.formatIso(reset.value)
          : null;
      }
    }
    return null;
  }
  const reset = wallClock(today.year, today.month, today.day);
  if (Option.isNone(reset)) return null;
  // Adding calendar days keeps the wall-clock time across a DST change.
  let previousMs = DateTime.toEpochMillis(DateTime.add(reset.value, { days: -1 }));
  for (const days of [0, 1, 2]) {
    const candidate = DateTime.add(reset.value, { days });
    const candidateMs = DateTime.toEpochMillis(candidate);
    if (candidateMs > observedAtMs) {
      return observedAtMs - previousMs < RESET_GRACE_MS ? null : DateTime.formatIso(candidate);
    }
    previousMs = candidateMs;
  }
  return null;
}
