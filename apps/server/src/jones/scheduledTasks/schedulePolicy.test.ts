import { assert, describe, it } from "@effect/vitest";
import type { ScheduledTaskSchedule } from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";

import {
  PRE_DISPATCH_RETRY_MS,
  STALE_RUNNING_MS,
  missedFixedTimeMessage,
  preDispatchRetryAt,
  scheduledOccurrenceKey,
  staleRunningCutoffIso,
} from "./schedulePolicy.ts";

const GRACE_MS = 2 * 60_000;

describe("scheduledOccurrenceKey", () => {
  it("identifies an occurrence by its task and due time, not by when it is dispatched", () => {
    const id = "scheduled-task:abc" as never;
    assert.equal(scheduledOccurrenceKey(id, 1_000), scheduledOccurrenceKey(id, 1_000));
    assert.notEqual(scheduledOccurrenceKey(id, 1_000), scheduledOccurrenceKey(id, 2_000));
    assert.notEqual(
      scheduledOccurrenceKey(id, 1_000),
      scheduledOccurrenceKey("scheduled-task:other" as never, 1_000),
    );
    assert.equal(scheduledOccurrenceKey(id, 1_000), "scheduled-task:abc:due:1000");
  });
});

describe("missedFixedTimeMessage", () => {
  const dueAt = Date.parse("2026-07-01T09:00:00.000Z");

  it("says how late the run was without claiming the server was offline", () => {
    const message = missedFixedTimeMessage(dueAt, dueAt + 30 * 60_000, GRACE_MS);
    assert.include(message, "30 minutes past its 2026-07-01T09:00:00.000Z start time");
    assert.include(message, "2 minutes allowed");
    assert.notInclude(message.toLowerCase(), "not running");
    assert.notInclude(message.toLowerCase(), "offline");
  });

  it("scales the lateness to seconds and hours", () => {
    assert.include(missedFixedTimeMessage(dueAt, dueAt + 45_000, GRACE_MS), "45 seconds past");
    assert.include(missedFixedTimeMessage(dueAt, dueAt + 5 * 3_600_000, GRACE_MS), "5 hours past");
  });
});

describe("preDispatchRetryAt", () => {
  const nowMs = Date.parse("2026-07-01T09:00:00.000Z");
  const normalNext = "2026-07-01T10:00:00.000Z";

  it("retries a one-time task after a short fixed delay", () => {
    const schedule: ScheduledTaskSchedule = { type: "once", runAt: "2026-07-01T08:59:00.000Z" };
    assert.equal(
      preDispatchRetryAt(schedule, nowMs, null),
      DateTime.formatIso(DateTime.makeUnsafe(nowMs + PRE_DISPATCH_RETRY_MS)),
    );
  });

  it("leaves a recurring task to its normal next run", () => {
    assert.equal(
      preDispatchRetryAt({ type: "interval", everyMs: 60_000 }, nowMs, normalNext),
      normalNext,
    );
    assert.equal(
      preDispatchRetryAt(
        { type: "fixed_time", timeOfDay: "09:00" } as ScheduledTaskSchedule,
        nowMs,
        normalNext,
      ),
      normalNext,
    );
  });
});

describe("staleRunningCutoffIso", () => {
  it("is the age past which a running row can no longer still be starting", () => {
    const nowMs = Date.parse("2026-07-01T09:10:00.000Z");
    assert.equal(
      staleRunningCutoffIso(nowMs),
      DateTime.formatIso(DateTime.makeUnsafe(nowMs - STALE_RUNNING_MS)),
    );
    assert.equal(staleRunningCutoffIso(nowMs), "2026-07-01T09:05:00.000Z");
  });
});
