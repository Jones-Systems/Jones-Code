import { CommandId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { limitRecoveryCommand } from "../../orchestration-v2/UsageLimitRecoveryWorker.ts";
import { parseClaudeLimitNotice } from "./claudeLimitNotice.ts";

const at = (iso: string) => Date.parse(iso);

describe("parseClaudeLimitNotice", () => {
  it.each([
    {
      name: "a model limit at 9am New York in winter",
      text: "You've hit your Fable limit · resets 9am (America/New_York)",
      observed: "2026-12-01T10:00:00.000Z",
      resetAt: "2026-12-01T14:00:00.000Z",
    },
    {
      name: "a reset with minutes in the evening",
      text: "You've hit your weekly limit · resets 9:30pm (America/Los_Angeles)",
      observed: "2026-12-01T10:00:00.000Z",
      resetAt: "2026-12-02T05:30:00.000Z",
    },
    {
      name: "a reset already past today, which rolls to tomorrow",
      text: "You've hit your Fable limit · resets 9am (America/New_York)",
      observed: "2026-12-01T15:00:00.000Z",
      resetAt: "2026-12-02T14:00:00.000Z",
    },
    {
      name: "a reset passed more than the grace window ago, which rolls to tomorrow",
      text: "You've hit your limit · resets 9am (America/New_York)",
      observed: "2026-12-01T14:16:00.000Z",
      resetAt: "2026-12-02T14:00:00.000Z",
    },
    {
      name: "a reset across the spring DST change",
      text: "You've hit your Opus limit · resets 9am (America/New_York)",
      observed: "2026-03-08T03:00:00.000Z",
      resetAt: "2026-03-08T13:00:00.000Z",
    },
    {
      name: "a reset across the autumn DST change",
      text: "You've hit your Opus limit · resets 9am (America/New_York)",
      observed: "2026-11-01T04:30:00.000Z",
      resetAt: "2026-11-01T14:00:00.000Z",
    },
    {
      name: "a curly apostrophe and a trailing period",
      text: "You’ve hit your 5-hour limit · resets 7:10am (Europe/Berlin).",
      observed: "2026-07-01T03:00:00.000Z",
      resetAt: "2026-07-01T05:10:00.000Z",
    },
    {
      name: "a dated reset",
      text: "You've hit your weekly limit · resets Dec 3, 9am (America/New_York)",
      observed: "2026-12-01T10:00:00.000Z",
      resetAt: "2026-12-03T14:00:00.000Z",
    },
    {
      name: "a dated reset in the next year",
      text: "You've hit your weekly limit · resets Jan 2, 12am (UTC)",
      observed: "2026-12-30T10:00:00.000Z",
      resetAt: "2027-01-02T00:00:00.000Z",
    },
  ])("resolves $name", ({ text, observed, resetAt }) => {
    expect(parseClaudeLimitNotice(text, at(observed))?.resetAt).toBe(resetAt);
  });

  it.each([
    {
      name: "an invalid time zone",
      text: "You've hit your Fable limit · resets 9am (Mars/Olympus)",
    },
    { name: "no reset clause", text: "You've hit your Fable limit" },
    { name: "a reset without a zone", text: "You've hit your Fable limit · resets 9am" },
    { name: "an unknown reset format", text: "You've hit your Fable limit · resets in 3 hours" },
    { name: "an impossible date", text: "You've hit your limit · resets Feb 30, 9am (UTC)" },
    { name: "a dated reset months away", text: "You've hit your limit · resets Jun 3, 9am (UTC)" },
    // A time that just passed is the window that cleared; rolling a day forward would be a guess.
    {
      name: "the reset minute itself",
      text: "You've hit your limit · resets 9am (America/New_York)",
      observed: "2026-12-01T14:00:00.000Z",
    },
    {
      name: "a reset passed 30 seconds ago",
      text: "You've hit your limit · resets 9am (America/New_York)",
      observed: "2026-12-01T14:00:30.000Z",
    },
    {
      name: "a reset passed 14 minutes ago",
      text: "You've hit your limit · resets 9am (America/New_York)",
      observed: "2026-12-01T14:14:00.000Z",
    },
    {
      name: "a dated reset passed 30 seconds ago",
      text: "You've hit your weekly limit · resets Dec 1, 9am (America/New_York)",
      observed: "2026-12-01T14:00:30.000Z",
    },
  ])("keeps the sentence but leaves the reset unknown for $name", ({ text, observed }) => {
    const notice = parseClaudeLimitNotice(text, at(observed ?? "2026-12-01T10:00:00.000Z"));
    expect(notice?.message.startsWith("You've hit your")).toBe(true);
    expect(notice?.resetAt).toBeNull();
  });

  it("hedges only when the limit names a model", () => {
    const observed = at("2026-12-01T10:00:00.000Z");
    expect(
      parseClaudeLimitNotice(
        "You've hit your Fable limit · resets 9am (America/New_York)",
        observed,
      )?.message,
    ).toBe(
      "You've hit your Fable limit · resets 9am (America/New_York). Other Claude models may still be available.",
    );
    expect(parseClaudeLimitNotice("You've hit your weekly limit", observed)?.message).toBe(
      "You've hit your weekly limit.",
    );
    expect(parseClaudeLimitNotice("You've hit your limit", observed)?.message).toBe(
      "You've hit your limit.",
    );
    expect(parseClaudeLimitNotice("You've hit your Weekly limit", observed)?.message).toBe(
      "You've hit your Weekly limit.",
    );
  });

  it("finds the sentence among other lines and ignores unrelated text", () => {
    const observed = at("2026-12-01T10:00:00.000Z");
    expect(
      parseClaudeLimitNotice(
        "Status\nYou've hit your Fable limit · resets 9am (America/New_York)\n",
        observed,
      )?.resetAt,
    ).toBe("2026-12-01T14:00:00.000Z");
    expect(
      parseClaudeLimitNotice("API Error: 429 Specific rate limit detail.", observed),
    ).toBeNull();
    expect(parseClaudeLimitNotice("I said you've hit your limit earlier.", observed)).toBeNull();
  });

  it("gives a resolved reset that arms limit recovery", () => {
    const failedAtMs = at("2026-12-01T10:00:00.000Z");
    const notice = parseClaudeLimitNotice(
      "You've hit your Fable limit · resets 9am (America/New_York)",
      failedAtMs,
    );
    const failedAt = DateTime.makeUnsafe(failedAtMs);
    const command = limitRecoveryCommand(
      {
        id: ThreadId.make("thread-fable-limit"),
        lineage: {
          parentThreadId: null,
          rootThreadId: ThreadId.make("thread-fable-limit"),
          relationshipToParent: null,
        },
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        status: "failed",
        lastErrorClass: "usage_limit",
        latestRunId: RunId.make("run-fable-limit"),
        usageLimitResetAt: notice?.resetAt ?? null,
        archivedAt: null,
        settledOverride: null,
        pendingRuntimeRequest: null,
        latestRunCompletedAt: failedAt,
        updatedAt: failedAt,
        limitRecovery: null,
        snoozedUntil: null,
      },
      true,
      failedAtMs + 1_000,
    );
    expect(command).toMatchObject({
      type: "thread.metadata.update",
      commandId: CommandId.make(
        `limit-arm:thread-fable-limit:run-fable-limit:${at("2026-12-01T14:00:00.000Z")}`,
      ),
      limitRecovery: {
        runId: "run-fable-limit",
        resetAt: "2026-12-01T14:00:00.000Z",
        autoResume: true,
      },
    });
  });
});
