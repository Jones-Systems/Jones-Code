import { expect, it } from "vite-plus/test";

import { formatAskedAt } from "./askedAt";

// Local wall-clock times, so the calendar day is the reader's in any host zone.
const at = (...parts: [number, number, number, number, number]) => new Date(...parts);
const now = at(2026, 11, 25, 9, 30).getTime();
const asked = (date: Date, format: "12-hour" | "24-hour" = "12-hour") =>
  formatAskedAt(date.toISOString(), format, now).replaceAll("\u202f", " ");

it("shows only the time for the whole of the current local day", () => {
  expect(asked(at(2026, 11, 25, 0, 1))).toBe("12:01 AM");
  expect(asked(at(2026, 11, 25, 23, 59))).toBe("11:59 PM");
});

it("adds the date on any other day, yesterday included", () => {
  expect(asked(at(2026, 11, 24, 23, 59))).toBe("Dec 24, 11:59 PM");
  expect(asked(at(2026, 11, 11, 15, 42))).toBe("Dec 11, 3:42 PM");
});

it("adds the year only when it is not the current one", () => {
  expect(asked(at(2026, 0, 1, 15, 42))).toBe("Jan 1, 3:42 PM");
  expect(asked(at(2025, 11, 25, 15, 42))).toBe("Dec 25, 2025, 3:42 PM");
});

it("follows the 24-hour setting with and without a date", () => {
  expect(asked(at(2026, 11, 25, 15, 42), "24-hour")).toBe("15:42");
  expect(asked(at(2026, 11, 11, 15, 42), "24-hour")).toBe("Dec 11, 15:42");
});

it("is empty when the timestamp cannot be read", () => {
  expect(formatAskedAt("not a date", "locale", now)).toBe("");
});
