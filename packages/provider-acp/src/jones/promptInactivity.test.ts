import { describe, expect, it } from "vite-plus/test";

import {
  ACP_PROMPT_SILENT_ACTIVE_WORK_CAP_MILLIS,
  DEFAULT_ACP_PROMPT_INACTIVITY_TIMEOUT_MILLIS,
  inactivePromptMessage,
  judgePromptPause,
  resolvePromptInactivityTimeoutMillis,
  resolveSilentActiveWorkCapMillis,
  type SilentActiveWork,
} from "./promptInactivity.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("resolvePromptInactivityTimeoutMillis", () => {
  it("gives a flavor with no timeout of its own the shared default", () => {
    expect(resolvePromptInactivityTimeoutMillis(undefined)).toBe(
      DEFAULT_ACP_PROMPT_INACTIVITY_TIMEOUT_MILLIS,
    );
    expect(DEFAULT_ACP_PROMPT_INACTIVITY_TIMEOUT_MILLIS).toBeGreaterThan(0);
    expect(Number.isFinite(DEFAULT_ACP_PROMPT_INACTIVITY_TIMEOUT_MILLIS)).toBe(true);
  });

  it("keeps a flavor's own timeout, stricter or looser than the default", () => {
    expect(resolvePromptInactivityTimeoutMillis("15 minutes")).toBe(15 * MINUTE);
    expect(resolvePromptInactivityTimeoutMillis("5 minutes")).toBe(5 * MINUTE);
    expect(resolvePromptInactivityTimeoutMillis("2 hours")).toBe(2 * HOUR);
  });
});

describe("resolveSilentActiveWorkCapMillis", () => {
  it("bounds silent active work generously, never below the flavor's quiet window", () => {
    expect(resolveSilentActiveWorkCapMillis(15 * MINUTE)).toBe(
      ACP_PROMPT_SILENT_ACTIVE_WORK_CAP_MILLIS,
    );
    expect(ACP_PROMPT_SILENT_ACTIVE_WORK_CAP_MILLIS).toBeGreaterThan(HOUR);
    expect(resolveSilentActiveWorkCapMillis(10 * HOUR)).toBe(10 * HOUR);
  });
});

describe("judgePromptPause", () => {
  const capMillis = 4 * HOUR;

  // Replays the watchdog: it checks one quiet window after the last progress, and a re-arm
  // counts as progress for the next window.
  function replay(input: {
    readonly reason: "awaiting_response" | "active_work";
    readonly until: number;
    readonly progressAt?: ReadonlyArray<number>;
  }) {
    const windowMillis = 15 * MINUTE;
    let silentActiveWork: SilentActiveWork | undefined;
    let lastProgressAt = 0;
    let now = windowMillis;
    while (now <= input.until) {
      const progress = input.progressAt?.filter((at) => at > lastProgressAt && at <= now).at(-1);
      if (progress !== undefined) {
        lastProgressAt = progress;
        now = progress + windowMillis;
        continue;
      }
      const verdict = judgePromptPause({
        reason: input.reason,
        now,
        lastProgressAt,
        silentActiveWork,
        capMillis,
      });
      if (verdict.retire) return { retiredAt: now, silentMillis: verdict.silentMillis };
      silentActiveWork = verdict.silentActiveWork;
      lastProgressAt = now;
      now += windowMillis;
    }
    return { retiredAt: undefined, silentMillis: undefined };
  }

  it("retires a tool or subagent that reports nothing for the whole cap", () => {
    const outcome = replay({ reason: "active_work", until: 10 * HOUR });
    expect(outcome).toEqual({ retiredAt: capMillis, silentMillis: capMillis });
  });

  it("holds a tool that stays silent for less than the cap", () => {
    const outcome = replay({ reason: "active_work", until: capMillis - 15 * MINUTE });
    expect(outcome.retiredAt).toBeUndefined();
  });

  it("starts the cap again when the agent reports progress", () => {
    const progressAt = 3 * HOUR + 7;
    const outcome = replay({ reason: "active_work", until: 10 * HOUR, progressAt: [progressAt] });
    expect(outcome).toEqual({ retiredAt: progressAt + capMillis, silentMillis: capMillis });
  });

  it("never retires a prompt waiting on a request or approval", () => {
    const outcome = replay({ reason: "awaiting_response", until: 48 * HOUR });
    expect(outcome.retiredAt).toBeUndefined();
  });

  it("does not count time spent awaiting a response toward the cap", () => {
    const awaiting = judgePromptPause({
      reason: "awaiting_response",
      now: 3 * HOUR,
      lastProgressAt: 0,
      silentActiveWork: { startedAt: 0, rearmedAt: 3 * HOUR - 15 * MINUTE },
      capMillis,
    });
    expect(awaiting).toEqual({ retire: false, silentActiveWork: undefined });
    const afterApproval = judgePromptPause({
      reason: "active_work",
      now: 3 * HOUR + 15 * MINUTE,
      lastProgressAt: 3 * HOUR,
      silentActiveWork: undefined,
      capMillis,
    });
    expect(afterApproval).toEqual({
      retire: false,
      silentActiveWork: { startedAt: 3 * HOUR, rearmedAt: 3 * HOUR + 15 * MINUTE },
    });
  });
});

describe("inactivePromptMessage", () => {
  it("keeps the wording of a prompt that sent nothing", () => {
    expect(
      inactivePromptMessage({
        harness: "Antigravity",
        timeoutMillis: 15 * MINUTE,
        silentActiveWorkMillis: undefined,
      }),
    ).toBe(
      "Antigravity sent nothing for 15 minutes, so T3 Code stopped the turn and restarted the agent. Send a message to continue.",
    );
    expect(
      inactivePromptMessage({
        harness: "Kiro",
        timeoutMillis: MINUTE,
        silentActiveWorkMillis: undefined,
      }),
    ).toContain("sent nothing for 1 minute,");
  });

  it("says a running tool or subagent went quiet for the cap", () => {
    expect(
      inactivePromptMessage({
        harness: "Grok",
        timeoutMillis: 30 * MINUTE,
        silentActiveWorkMillis: 4 * HOUR,
      }),
    ).toBe(
      "Grok reported a running tool or subagent but sent no update for 4 hours, so T3 Code stopped the turn and restarted the agent. Send a message to continue.",
    );
  });
});
