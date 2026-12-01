import { describe, expect, it } from "vite-plus/test";

import { isProviderLimitNotice } from "./providerLimitNotice.ts";

describe("isProviderLimitNotice", () => {
  it.each([
    "You've hit your limit",
    "You've hit your 5-hour limit · resets 7:10am",
    "You’ve hit your session limit · resets 5:20pm (Europe/Berlin).",
    "You've hit your weekly limit · resets 9pm (America/Argentina/Buenos_Aires)",
    "You're out of extra usage · resets 3am",
    "Claude AI usage limit reached",
    "You've hit your weekly limit · resets Dec 3, 9am (America/New_York)",
  ])("accepts %s", (text) => {
    expect(isProviderLimitNotice(text)).toBe(true);
  });

  // The recovery notice does not name the model, so a model-named limit stays visible.
  it.each([
    "You've hit your Fable limit · resets 9am (America/New_York)",
    "You've hit your Opus 4 limit",
    "You've hit your Fable limit · resets 9am (America/New_York). I will continue later.",
    "I think you've hit your limit.",
    "You've hit your limit · resets soon",
    "Claude API rate limit reached. Try again later.",
  ])("rejects %s", (text) => {
    expect(isProviderLimitNotice(text)).toBe(false);
  });
});
