import { describe, expect, it } from "@effect/vitest";

import {
  BACKEND_STABLE_READINESS_WINDOW_MS,
  MIGRATION_STALL_LIMIT_MS,
  READINESS_TIMEOUT_REPORT,
  decideReadinessFailure,
  migrationProgressAdvanced,
  readinessFailureAction,
  restartAttemptAfterRunEnd,
} from "./backendSupervision.ts";

const base = {
  migrating: false,
  nowMs: 1_000_000,
  lastMigrationActivityMs: 1_000_000,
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

describe("migrationProgressAdvanced", () => {
  it("counts only a change of parsed step", () => {
    expect(migrationProgressAdvanced(null, null)).toBe(false);
    expect(migrationProgressAdvanced(null, { current: 1, total: 3 })).toBe(true);
    expect(migrationProgressAdvanced({ current: 1, total: 3 }, { current: 1, total: 3 })).toBe(
      false,
    );
    expect(migrationProgressAdvanced({ current: 1, total: 3 }, { current: 2, total: 3 })).toBe(
      true,
    );
    expect(migrationProgressAdvanced({ current: 3, total: 3 }, null)).toBe(true);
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
