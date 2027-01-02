import type { UnattendedUpdatesSettings } from "@t3tools/contracts/jones/unattendedUpdates";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

/** One night's window as instants, so a clock change inside it changes its length, not its ends. */
export interface OvernightWindow {
  readonly startsAt: number;
  readonly endsAt: number;
}

type WindowSettings = Pick<UnattendedUpdatesSettings, "windowStart" | "windowEnd" | "timeZone">;

const minutesOfDay = (value: string): number | undefined => {
  const match = /^([01][0-9]|2[0-3]):([0-5][0-9])$/u.exec(value);
  return match === null ? undefined : Number(match[1]) * 60 + Number(match[2]);
};

/**
 * The window that holds `now`, or the next one. Undefined when the saved times or zone are
 * unusable. A window whose end is not after its start crosses midnight; equal times never open. A
 * wall-clock time a clock change skips moves later, and a repeated one means its first occurrence.
 */
export function overnightWindow(
  settings: WindowSettings,
  now: number,
): OvernightWindow | undefined {
  const start = minutesOfDay(settings.windowStart);
  const end = minutesOfDay(settings.windowEnd);
  if (start === undefined || end === undefined || start === end || settings.timeZone === null)
    return undefined;
  const zone = Option.getOrUndefined(DateTime.zoneMakeNamed(settings.timeZone));
  if (zone === undefined) return undefined;
  const today = DateTime.toParts(DateTime.makeZonedUnsafe(now, { timeZone: zone }));
  const at = (day: number, minutes: number) => {
    const date = DateTime.toPartsUtc(
      DateTime.add(DateTime.makeUnsafe({ year: today.year, month: today.month, day: today.day }), {
        days: day,
      }),
    );
    return DateTime.toEpochMillis(
      DateTime.makeZonedUnsafe(
        {
          year: date.year,
          month: date.month,
          day: date.day,
          hour: Math.floor(minutes / 60),
          minute: minutes % 60,
        },
        { timeZone: zone, adjustForTimeZone: true },
      ),
    );
  };
  // Yesterday's window can still be open when it crosses midnight.
  for (const day of [-1, 0, 1, 2]) {
    const window = { startsAt: at(day, start), endsAt: at(end > start ? day : day + 1, end) };
    if (now < window.endsAt && window.endsAt > window.startsAt) return window;
  }
  return undefined;
}

/** The start is inside the window and the end is not. */
export const windowIsOpen = (window: OvernightWindow | undefined, now: number): boolean =>
  window !== undefined && now >= window.startsAt && now < window.endsAt;
