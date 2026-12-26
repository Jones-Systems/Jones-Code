import type { TimestampFormat } from "@t3tools/contracts/settings";

import {
  calendarDay,
  formatTime,
  parseTimestampDate,
  timestampLocale,
  wallClockAsUtc,
} from "../../lib/timestampClock";

/**
 * When a request was asked, short enough for its card: the time on the day it was asked, and the
 * date with the time from the next day on. The year appears only when it is not the current one.
 * Empty when the timestamp cannot be read.
 */
export function formatAskedAt(
  isoDate: string,
  timestampFormat: TimestampFormat,
  nowMs: number,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  const today = calendarDay(new Date(nowMs), undefined);
  const askedDay = calendarDay(date, undefined);
  if (askedDay.index === today.index) return formatTime(date, timestampFormat);
  return new Intl.DateTimeFormat(timestampLocale, {
    ...(askedDay.year === today.year ? {} : { year: "numeric" }),
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...(timestampFormat === "locale" ? {} : { hour12: timestampFormat === "12-hour" }),
    timeZone: "UTC",
  }).format(wallClockAsUtc(date));
}
