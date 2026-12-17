import { describe, expect, it } from "vite-plus/test";
import {
  compareRehearsal,
  formatRehearsalRun,
  type RehearsalRun,
  type RehearsalTrace,
} from "./trace.ts";

const trace = (scenario: string, overrides: Partial<RehearsalTrace> = {}): RehearsalTrace => ({
  schema: 1,
  scenario,
  issue: "#1",
  ok: true,
  elapsedMs: 10,
  phases: [
    { phase: "start-plan", status: "pass", elapsedMs: 4, operationId: "a" },
    { phase: "install", status: "pass", elapsedMs: 6 },
  ],
  journal: {
    current: "plan-1",
    last: null,
    revision: 4,
    devices: [{ environmentId: "mini", operations: ["download:completed"] }],
    dispositions: [],
  },
  ...overrides,
});

const run = (...scenarios: RehearsalTrace[]): RehearsalRun => ({
  schema: 1,
  ok: scenarios.every((s) => s.ok),
  elapsedMs: 100,
  peakRssBytes: 1,
  peakScratchBytes: 1,
  scenarios,
});

describe("rehearsal trace comparison", () => {
  it("ignores timing, operation IDs, plan IDs and revisions", () => {
    const later = trace("a", {
      elapsedMs: 999,
      phases: [
        { phase: "start-plan", status: "pass", elapsedMs: 400, operationId: "b" },
        { phase: "install", status: "pass", elapsedMs: 1 },
      ],
      journal: { ...trace("a").journal!, current: "plan-2", revision: 9 },
    });
    expect(compareRehearsal(run(trace("a")), run(later))).toEqual([]);
  });

  it("reports a changed sticking point, phase sequence and journal shape", () => {
    const failed = trace("a", {
      ok: false,
      phases: [
        { phase: "start-plan", status: "pass", elapsedMs: 4 },
        { phase: "install", status: "fail", elapsedMs: 6, detail: "refused" },
      ],
      journal: {
        ...trace("a").journal!,
        devices: [{ environmentId: "mini", operations: ["download:failed"] }],
      },
      firstFailure: { phase: "install", detail: "refused" },
    });
    expect(compareRehearsal(run(trace("a")), run(failed)).map((d) => d.kind)).toEqual([
      "status",
      "phases",
      "first-failure",
      "journal",
    ]);
  });

  it("treats a filtered run as partial but a full run that loses a scenario as a regression", () => {
    const baseline = run(trace("a"), trace("b"));
    expect(compareRehearsal(baseline, run(trace("a")))).toEqual([]);
    expect(compareRehearsal(baseline, run(trace("a"), trace("c"))).map((d) => d.kind)).toEqual([
      "missing-scenario",
      "new-scenario",
    ]);
  });

  it("formats the first sticking operation", () => {
    const text = formatRehearsalRun(
      run(
        trace("a", {
          ok: false,
          firstFailure: { phase: "install", operationId: "op-1", detail: "held" },
        }),
      ),
    );
    expect(text).toContain("FAIL a (#1)");
    expect(text).toContain("first failure: install [op-1]: held");
  });
});
