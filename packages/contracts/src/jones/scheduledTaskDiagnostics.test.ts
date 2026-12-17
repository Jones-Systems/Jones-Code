import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { OrchestratorMcpScheduledTask } from "../orchestratorMcp.ts";
import { scheduledTaskOverdueMs } from "./scheduledTaskDiagnostics.ts";

const NOW = Date.parse("2026-07-01T09:10:00.000Z");
const decodeSummary = Schema.decodeUnknownSync(OrchestratorMcpScheduledTask);

describe("scheduledTaskOverdueMs", () => {
  it("is how late an enabled task is past its next run", () => {
    assert.equal(
      scheduledTaskOverdueMs({ enabled: true, nextRunAt: "2026-07-01T09:09:00.000Z" }, NOW),
      60_000,
    );
  });

  it("is absent before the next run, for a paused task and for a task with no next run", () => {
    assert.isUndefined(
      scheduledTaskOverdueMs({ enabled: true, nextRunAt: "2026-07-01T09:11:00.000Z" }, NOW),
    );
    assert.isUndefined(
      scheduledTaskOverdueMs({ enabled: true, nextRunAt: "2026-07-01T09:10:00.000Z" }, NOW),
    );
    assert.isUndefined(
      scheduledTaskOverdueMs({ enabled: false, nextRunAt: "2026-07-01T09:00:00.000Z" }, NOW),
    );
    assert.isUndefined(scheduledTaskOverdueMs({ enabled: true, nextRunAt: null }, NOW));
    assert.isUndefined(scheduledTaskOverdueMs({ enabled: true, nextRunAt: "not a date" }, NOW));
  });
});

describe("OrchestratorMcpScheduledTask diagnostics", () => {
  const base = {
    scheduledTaskId: "scheduled-task:diagnostics",
    title: "Review",
    prompt: "Review",
    enabled: true,
    projectId: "project",
    boundThreadId: null,
    freshSession: false,
    threadMode: "new_thread",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    schedule: { type: "interval", everyMs: 60_000 },
    nextRunAt: "2026-07-01T09:09:00.000Z",
    lastRunStatus: "never",
  };

  it("decodes a summary from an older server that sends none of the diagnostics", () => {
    const decoded = decodeSummary(base);
    assert.isUndefined(decoded.lastRunAt);
    assert.isUndefined(decoded.runCount);
    assert.isUndefined(decoded.overdueMs);
  });

  it("decodes the diagnostics from a newer server", () => {
    const decoded = decodeSummary({
      ...base,
      lastRunAt: "2026-07-01T09:00:00.000Z",
      lastRunError: "The thread store is unavailable.",
      runCount: 4,
      overdueMs: 60_000,
    });
    assert.equal(decoded.lastRunError, "The thread store is unavailable.");
    assert.equal(decoded.runCount, 4);
    assert.equal(decoded.overdueMs, 60_000);
  });

  it("rejects a negative run count or lateness", () => {
    assert.throws(() => decodeSummary({ ...base, runCount: -1 }));
    assert.throws(() => decodeSummary({ ...base, overdueMs: -5 }));
  });
});
