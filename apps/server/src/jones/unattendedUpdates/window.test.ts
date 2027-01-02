import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { overnightWindow, windowIsOpen } from "./window.ts";

const detroit = { windowStart: "01:00", windowEnd: "05:00", timeZone: "America/Detroit" };
const at = (iso: string) => Date.parse(iso);
const iso = (settings: Parameters<typeof overnightWindow>[0], now: string) => {
  const window = overnightWindow(settings, at(now));
  return window === undefined
    ? undefined
    : [window.startsAt, window.endsAt].map((ms) => DateTime.formatIso(DateTime.makeUnsafe(ms)));
};

describe("overnight window", () => {
  it("includes its start and excludes its end, in the chosen zone", () => {
    const open = (now: string) => windowIsOpen(overnightWindow(detroit, at(now)), at(now));
    expect(open("2027-01-02T05:59:59.999Z")).toBe(false);
    expect(open("2027-01-02T06:00:00.000Z")).toBe(true);
    expect(open("2027-01-02T09:59:59.999Z")).toBe(true);
    expect(open("2027-01-02T10:00:00.000Z")).toBe(false);
  });

  it("names the next window once tonight's has ended", () => {
    expect(iso(detroit, "2027-01-02T10:00:00.000Z")).toEqual([
      "2027-01-03T06:00:00.000Z",
      "2027-01-03T10:00:00.000Z",
    ]);
  });

  it("crosses midnight when the end is not after the start", () => {
    const late = { ...detroit, windowStart: "23:00", windowEnd: "02:00" };
    const night = ["2027-01-02T04:00:00.000Z", "2027-01-02T07:00:00.000Z"];
    expect(iso(late, "2027-01-02T04:30:00.000Z")).toEqual(night);
    // 00:30 in Detroit, so the window that is open began yesterday.
    expect(iso(late, "2027-01-02T05:30:00.000Z")).toEqual(night);
  });

  it("keeps its wall-clock ends when the clocks change inside it", () => {
    expect(iso(detroit, "2027-03-14T05:00:00.000Z")).toEqual([
      "2027-03-14T06:00:00.000Z",
      "2027-03-14T09:00:00.000Z",
    ]);
    // 01:00 happens twice; the window opens at the first one.
    expect(iso(detroit, "2027-11-07T04:30:00.000Z")).toEqual([
      "2027-11-07T05:00:00.000Z",
      "2027-11-07T10:00:00.000Z",
    ]);
    // 02:30 does not exist that night, so the window opens an hour later on the wall clock.
    expect(iso({ ...detroit, windowStart: "02:30" }, "2027-03-14T05:00:00.000Z")).toEqual([
      "2027-03-14T07:30:00.000Z",
      "2027-03-14T09:00:00.000Z",
    ]);
  });

  it.each([
    ["equal times", { windowEnd: "01:00" }],
    ["no zone", { timeZone: null }],
    ["an unknown zone", { timeZone: "Mars/Olympus" }],
    ["an unusable start", { windowStart: "25:00" }],
    ["an unusable end", { windowEnd: "5am" }],
  ])("never opens with %s", (_name, change) => {
    const window = overnightWindow({ ...detroit, ...change }, at("2027-01-02T07:00:00.000Z"));
    expect(window).toBeUndefined();
    expect(windowIsOpen(window, at("2027-01-02T07:00:00.000Z"))).toBe(false);
  });
});
