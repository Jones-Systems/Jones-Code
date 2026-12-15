import { describe, expect, it } from "@effect/vitest";

import {
  BACKEND_STABLE_READINESS_WINDOW_MS,
  MIGRATION_STALL_LIMIT_MS,
  READINESS_TIMEOUT_REPORT,
  decideReadinessFailure,
  migrationActivity,
  readinessFailureAction,
  restartAttemptAfterRunEnd,
} from "./backendSupervision.ts";

const WINDOW_MS = 180_000;
// A run that has been silent, outside any migration, for the whole expired window.
const base = {
  migrating: false,
  nowMs: 1_000_000,
  lastMigrationActivityMs: 1_000_000 - WINDOW_MS,
  lastOutputMs: 1_000_000 - WINDOW_MS,
  readinessWindowMs: WINDOW_MS,
  restartAttempt: 0,
  restartLimit: 3,
  restartable: true,
};

describe("decideReadinessFailure", () => {
  it("restarts a run that never became ready until the restart limit", () => {
    const first = decideReadinessFailure(base);
    expect(first).toEqual({ _tag: "Restart", report: READINESS_TIMEOUT_REPORT });
    expect(readinessFailureAction(first)).toBe("restart");
    expect(decideReadinessFailure({ ...base, restartAttempt: 2 })._tag).toBe("Restart");

    const exhausted = decideReadinessFailure({ ...base, restartAttempt: 3 });
    expect(exhausted).toEqual({
      _tag: "ReportAndWait",
      report: "The server did not become ready after 3 restarts.",
    });
    expect(readinessFailureAction(exhausted)).toBe("wait");
  });

  it("keeps a run that wrote output or finished migrating within the expired window", () => {
    const working = { _tag: "ReportAndWait", report: READINESS_TIMEOUT_REPORT };
    expect(decideReadinessFailure({ ...base, lastOutputMs: base.nowMs - WINDOW_MS + 1 })).toEqual(
      working,
    );
    expect(
      decideReadinessFailure({ ...base, lastMigrationActivityMs: base.nowMs - 10_000 }),
    ).toEqual(working);
  });

  it("reports without restarting a run the manager cannot restart", () => {
    expect(decideReadinessFailure({ ...base, restartable: false })).toEqual({
      _tag: "ReportAndWait",
      report: READINESS_TIMEOUT_REPORT,
    });
  });

  it("waits for a migration that is still making progress", () => {
    const decision = decideReadinessFailure({
      ...base,
      migrating: true,
      lastMigrationActivityMs: base.nowMs - MIGRATION_STALL_LIMIT_MS + 1,
      restartAttempt: 5,
    });
    expect(decision).toEqual({ _tag: "AwaitMigration" });
    expect(readinessFailureAction(decision)).toBe("wait");
  });

  it("reports a stalled migration and never restarts it", () => {
    const decision = decideReadinessFailure({
      ...base,
      migrating: true,
      lastMigrationActivityMs: base.nowMs - MIGRATION_STALL_LIMIT_MS,
    });
    expect(decision._tag).toBe("MigrationStalled");
    expect(decision._tag === "MigrationStalled" && decision.report).toBe(
      "The database upgrade has shown no progress for 15 minutes. It is still running, because stopping an upgrade partway can be unsafe.",
    );
    expect(readinessFailureAction(decision)).toBe("wait");
  });
});

describe("migrationActivity", () => {
  const state = (running: boolean, current?: number) => ({
    running,
    progress: current === undefined ? null : { current, total: 3 },
  });

  it("counts a start, a finish or a new step, but not repeated output", () => {
    expect(migrationActivity(state(true), state(true))).toBe(false);
    expect(migrationActivity(state(true, 1), state(true, 1))).toBe(false);
    expect(migrationActivity(state(false), state(true))).toBe(true);
    expect(migrationActivity(state(true, 1), state(true, 2))).toBe(true);
    expect(migrationActivity(state(true), state(true, 1))).toBe(true);
    // A fresh database finishes without ever printing a parsed step.
    expect(migrationActivity(state(true), state(false))).toBe(true);
    expect(migrationActivity(state(true, 3), state(false))).toBe(true);
  });
});

describe("restartAttemptAfterRunEnd", () => {
  it("keeps the count for a run that never became ready or crashed soon after", () => {
    expect(
      restartAttemptAfterRunEnd({ restartAttempt: 2, readySinceMs: undefined, nowMs: 0 }),
    ).toBe(2);
    expect(
      restartAttemptAfterRunEnd({
        restartAttempt: 2,
        readySinceMs: 0,
        nowMs: BACKEND_STABLE_READINESS_WINDOW_MS - 1,
      }),
    ).toBe(2);
  });

  it("resets the count after a run stayed ready through the window", () => {
    expect(
      restartAttemptAfterRunEnd({
        restartAttempt: 2,
        readySinceMs: 0,
        nowMs: BACKEND_STABLE_READINESS_WINDOW_MS,
      }),
    ).toBe(0);
  });
});
