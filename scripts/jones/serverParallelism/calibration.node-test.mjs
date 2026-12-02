import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { qualificationFixtureId } from "../../../apps/server/src/jones/serverParallelism/qualificationFixture.ts";
import {
  baselineLimits,
  baselineUsable,
  calibrationMatrix,
  interpretCandidatePredicates,
  nativeBaselineOptions,
  scoreCalibration,
} from "./calibration.mjs";
import { requiredNativePredicates } from "./qualificationResult.mjs";

const source = "a".repeat(40);
const binding = { profile: "laptop", source };
const churn = (workingSet, durationMs, p99) => ({ workingSet, durationMs, latency: { p99 } });
const baseline = ({ writer = [2, 2, 2], loop = [13, 13, 13], capped = [1_000, 2_000] } = {}) => ({
  schema: "jones.server-parallelism.baseline/v1",
  fixtureId: qualificationFixtureId,
  profile: "laptop",
  source,
  outcome: "passed",
  cleanupProved: true,
  acquisitions: 500,
  files: 512,
  windows: writer.map((p95, index) => ({
    writer: { p95, p99: p95 * 2 },
    loop: { p99: loop[index] },
  })),
  writer: {
    p95: [...writer].sort((a, b) => a - b)[1],
    p99: [...writer].sort((a, b) => a - b)[1] * 2,
  },
  loop: { p99: [...loop].sort((a, b) => a - b)[1] },
  churnWindows: [churn(9, 1, 1), churn(16, 1, 1)],
  cappedChurnWindows: [churn(9, capped[0], 100), churn(16, capped[1], 200)],
});

NodeTest.test("an identical baseline passes the calibration gate", () => {
  const score = scoreCalibration(baseline(), baseline(), binding);
  NodeAssert.equal(score.eligible, false);
  NodeAssert.equal(score.usable, true);
  NodeAssert.equal(score.gate, true);
  NodeAssert.deepEqual(score.gating, {
    writerTarget: true,
    writerP95Target: true,
    churnThroughput: true,
  });
  NodeAssert.deepEqual(score.detail.writerP95, { within: 3, of: 3 });
});

NodeTest.test("a gating predicate failing A/A fails the calibration gate", () => {
  const score = scoreCalibration(baseline(), baseline({ writer: [2, 2, 2.3] }), binding);
  NodeAssert.equal(score.gating.writerP95Target, false);
  NodeAssert.equal(score.gate, false);
  NodeAssert.deepEqual(score.detail.writerP95, { within: 2, of: 3 });
});

NodeTest.test("the churn comparator uses the matched-residency windows", () => {
  const slower = baseline({ capped: [1_200, 2_000] });
  NodeAssert.equal(scoreCalibration(baseline(), slower, binding).gating.churnThroughput, false);
  const uncappedOnly = { ...baseline(), cappedChurnWindows: undefined };
  NodeAssert.equal(
    scoreCalibration(uncappedOnly, baseline(), binding).gating.churnThroughput,
    "unknown",
  );
});

NodeTest.test("the loop comparison is reported with its own counts but does not gate", () => {
  const score = scoreCalibration(baseline(), baseline({ loop: [12, 13, 14] }), binding);
  NodeAssert.equal(score.reported.loopComparison, false);
  NodeAssert.deepEqual(score.detail.loop, { within: 2, of: 3 });
  NodeAssert.equal(score.gate, true);
});

NodeTest.test("unusable or mismatched baselines leave calibration unknown", () => {
  NodeAssert.equal(baselineUsable(baseline(), binding), true);
  NodeAssert.equal(baselineUsable(baseline(), { profile: "vps", source }), false);
  NodeAssert.equal(
    baselineUsable(baseline(), { profile: "laptop", source: "b".repeat(40) }),
    false,
  );
  NodeAssert.equal(baselineUsable({ ...baseline(), cleanupProved: false }, binding), false);
  NodeAssert.equal(baselineUsable({ ...baseline(), loop: { p99: 0 } }, binding), false);
  NodeAssert.equal(baselineUsable(undefined, binding), false);
  const score = scoreCalibration(baseline(), { ...baseline(), outcome: "failed" }, binding);
  NodeAssert.equal(score.usable, false);
  NodeAssert.equal(score.gate, "unknown");
  NodeAssert.equal(score.detail, null);
});

NodeTest.test("empty or partial matched-residency churn never passes calibration", () => {
  for (const capped of [[], [churn(9, 1_000, 100)], undefined]) {
    const score = scoreCalibration(
      baseline(),
      { ...baseline(), cappedChurnWindows: capped },
      binding,
    );
    NodeAssert.equal(score.gating.churnThroughput, "unknown");
    NodeAssert.notEqual(score.gate, true);
  }
});

NodeTest.test("candidate options come from baselineLimits and use matched-residency churn", () => {
  const reference = baseline({ capped: [1_234, 2_345] });
  const options = nativeBaselineOptions(baselineLimits(reference));
  NodeAssert.deepEqual(options.baselineChurn, reference.cappedChurnWindows);
  NodeAssert.notDeepEqual(options.baselineChurn, reference.churnWindows);
  NodeAssert.equal(options.baselineWriterP99Ms, reference.writer.p99);
  NodeAssert.equal(options.baselineWriterP95Ms, reference.writer.p95);
  NodeAssert.equal(options.baselineLoopP99Ms, reference.loop.p99);
  NodeAssert.equal(options.baselineWriterSamplesMs.length, 3);
});

NodeTest.test("a comparison whose A/A did not pass is inconclusive for the candidate", () => {
  const candidate = {
    writerTarget: true,
    writerP95Target: false,
    churnThroughput: false,
    normalTargets: true,
  };
  const failedAa = scoreCalibration(baseline(), baseline({ writer: [2, 2, 2.3] }), binding);
  const interpreted = interpretCandidatePredicates(candidate, failedAa);
  NodeAssert.deepEqual(interpreted.inconclusive, ["writerP95Target"]);
  NodeAssert.deepEqual(interpreted.predicates, {
    writerTarget: true,
    writerP95Target: "inconclusive",
    churnThroughput: false,
    normalTargets: true,
  });
  // Unknown A/A cannot certify either direction; unknown candidate values stay unknown.
  const unknownAa = interpretCandidatePredicates({ ...candidate, writerTarget: "unknown" }, {});
  NodeAssert.deepEqual(unknownAa.inconclusive, ["writerP95Target", "churnThroughput"]);
  NodeAssert.equal(unknownAa.predicates.writerTarget, "unknown");
  NodeAssert.equal(unknownAa.predicates.normalTargets, true);
  const passedAa = scoreCalibration(baseline(), baseline(), binding);
  NodeAssert.deepEqual(interpretCandidatePredicates(candidate, passedAa).predicates, candidate);
});

const sampledBaseline = (firstWindow, passes = [500, 500, 500]) => {
  const flat = (value) => Array.from({ length: 20 }, () => value);
  const tail = [...Array.from({ length: 18 }, () => 2), firstWindow, firstWindow];
  const value = baseline({ writer: [firstWindow, 2, 2] });
  return {
    ...value,
    windows: value.windows.map((window, index) => ({
      ...window,
      writerSamplesMs: index === 0 ? tail : flat(2),
    })),
    cappedChurnWindows: value.cappedChurnWindows.map((window) => ({
      ...window,
      passDurationsMs: passes,
    })),
  };
};

NodeTest.test("six identical baselines keep the current forms", () => {
  const matrix = calibrationMatrix(
    Array.from({ length: 6 }, () => sampledBaseline(2)),
    binding,
  );
  NodeAssert.equal(matrix.eligible, false);
  NodeAssert.equal(matrix.complete, true);
  NodeAssert.equal(matrix.expectedPairings, 30);
  NodeAssert.equal(matrix.pairings.length, 30);
  NodeAssert.deepEqual(matrix.predicates.writerP95Target, {
    passed: 30,
    failed: 0,
    unknown: 0,
    of: 30,
  });
  NodeAssert.deepEqual(matrix.recommendation, {
    writerP95: { result: "current-form-passes", form: "everyWindow" },
    churnDuration: { result: "current-form-passes", form: "everyWindow" },
  });
});

NodeTest.test("a slow first window selects the simplest passing writer p95 form", () => {
  // Window 0's tail is slow in every baseline, as in the R2 Linux data.
  const matrix = calibrationMatrix(
    Array.from({ length: 6 }, () => sampledBaseline(2.5)),
    binding,
  );
  NodeAssert.equal(matrix.forms.writerP95.everyWindow.passed, 0);
  NodeAssert.equal(matrix.forms.writerP95.medianWindow.passed, 30);
  NodeAssert.deepEqual(matrix.recommendation.writerP95, {
    result: "adopt-form",
    form: "medianWindow",
  });
});

NodeTest.test("the adoption rule needs 19 of 20 as a rate; below it no form passes", () => {
  // One baseline 1.2x slower in every window fails the 5 pairings where it stands
  // in as the candidate (25 of 30 pass) for the per-window, median and pooled forms.
  const baselines = [...Array.from({ length: 5 }, () => sampledBaseline(2)), sampledBaseline(2.4)];
  baselines[5] = {
    ...baselines[5],
    windows: baselines[5].windows.map((window) => ({
      ...window,
      writer: { ...window.writer, p95: 2.4 },
      writerSamplesMs: Array.from({ length: 20 }, () => 2.4),
    })),
    writer: { ...baselines[5].writer, p95: 2.4 },
  };
  const matrix = calibrationMatrix(baselines, binding);
  NodeAssert.equal(matrix.forms.writerP95.medianWindow.failed, 5);
  NodeAssert.deepEqual(matrix.recommendation.writerP95, { result: "no-form-passes", form: null });
});

NodeTest.test("incomplete matrices are inconclusive, never pass or fail", () => {
  const short = calibrationMatrix(
    Array.from({ length: 5 }, () => sampledBaseline(2)),
    binding,
  );
  NodeAssert.equal(short.complete, false);
  NodeAssert.deepEqual(short.recommendation.writerP95, { result: "inconclusive", form: null });
  const unusable = calibrationMatrix(
    [...Array.from({ length: 5 }, () => sampledBaseline(2)), { outcome: "failed" }],
    binding,
  );
  NodeAssert.equal(unusable.usableBaselines, 5);
  NodeAssert.deepEqual(unusable.recommendation.churnDuration, {
    result: "inconclusive",
    form: null,
  });
});

NodeTest.test("missing capped churn evidence leaves the churn matrix inconclusive", () => {
  const baselines = Array.from({ length: 6 }, () => sampledBaseline(2));
  delete baselines[0].cappedChurnWindows;
  const matrix = calibrationMatrix(baselines, binding);
  NodeAssert.equal(matrix.predicates.churnThroughput.unknown, 10);
  NodeAssert.deepEqual(matrix.recommendation.churnDuration, { result: "inconclusive", form: null });
  NodeAssert.equal(matrix.complete, false);
  NodeAssert.deepEqual(matrix.recommendation.writerP95, {
    result: "current-form-passes",
    form: "everyWindow",
  });
});

NodeTest.test("missing per-pass samples cannot rule out the median-pass churn form", () => {
  const baselines = Array.from({ length: 6 }, () => sampledBaseline(2));
  for (const window of baselines[0].cappedChurnWindows) {
    window.durationMs *= 2;
    delete window.passDurationsMs;
  }
  const matrix = calibrationMatrix(baselines, binding);
  NodeAssert.equal(matrix.forms.churnDuration.everyWindow.failed, 5);
  NodeAssert.equal(matrix.forms.churnDuration.medianPass.unknown, 10);
  NodeAssert.deepEqual(matrix.recommendation.churnDuration, { result: "inconclusive", form: null });
});

const asModule = (sourceText) => `data:text/javascript,${encodeURIComponent(sourceText)}`;
const allNativePass = Object.fromEntries(requiredNativePredicates.map((name) => [name, true]));
const root = NodeURL.fileURLToPath(new URL("../../..", import.meta.url));
const cli = (script, args, env, preload) =>
  NodeChildProcess.spawnSync(
    process.execPath,
    [
      "--import",
      asModule(preload),
      NodeURL.fileURLToPath(new URL(script, import.meta.url)),
      ...args,
    ],
    {
      cwd: root,
      env: { PATH: process.env.PATH, ...env },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
async function cliScratch(t) {
  const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-sp-cli-test-"));
  t.after(() => NodeFSP.rm(scratch, { recursive: true }));
  return NodeFSP.realpath(scratch);
}

async function qualifyCli(scratch, harness, baselinePath) {
  const manifestPath = NodePath.join(scratch, "manifest.json");
  const output = NodePath.join(scratch, "native.json");
  await NodeFSP.writeFile(
    manifestPath,
    JSON.stringify({
      schema: "jones.server-parallelism.command/v1",
      file: process.execPath,
      args: [],
      runtimeForm: "source",
      build: "b".repeat(64),
    }),
  );
  const overrides = {
    "nativeQualification.ts": asModule(harness),
    "workerCommand.ts": asModule("export const minimalWorkerEnvironment = () => ({});"),
  };
  const result = cli(
    "./qualify.mjs",
    [manifestPath, output, binding.profile, ...(baselinePath ? [baselinePath] : [])],
    {
      TMPDIR: scratch,
      JONES_SP_SOURCE_SHA: source,
    },
    `
    import { registerHooks } from "node:module";
    const overrides = ${JSON.stringify(overrides)};
    registerHooks({ resolve(specifier, context, next) {
      const url = overrides[specifier.split("/").at(-1)];
      return url && context.parentURL?.endsWith("/qualify.mjs")
        ? { url, shortCircuit: true }
        : next(specifier, context);
    } });
  `,
  );
  NodeAssert.ifError(result.error);
  const receipt = JSON.parse(await NodeFSP.readFile(output, "utf8"));
  return { result, receipt };
}

NodeTest.test("qualify.mjs passes capped churn windows to the native harness", async (t) => {
  const scratch = await cliScratch(t);
  const baselinePath = NodePath.join(scratch, "baseline.json");
  const reference = baseline({ capped: [1_234, 2_345] });
  await NodeFSP.writeFile(baselinePath, JSON.stringify(reference));
  const { result, receipt } = await qualifyCli(
    scratch,
    `export async function runNativeQualification(options) {
      options.onShutdown();
      return { predicates: ${JSON.stringify(allNativePass)}, observedChurn: options.baselineChurn };
    }`,
    baselinePath,
  );
  NodeAssert.equal(result.status, 0, result.stderr);
  NodeAssert.equal(receipt.baselineUsable, true);
  NodeAssert.deepEqual(receipt.observedChurn, reference.cappedChurnWindows);
});

NodeTest.test(
  "qualify.mjs preserves nested errors and causes in the failure receipt",
  async (t) => {
    const { result, receipt } = await qualifyCli(
      await cliScratch(t),
      `export async function runNativeQualification() {
      throw new AggregateError([
        new Error("evidence drain failed"),
        new AggregateError([
          new Error("captured exit unavailable", { cause: new Error("observer disconnected") }),
        ], "shutdown failed"),
      ], "qualification failed");
    }`,
    );
    NodeAssert.equal(result.status, 1, result.stderr);
    NodeAssert.equal(receipt.outcome, "failed");
    NodeAssert.equal(
      receipt.error,
      [
        "AggregateError: qualification failed",
        "  - Error: evidence drain failed",
        "  - AggregateError: shutdown failed",
        "    - Error: captured exit unavailable",
        "      Caused by: Error: observer disconnected",
      ].join("\n"),
    );
  },
);

// Synthetic children leave the real CLI's command, evidence and retirement fan-in in place.
function mockCiCommands(
  { childProcess, fs, path, EventEmitter, PassThrough, syncBuiltinESMExports },
  { reference, nativePredicates, deterministicExit, nativeExit, missingChurn, unprovedCleanup },
) {
  let baselineIndex = 0;
  childProcess.spawn = (file, args, { env }) => {
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const write = (path, value) => fs.writeFileSync(path, JSON.stringify(value));
    let code = 0;
    if (args[0] === "--test") code = deterministicExit;
    else if (file === "vp" && args[0] === "test") code = 0;
    else
      switch (args[0].split("/").at(-1)) {
        case "source-command.mjs":
          write(args[2], {});
          break;
        case "baseline.mjs": {
          const index = baselineIndex++;
          const scratch = path.join(env.TMPDIR, `jones-sp-baseline-${index}`);
          if (!unprovedCleanup || index > 0) fs.mkdirSync(scratch);
          write(args[1], {
            ...reference,
            ...(missingChurn && index === 0 ? { cappedChurnWindows: undefined } : {}),
            profile: args[2],
            source: env.JONES_SP_SOURCE_SHA,
            scratch,
          });
          break;
        }
        case "qualify.mjs":
          code = nativeExit;
          write(args[2], {
            predicates: nativePredicates,
            outcome: Object.values(nativePredicates).includes(false) ? "failed" : "unknown",
            cleanupProved: true,
          });
          break;
        case "packaging-smoke.mjs":
          write(args[2], { outcome: "passed", cleanupProved: true });
          break;
        case "snapshot.mjs":
          write(args[1], { outcome: "passed" });
          break;
        default:
          throw new Error(`Unexpected fixture command ${args[0]}`);
      }
    process.nextTick(() => {
      child.stdout.end();
      child.stderr.end();
      child.emit("close", code, null);
    });
    return child;
  };
  syncBuiltinESMExports();
}

async function ciReceipt(t, scope, overrides = {}) {
  const scratch = await cliScratch(t);
  const output = NodePath.join(scratch, "reports");
  const platform = asModule(`
    export const Platform = { defaultValue: () => ${JSON.stringify(scope === "calibration" ? "linux" : "darwin")} };
    export const Architecture = { defaultValue: () => process.arch };
  `);
  const fixture = {
    reference: sampledBaseline(2),
    nativePredicates: { ...allNativePass, churnThroughput: "unknown" },
    deterministicExit: 0,
    nativeExit: 1,
    ...overrides,
  };
  const result = cli(
    "./ci-run.mjs",
    [output, scratch, scope],
    {
      TMPDIR: scratch,
      GITHUB_EVENT_NAME: "workflow_dispatch",
    },
    `
    import childProcess from "node:child_process";
    import * as fs from "node:fs";
    import * as path from "node:path";
    import { EventEmitter } from "node:events";
    import { PassThrough } from "node:stream";
    import { registerHooks, syncBuiltinESMExports } from "node:module";
    registerHooks({ resolve(specifier, context, next) {
      return specifier.endsWith("/HostProcess.ts") && context.parentURL?.endsWith("/ci-run.mjs")
        ? { url: ${JSON.stringify(platform)}, shortCircuit: true }
        : next(specifier, context);
    } });
    (${mockCiCommands.toString()})({ childProcess, fs, path, EventEmitter, PassThrough, syncBuiltinESMExports }, ${JSON.stringify(fixture)});
  `,
  );
  NodeAssert.ifError(result.error);
  const receipt = JSON.parse(
    await NodeFSP.readFile(NodePath.join(output, "qualification.json"), "utf8").catch((cause) => {
      throw new Error(`Qualification receipt unavailable: ${result.stderr}`, { cause });
    }),
  );
  return { result, receipt };
}

async function assertMatrixTallies(matrices) {
  NodeAssert.deepEqual(
    matrices.map(({ name }) => name),
    ["calibration-matrix-laptop", "calibration-matrix-vps"],
  );
  for (const entry of matrices) {
    const matrix = JSON.parse(await NodeFSP.readFile(entry.path, "utf8"));
    NodeAssert.equal(entry.name, `calibration-matrix-${matrix.profile}`);
    for (const field of ["usableBaselines", "expectedPairings", "predicates", "forms"])
      NodeAssert.deepEqual(entry[field], matrix[field], `${entry.name} ${field}`);
    NodeAssert.equal("pairings" in entry, false);
  }
}

NodeTest.test(
  "calibration CI records incomplete churn evidence without a definitive recommendation",
  async (t) => {
    const { result, receipt } = await ciReceipt(t, "calibration", { missingChurn: true });
    await assertMatrixTallies(receipt.matrices);
    NodeAssert.equal(receipt.matrices[0].complete, false);
    NodeAssert.equal(receipt.matrices[0].predicates.churnThroughput.unknown, 10);
    NodeAssert.equal(receipt.matrices[0].forms.churnDuration.everyWindow.unknown, 10);
    NodeAssert.equal(receipt.matrices[1].predicates.churnThroughput.unknown, 0);
    NodeAssert.deepEqual(receipt.matrices[0].recommendation.churnDuration, {
      result: "inconclusive",
      form: null,
    });
    NodeAssert.equal(receipt.outcome, "incomplete");
    NodeAssert.equal(result.status, 1, result.stderr);
  },
);

NodeTest.test(
  "calibration CI fails if the deterministic suite fails despite complete matrices",
  async (t) => {
    const { result, receipt } = await ciReceipt(t, "calibration", { deterministicExit: 1 });
    NodeAssert.ok(receipt.matrices.every((matrix) => matrix.complete));
    NodeAssert.equal(receipt.results.find((entry) => entry.name === "deterministic").code, 1);
    NodeAssert.equal(receipt.outcome, "incomplete");
    NodeAssert.equal(result.status, 1, result.stderr);
    NodeAssert.equal(receipt.predicates.cleanupProved, true);
  },
);

NodeTest.test(
  "calibration receipt proves cleanup only after all twelve baseline retirements",
  async (t) => {
    const { result, receipt } = await ciReceipt(t, "calibration");
    NodeAssert.equal(result.status, 0, result.stderr);
    NodeAssert.equal(receipt.outcome, "recorded");
    await assertMatrixTallies(receipt.matrices);
    NodeAssert.equal(receipt.reports.length, 12);
    NodeAssert.ok(receipt.reports.every((report) => report.cleanupProved));
    NodeAssert.equal(receipt.predicates?.cleanupProved, true);

    const unproved = await ciReceipt(t, "calibration", { unprovedCleanup: true });
    NodeAssert.equal(unproved.result.status, 1, unproved.result.stderr);
    NodeAssert.equal(unproved.receipt.predicates.cleanupProved, false);
  },
);

NodeTest.test(
  "hosted macOS absolute-only evidence excludes the comparative-only native exit",
  async (t) => {
    const { result, receipt } = await ciReceipt(t, "source-evidence");
    NodeAssert.equal(result.status, 1, result.stderr);
    NodeAssert.equal(receipt.predicates.commandsSucceeded, false);
    NodeAssert.equal(
      receipt.reports.find((entry) => entry.name === "native-source-laptop").interpretation
        .absoluteOnly,
      "passed",
    );
    NodeAssert.equal(receipt.ownerDecisionCandidates.hostedMacosAbsoluteOnly, "passed");

    for (const overrides of [
      { nativeExit: 2 },
      { deterministicExit: 1 },
      { nativePredicates: { ...allNativePass, churnThroughput: "unknown", normalTargets: false } },
    ]) {
      const { receipt } = await ciReceipt(t, "source-evidence", overrides);
      NodeAssert.equal(receipt.ownerDecisionCandidates.hostedMacosAbsoluteOnly, "failed");
    }
  },
);
