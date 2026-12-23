import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import * as NodeZlib from "node:zlib";
import {
  parseArtifactName,
  parseCaseArtifact,
  readArtifactEntries,
  unchangedFilesEvidence,
} from "./flake-census-artifact.mjs";
import {
  classifySchedule,
  classifyTests,
  hour,
  normalizeSignature,
  recoverCase,
  trackingFor,
} from "./flake-census-classify.mjs";
import { expectedSchedule, workflowSchedules } from "./flake-census-schedule.mjs";
import { censusOptions, runCensus } from "./flake-census.mjs";

const repo = "Jones-Systems/Jones-Code";
const shaA = "a".repeat(40);
const shaB = "b".repeat(40);
const shaC = "c".repeat(40);
const file = "apps/server/src/example.test.ts";
const testName = "shows the draft";
const signature = "TestTimeoutError: Test timed out in <duration> while waiting for click.";
const passed = new Set([JSON.stringify([file, testName])]);
const event = (overrides) => ({
  file,
  testName,
  signature,
  job: "test_server",
  attempt: 1,
  runId: 10,
  sha: shaA,
  main: false,
  recovery: null,
  ...overrides,
});

NodeTest.test("normalizes runner churn while preserving phase and assertion values", () => {
  const first =
    "\u001b[31mError: timed out after 15000ms during mount at http://127.0.0.1:45554/foo (c60da2ef-aa39-45a1-88c8-68b394f0fb75)\u001b[0m\n  at foo:31:28";
  const next =
    "Error: timed out after 5 s during mount at http://127.0.0.1:8234/foo (1a2ab2cd-aabb-4441-bbbc-111111111aaa)";
  NodeAssert.equal(normalizeSignature(first), normalizeSignature(next));
  NodeAssert.notEqual(
    normalizeSignature(first),
    normalizeSignature(next.replace("mount", "promotion")),
  );
  NodeAssert.notEqual(
    normalizeSignature("Error: expected 1, received 2"),
    normalizeSignature("Error: expected 1, received 3"),
  );
  NodeAssert.equal(
    normalizeSignature("Error at /home/runner/work/Jones-Code/Jones-Code/test.ts:9:4"),
    "Error at <repo>/test.ts:<line>:<column>",
  );
  NodeAssert.equal(normalizeSignature("  "), "Unknown test failure");
});

NodeTest.test("requires a later fresh pass on the exact tested SHA for same-run recovery", () => {
  const failure = event({ attempt: 2 });
  const report = { job: failure.job, sha: shaA, runId: failure.runId, attempt: 3, passed };
  for (const invalid of [
    { ...report, attempt: 2 },
    { ...report, sha: shaB },
    { ...report, runId: 11 },
    { ...report, job: "test_web" },
    { ...report, passed: new Set() },
  ]) {
    NodeAssert.equal(recoverCase(failure, [invalid], { sameRun: true }), null);
  }
  NodeAssert.equal(recoverCase(failure, [report], { sameRun: true }).type, "same-sha");
});

NodeTest.test(
  "allows adjacent main evidence only when the case passed and the file stayed unchanged",
  () => {
    const failure = event({ main: true });
    const next = { job: failure.job, runId: 11, sha: shaB, attempt: 1, passed };
    NodeAssert.equal(recoverCase(failure, [next], { sameRun: false, changedFiles: null }), null);
    NodeAssert.equal(
      recoverCase(failure, [next], { sameRun: false, changedFiles: new Set([file]) }),
      null,
    );
    NodeAssert.equal(
      recoverCase(failure, [next], { sameRun: false, changedFiles: new Set() }).type,
      "adjacent-main",
    );
    NodeAssert.deepEqual(
      unchangedFilesEvidence({
        status: "ahead",
        files: [{ filename: "other", previous_filename: file }],
      }),
      new Set(["other", file]),
    );
    NodeAssert.equal(unchangedFilesEvidence({ status: "diverged", files: [] }), null);
    NodeAssert.equal(
      unchangedFilesEvidence({
        status: "ahead",
        files: Array.from({ length: 300 }, (_, index) => ({ filename: `file-${index}` })),
      }),
      null,
    );
  },
);

NodeTest.test(
  "requires an independent run and tested SHA before confirming a recovered case",
  () => {
    const strong = event({ recovery: { type: "same-sha" } });
    const verdict = (...events) => classifyTests(events, [], []).tests[0];
    NodeAssert.equal(verdict(strong).status, "watch");
    NodeAssert.equal(verdict(strong, event({ attempt: 3 })).runCount, 1);
    NodeAssert.equal(verdict(strong, event({ sha: shaB })).status, "watch");
    NodeAssert.equal(verdict(strong, event({ runId: 11 })).status, "watch");
    NodeAssert.equal(verdict(event(), event({ runId: 11 })).status, "watch");
    NodeAssert.equal(verdict(event(), event({ runId: 11, sha: shaB })).status, "unknown");
    NodeAssert.equal(verdict(strong, event({ runId: 11, sha: shaB })).status, "confirmed");
    NodeAssert.equal(
      verdict(
        event({ main: true, recovery: { type: "adjacent-main" } }),
        event({ runId: 11, sha: shaB }),
      ).status,
      "confirmed",
    );
    NodeAssert.equal(
      verdict(event({ recovery: { type: "adjacent-main" } }), event({ runId: 11, sha: shaB }))
        .status,
      "watch",
    );
  },
);

NodeTest.test("groups by file, full test name, and signature", () => {
  const failures = [
    event({ recovery: { type: "same-sha" } }),
    event({ runId: 11, sha: shaB, file: "other.test.ts" }),
    event({ runId: 11, sha: shaB, testName: "another draft" }),
    event({ runId: 11, sha: shaB, signature: "Error: other" }),
  ];
  const { tests } = classifyTests(failures, [], []);
  NodeAssert.equal(tests.length, 4);
  NodeAssert.equal(tests.filter((item) => item.status === "watch").length, 1);
});

NodeTest.test(
  "raises a rate alert at 10% of at least 60 completed runs without confirmed cases",
  () => {
    const runs = (total, reruns) =>
      Array.from({ length: total }, (_, index) => ({
        conclusion: "success",
        attempt: index < reruns ? 2 : 1,
      }));
    const examine = (sample, cases = [], gaps = []) =>
      classifyTests(cases, sample, gaps).infrastructure;
    NodeAssert.equal(examine(runs(59, 6)).rateAlert, false);
    NodeAssert.equal(examine(runs(60, 5)).rateAlert, false);
    NodeAssert.equal(examine([...runs(59, 6), { attempt: 2, conclusion: null }]).rateAlert, false);
    NodeAssert.equal(examine(runs(60, 6)).rerunRate, 0.1);
    NodeAssert.equal(examine(runs(60, 6)).rateAlert, true);
    NodeAssert.equal(
      examine(runs(60, 6), [
        event({ recovery: { type: "same-sha" } }),
        event({ runId: 11, sha: shaB }),
      ]).rateAlert,
      false,
    );
    const gap = { runId: 10, attempt: 1, reason: "expired-test-case-artifact" };
    NodeAssert.deepEqual(examine([], [], [gap]).jobsWithoutCases, [gap]);
    NodeAssert.equal(examine([], [], [gap]).status, "alert");
  },
);

NodeTest.test("flags consecutive failed scheduled runs with a matching first failed step", () => {
  const now = Date.parse("2026-12-07T10:00:00Z");
  const run = (id, conclusion, ...reasons) => ({
    id,
    conclusion,
    reasons,
    createdAt: now + id,
    url: `run-${id}`,
  });
  const inspect = (...runs) => classifySchedule({ runs, expected: [], now });
  const old = run(1, "failure", "Native / bind pins");
  const match = run(2, "failure", "Native / bind pins", "Browser / tests");
  const different = run(3, "failure", "Native / upload");
  NodeAssert.equal(inspect(old, match).status, "broken");
  NodeAssert.equal(inspect(old, match).repeatedFailures[0].reason, "Native / bind pins");
  NodeAssert.equal(inspect(old, run(3, "success"), match).status, "clear");
  NodeAssert.equal(
    inspect(old, different, run(4, "failure", "Native / bind pins")).status,
    "clear",
  );
  NodeAssert.equal(inspect(old, match, run(3, "failure")).status, "unknown");
});

NodeTest.test("counts missing scheduled runs once the six-hour grace has elapsed", () => {
  const now = Date.parse("2026-12-07T12:00:00Z");
  const expected = [now - 30 * hour, now - 6 * hour, now - 6 * hour + 1];
  NodeAssert.equal(classifySchedule({ runs: [], expected, now }).missingCount, 2);
  NodeAssert.equal(classifySchedule({ runs: [], expected, now }).status, "broken");
  const late = { id: 1, createdAt: now - 5 * hour, reasons: [], conclusion: "success" };
  NodeAssert.equal(
    classifySchedule({ runs: [late], expected: expected.slice(0, 2), now }).missingCount,
    1,
  );
  NodeAssert.equal(
    classifySchedule({ runs: [late], expected: expected.slice(0, 2), now }).status,
    "clear",
  );
  NodeAssert.equal(
    classifySchedule({ runs: [], expected, now, missingKnown: false }).status,
    "unknown",
  );
});

NodeTest.test("reads default-branch cron mappings, timezones, and spring-forward changes", () => {
  const rules = workflowSchedules(`name: Daily
on:
  pull_request:
  schedule:
    - cron: '30 2 * MAR SUN'
      timezone: "America/New_York" # local
    - cron: "0,30 6 * * 1-5"
  workflow_dispatch:
jobs:
  schedule:
    name: ignored
`);
  NodeAssert.deepEqual(rules, [
    { cron: "30 2 * MAR SUN", timezone: "America/New_York" },
    { cron: "0,30 6 * * 1-5", timezone: "UTC" },
  ]);
  const actual = expectedSchedule(
    rules,
    Date.parse("2026-03-08T00:00:00Z"),
    Date.parse("2026-03-09T07:00:00Z"),
  );
  NodeAssert.deepEqual(
    actual.map((time) => new Date(time).toISOString()),
    ["2026-03-08T07:00:00.000Z", "2026-03-09T06:00:00.000Z", "2026-03-09T06:30:00.000Z"],
  );
  NodeAssert.deepEqual(workflowSchedules("on: [push, pull_request]"), []);
  NodeAssert.throws(
    () => workflowSchedules("on: {schedule: [{cron: '* * * * *'}]}"),
    /Unsupported/,
  );
  NodeAssert.throws(
    () => expectedSchedule([{ cron: "*/0 * * * *", timezone: "UTC" }], 0, 0),
    /Unsupported cron/,
  );
});

NodeTest.test("matches a stable issue marker and exact fixes references", () => {
  const issues = [
    { number: 12, body: "<!-- ci-flake: case-a -->", html_url: "issue-12" },
    { number: 20, body: "<!-- ci-flake: case-ab -->", html_url: "issue-20" },
  ];
  const pulls = [
    { body: "Fixes #120", html_url: "pull-1" },
    { body: "Refs #12", html_url: "pull-2" },
    { body: "Details.\n\nFixes #12", html_url: "pull-3" },
  ];
  NodeAssert.deepEqual(trackingFor("case-a", issues, pulls), {
    alreadyTracked: true,
    issues: ["issue-12"],
    pullRequests: ["pull-3"],
  });
  NodeAssert.deepEqual(trackingFor("case-a", [], pulls), {
    alreadyTracked: false,
    issues: [],
    pullRequests: [],
  });
});

function zipEntries(entries) {
  const locals = [];
  const directory = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const bytes = Buffer.from(text);
    const compressed = NodeZlib.deflateRawSync(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(Buffer.byteLength(name), 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(bytes.length, 24);
    central.writeUInt16LE(Buffer.byteLength(name), 28);
    central.writeUInt32LE(offset, 42);
    offset += local.length + Buffer.byteLength(name) + compressed.length;
    locals.push(local, Buffer.from(name), compressed);
    directory.push(central, Buffer.from(name));
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...directory, end]);
}

function caseArchive({
  runId = 10,
  attempt = 1,
  sha = shaA,
  command = "vp test",
  status = "passed",
  schema = "jones.ci-test-receipt/v1",
} = {}) {
  const testResults = [
    {
      name: `/home/runner/work/Jones-Code/Jones-Code/${file}`,
      assertionResults: [
        {
          fullName: testName,
          status,
          failureMessages:
            status === "failed"
              ? ["TestTimeoutError: Test timed out in 15000ms while waiting for click."]
              : [],
        },
      ],
    },
  ];
  const report = JSON.stringify({ testResults });
  const receipt = {
    schema,
    repository: repo,
    job: "test_server",
    run: String(runId),
    attempt: String(attempt),
    commit: sha,
    eventCommit: sha,
    command,
    outcome: status === "failed" ? "failure" : "success",
    reportSha256: NodeCrypto.createHash("sha256").update(report).digest("hex"),
  };
  return zipEntries({ "test-results.json": report, "test-receipt.json": JSON.stringify(receipt) });
}

NodeTest.test("bounds ZIP reads and verifies provenance and fresh per-file cache execution", () => {
  const artifact = parseArtifactName({ name: "test-cases-test_server-a1-s0" });
  const context = { repo, artifact, run: { id: 10, sha: shaC } };
  NodeAssert.equal(
    parseCaseArtifact(caseArchive({ status: "failed" }), context).failed[0].signature,
    signature,
  );
  NodeAssert.equal(parseCaseArtifact(caseArchive(), context).sha, shaA);
  // The v2 receipt a current run writes verifies the same way; an unknown schema never does.
  NodeAssert.equal(
    parseCaseArtifact(caseArchive({ schema: "jones.ci-test-receipt/v2" }), context).sha,
    shaA,
  );
  NodeAssert.equal(
    parseCaseArtifact(caseArchive({ schema: "jones.ci-test-receipt/v3" }), context).unknown,
    "unverified-test-receipt",
  );
  NodeAssert.equal(
    parseCaseArtifact(caseArchive({ runId: 11 }), context).unknown,
    "unverified-test-receipt",
  );
  NodeAssert.equal(
    parseCaseArtifact(zipEntries({ "test-receipt.json": "{}" }), context).unknown,
    "no-test-case-output",
  );
  NodeAssert.throws(
    () => readArtifactEntries(Buffer.from("bad"), ["test-results.json"]),
    /Missing ZIP directory/,
  );
  const cache = caseArchive({
    command: "node scripts/jones/ci/server-result-cache.mjs run-rollout",
  });
  const cachedFile = file.replace(/^apps\/server\//, "");
  const replay = { execution: "cached", producer: { run: "10", attempt: "1", commit: shaA } };
  NodeAssert.equal(
    parseCaseArtifact(cache, { ...context, laterExecution: { files: { [cachedFile]: replay } } })
      .passed.size,
    0,
  );
  const fresh = { ...replay, execution: "fresh" };
  NodeAssert.deepEqual(
    parseCaseArtifact(cache, { ...context, laterExecution: { files: { [cachedFile]: fresh } } })
      .passed,
    passed,
  );
});

NodeTest.test(
  "CLI options are bounded and the collector keeps earlier attempts and expired evidence distinct",
  async () => {
    NodeAssert.equal(censusOptions([]).maxRuns, 120);
    NodeAssert.equal(censusOptions(["--days", "14", "--json"]).days, 14);
    NodeAssert.throws(() => censusOptions(["--days", "15"]), /--days/);
    const options = censusOptions(["--max-runs", "2", "--repo", repo, "--workflow", "ci.yml"]);
    const now = Date.parse("2026-12-07T12:00:00Z");
    const rawRun = (id, attempts, conclusion) => ({
      id,
      run_attempt: attempts,
      head_sha: shaC,
      event: "pull_request",
      html_url: `https://github.test/runs/${id}`,
      conclusion,
      created_at: new Date(now - hour).toISOString(),
    });
    const failedJob = {
      name: "Test Server 1",
      conclusion: "failure",
      steps: [{ name: "Test", conclusion: "failure" }],
    };
    const get = async (path, params) => {
      switch (path) {
        case "":
          return { default_branch: "main" };
        case "/branches/main":
          return { commit: { sha: shaC } };
        case "/actions/workflows":
          return { workflows: [] };
        case "/actions/workflows/ci.yml/runs":
          return {
            total_count: 3,
            workflow_runs: [rawRun(10, 2, "success"), rawRun(11, 1, "failure")],
          };
        case "/actions/runs/10/attempts/1/jobs":
        case "/actions/runs/11/attempts/1/jobs":
          return { jobs: [failedJob] };
        case "/actions/runs/10/artifacts":
          return {
            artifacts: [
              { id: 100, name: "test-cases-test_server-a1-s0" },
              { id: 101, name: "test-cases-test_server-a2-s0" },
            ],
          };
        case "/actions/runs/11/artifacts":
          return { artifacts: [{ id: 102, name: "test-cases-test_server-a1-s0", expired: true }] };
        case "/actions/artifacts/100/zip":
          return caseArchive({ status: "failed" });
        case "/actions/artifacts/101/zip":
          return caseArchive({ attempt: 2 });
        case "/issues":
          NodeAssert.equal(params.labels, "ci-flake");
          return [];
        default:
          throw new Error(`Unexpected API path ${path}`);
      }
    };
    const output = await runCensus(options, { get, now });
    NodeAssert.equal(output.runs.truncated, true);
    NodeAssert.equal(output.tests[0].status, "watch");
    NodeAssert.equal(output.tests[0].occurrences[0].recovery.type, "same-sha");
    NodeAssert.equal(output.tests[0].alreadyTracked, false);
    NodeAssert.equal(
      output.infrastructure.jobsWithoutCases[0].reason,
      "expired-test-case-artifact",
    );
    NodeAssert.deepEqual(output.infrastructure.jobsWithoutCases[0].steps, ["Test"]);
  },
);
