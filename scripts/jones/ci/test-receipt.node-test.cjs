const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  decodeTestReceipt,
  executionModeFor,
  fileTimingsFromReport,
  serverShardCommand,
} = require("./test-receipt.cjs");
const { receipt } = require("./test-evidence.cjs");

const SERIAL =
  'vp run --filter t3 test --shard 3/8 --reporter=default --reporter=github-actions --outputFile.json="$RUNNER_TEMP/test-results.json"';
const PARALLEL = "node scripts/jones/ci/server-hosted-run.mjs --shard 3/8";
const FRESH = "2026-12-17T09:30:00.123Z";

const base = {
  repository: "Jones-Systems/Jones-Code",
  commit: "a".repeat(40),
  job: "test_server",
  outcome: "success",
};

test("a shard command is serial, parallel or neither, with its own shard", () => {
  assert.deepEqual(serverShardCommand(SERIAL), { mode: "serial", index: 3, count: 8 });
  assert.deepEqual(serverShardCommand(PARALLEL), { mode: "parallel", index: 3, count: 8 });
  for (const command of [
    undefined,
    null,
    "",
    PARALLEL + " --r2-manifest-path x",
    "node scripts/jones/ci/server-hosted-run.mjs --shard 0/8",
    "node scripts/jones/ci/server-hosted-run.mjs --shard 3/8; true",
    "node scripts/jones/ci/server-result-cache.mjs run-rollout --shard 3/8",
    "vp run --filter t3 test --shard 3/8",
    "vp run --filter t3 test --shard 3/8 --reporter=default && curl x",
  ])
    assert.equal(serverShardCommand(command), null, String(command));
});

test("only a test_server receipt has an execution mode", () => {
  assert.equal(executionModeFor("test_server", SERIAL), "serial");
  assert.equal(executionModeFor("test_server", PARALLEL), "parallel");
  assert.equal(executionModeFor("test_server", "vp run --filter t3 test"), null);
  assert.equal(executionModeFor("test_web", SERIAL), null);
  assert.equal(executionModeFor(undefined, PARALLEL), null);
});

test("a v1 receipt decodes with its mode read from the command and no freshness or timing", () => {
  const v1 = { ...base, schema: "jones.ci-test-receipt/v1", command: SERIAL };
  assert.deepEqual(decodeTestReceipt(v1), {
    version: 1,
    executionMode: "serial",
    freshProducedAt: null,
    fileTimings: null,
  });
  // A pull request shard from before v2 still decodes; it just is not main evidence.
  assert.equal(decodeTestReceipt({ ...v1, command: PARALLEL }).executionMode, "parallel");
  assert.equal(decodeTestReceipt({ ...v1, job: "test_web" }).executionMode, null);
});

test("a v2 receipt must agree with its own command and carry valid freshness and timings", () => {
  const v2 = {
    ...base,
    schema: "jones.ci-test-receipt/v2",
    command: PARALLEL,
    executionMode: "parallel",
    freshProducedAt: FRESH,
    fileTimings: { "apps/server/src/a.test.ts": 12, "apps/server/src/b.test.ts": 0 },
  };
  assert.deepEqual(decodeTestReceipt(v2), {
    version: 2,
    executionMode: "parallel",
    freshProducedAt: FRESH,
    fileTimings: v2.fileTimings,
  });
  assert.equal(decodeTestReceipt({ ...v2, fileTimings: null }).fileTimings, null);
  assert.equal(
    decodeTestReceipt({ ...v2, job: "test_web", executionMode: null, command: "vp test" })
      .executionMode,
    null,
  );
  const rejected = {
    "unknown schema": { schema: "jones.ci-test-receipt/v3" },
    "no schema": { schema: undefined },
    "mode disagrees with command": { executionMode: "serial" },
    "mode on a non-server job": { job: "test_web" },
    "missing mode": { executionMode: undefined },
    "missing freshProducedAt": { freshProducedAt: undefined },
    "local time": { freshProducedAt: "2026-12-17T10:30:00.123+01:00" },
    "no milliseconds": { freshProducedAt: "2026-12-17T09:30:00Z" },
    "impossible date": { freshProducedAt: "2026-02-30T09:30:00.000Z" },
    "number timestamp": { freshProducedAt: 1766000000000 },
    "array timings": { fileTimings: [] },
    "fractional timing": { fileTimings: { "a.test.ts": 1.5 } },
    "negative timing": { fileTimings: { "a.test.ts": -1 } },
    "string timing": { fileTimings: { "a.test.ts": "1" } },
    "timing over three hours": { fileTimings: { "a.test.ts": 3 * 60 * 60 * 1000 + 1 } },
    "absolute timing path": { fileTimings: { "/etc/passwd": 1 } },
    "escaping timing path": { fileTimings: { "../outside.test.ts": 1 } },
    "empty timing path": { fileTimings: { "": 1 } },
  };
  for (const [name, change] of Object.entries(rejected))
    assert.throws(() => decodeTestReceipt({ ...v2, ...change }), Error, name);
  for (const value of [null, undefined, "v1", 1, []])
    assert.throws(() => decodeTestReceipt(value), /not an object/, String(value));
});

test("file timings name every file inside the workspace once, or none", () => {
  const module = (name, startTime, endTime) => ({ name, startTime, endTime });
  const root = "/work/repo";
  const report = {
    testResults: [
      module("/work/repo/apps/server/src/b.test.ts", 1000, 1250.4),
      module("/work/repo/apps/server/src/a.test.ts", 1000, 1000),
    ],
  };
  assert.deepEqual(fileTimingsFromReport(report, root), {
    "apps/server/src/a.test.ts": 0,
    "apps/server/src/b.test.ts": 250,
  });
  const none = [
    [{}, "no results"],
    [{ testResults: [module("/work/repo/a.test.ts", 5, 4)] }, "ends before it starts"],
    [{ testResults: [module("/work/repo/a.test.ts", 1)] }, "no end"],
    [{ testResults: [module("/work/repo/a.test.ts", NaN, 4)] }, "not finite"],
    [{ testResults: [module("a.test.ts", 1, 2)] }, "relative name"],
    [{ testResults: [module("/elsewhere/a.test.ts", 1, 2)] }, "outside the workspace"],
    [{ testResults: [module("/work/repo", 1, 2)] }, "the workspace itself"],
    [
      { testResults: [module("/work/repo/a.test.ts", 1, 2), module("/work/repo/a.test.ts", 3, 4)] },
      "duplicate",
    ],
    [{ testResults: [{ startTime: 1, endTime: 2 }] }, "unnamed"],
  ];
  for (const [value, name] of none) assert.equal(fileTimingsFromReport(value, root), null, name);
});

function passing(names) {
  return JSON.stringify({
    numTotalTests: names.length,
    numPassedTests: names.length,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: names.map((name, index) => ({
      name,
      startTime: 1000 + index,
      endTime: 1100 + index * 3,
      assertionResults: [{ status: "passed" }],
    })),
  });
}

test("a new receipt is v2, frozen, and records mode, freshness and timing", () => {
  const made = receipt(passing(["/work/repo/apps/server/src/a.test.ts"]), {
    ...base,
    command: PARALLEL,
    workspaceRoot: "/work/repo",
    freshProducedAt: FRESH,
  });
  assert.equal(made.schema, "jones.ci-test-receipt/v2");
  assert.equal(made.executionMode, "parallel");
  assert.equal(made.freshProducedAt, FRESH);
  assert.deepEqual(made.fileTimings, { "apps/server/src/a.test.ts": 100 });
  // The caller's plumbing never leaks into the record, and a decoded receipt round-trips.
  assert.equal("workspaceRoot" in made, false);
  assert.deepEqual(decodeTestReceipt(JSON.parse(JSON.stringify(made))), {
    version: 2,
    executionMode: "parallel",
    freshProducedAt: FRESH,
    fileTimings: made.fileTimings,
  });
  assert.throws(() => {
    "use strict";
    made.freshProducedAt = "2026-12-18T00:00:00.000Z";
  }, TypeError);
  assert.equal(made.freshProducedAt, FRESH);
});

test("a new receipt stamps its own time, and a non-server or failed run has no mode or timing", () => {
  const before = Date.now();
  const stamped = receipt(passing(["/work/repo/a.test.ts"]), {
    ...base,
    job: "test_web",
    command: "vp test",
    workspaceRoot: "/work/repo",
  });
  assert.equal(stamped.executionMode, null);
  assert.ok(Date.parse(stamped.freshProducedAt) >= before - 1000);
  assert.ok(Date.parse(stamped.freshProducedAt) <= Date.now());
  assert.deepEqual(decodeTestReceipt(JSON.parse(JSON.stringify(stamped))).fileTimings, {
    "a.test.ts": 100,
  });
  const failed = receipt(null, { ...base, outcome: "failure", command: SERIAL });
  assert.equal(failed.executionMode, "serial");
  assert.equal(failed.fileTimings, null);
  assert.equal(failed.reportSha256, null);
  // A report outside the workspace records no timing rather than a partial one.
  const outside = receipt(passing(["/elsewhere/a.test.ts"]), {
    ...base,
    command: SERIAL,
    workspaceRoot: "/work/repo",
  });
  assert.equal(outside.fileTimings, null);
});
