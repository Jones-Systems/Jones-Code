/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- Writes the rehearsal trace to an explicit test-owned path.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";
import { SCENARIOS } from "./scenarios.ts";
import { formatRehearsalRun, RehearsalRunRecorder, TraceRecorder } from "./trace.ts";

// The desktop-backed updater only installs inside a qualified Jones runtime.
vi.mock("../../../src/jones/updates/qualification.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/jones/updates/qualification.ts")>()),
  isJonesRuntime: () => true,
}));

/**
 * Headless fleet rehearsal: the real Laptop coordinator and plan store, the shared client runner,
 * three real follower HTTP servers behind fault proxies, and real WAL SQLite. Select one scenario
 * with JONES_REHEARSAL_SCENARIO; JONES_REHEARSAL_TRACE_OUT receives the structured trace.
 */
const selected = process.env.JONES_REHEARSAL_SCENARIO;
const scenarios = SCENARIOS.filter(
  (s) => selected === undefined || selected === "" || s.id === selected,
);
const recorder = new RehearsalRunRecorder();

afterAll(async () => {
  const run = recorder.finish(scenarios.length);
  const out = process.env.JONES_REHEARSAL_TRACE_OUT;
  if (out !== undefined && out !== "") {
    await NodeFSP.mkdir(NodePath.dirname(out), { recursive: true });
    await NodeFSP.writeFile(out, `${JSON.stringify(run, null, 2)}\n`);
  } else process.stdout.write(`${formatRehearsalRun(run)}\n`);
});

describe("headless fleet rehearsal", () => {
  it("selects a known scenario", () => {
    expect(scenarios.length, `Unknown rehearsal scenario ${selected}.`).toBeGreaterThan(0);
  });

  it.each(scenarios)("$id", async (scenario) => {
    const trace = new TraceRecorder(scenario.id, scenario.issue);
    let failure: unknown;
    try {
      await scenario.run({ trace, sample: (bytes) => recorder.sample(bytes) });
    } catch (cause) {
      failure = cause;
    }
    const result = trace.finish(failure);
    recorder.record(result);
    expect(result.firstFailure, JSON.stringify(result.firstFailure)).toBeUndefined();
  });
});
