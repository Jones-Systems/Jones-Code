const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { failures, LINUX_GATES, NATIVE_GATES, REQUIRED_JOBS } = require("./check-results.cjs");
const { receipt } = require("./test-evidence.cjs");

const green = () => {
  const results = Object.fromEntries(
    REQUIRED_JOBS.map((job) => [job, { result: "success", outputs: {} }]),
  );
  results.linux_changes.outputs = Object.fromEntries(
    Object.values(LINUX_GATES).map((key) => [key, "true"]),
  );
  results.native_changes.outputs = Object.fromEntries(
    Object.values(NATIVE_GATES).map((key) => [key, "true"]),
  );
  return results;
};

test("Check accepts green runs and only classifier-authorized skips across the entire server chain", () => {
  const results = green();
  assert.deepEqual(failures(results), []);
  for (const [job, output] of Object.entries(LINUX_GATES)) {
    results[job].result = "skipped";
    results.linux_changes.outputs[output] = "false";
  }
  for (const [job, output] of Object.entries(NATIVE_GATES)) {
    results[job].result = "skipped";
    results.native_changes.outputs[output] = "false";
  }
  assert.deepEqual(failures(results), []);
});

test("Check rejects every failed, cancelled, unknown or unexplained skipped job", () => {
  for (const name of REQUIRED_JOBS) {
    for (const result of ["failure", "cancelled", "skipped", "unknown", undefined]) {
      const results = green();
      results[name].result = result;
      assert.ok(failures(results).includes(name), `${name}: ${result}`);
    }
    const results = green();
    delete results[name];
    assert.ok(failures(results).includes(name), `missing ${name}`);
  }
  assert.ok(failures({ ...green(), unexpected: { result: "skipped" } }).includes("unexpected"));
});

test("an explicit false is insufficient when its classifier fails or is absent", () => {
  for (const [classifier, gates] of [
    ["linux_changes", LINUX_GATES],
    ["native_changes", NATIVE_GATES],
  ]) {
    for (const [job, output] of Object.entries(gates)) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        const results = green();
        results[job].result = "skipped";
        results[classifier] = { result, outputs: { [output]: "false" } };
        assert.ok(failures(results).includes(job));
      }
    }
  }
});

test("missing or malformed classifier decisions fail Check even when fallback jobs succeeded", () => {
  for (const [classifier, gates] of [
    ["linux_changes", LINUX_GATES],
    ["native_changes", NATIVE_GATES],
  ]) {
    for (const output of new Set(Object.values(gates))) {
      for (const value of [undefined, "", true, false, "unknown"]) {
        const results = green();
        results[classifier].outputs[output] = value;
        assert.ok(failures(results).includes(classifier), `${classifier}.${output}: ${value}`);
      }
    }
  }
});

test("the Darwin server job is required when selected and may skip only when selected out", () => {
  const job = "jones_darwin_server_tests";
  assert.equal(NATIVE_GATES[job], "darwin_server");
  const selected = green();
  selected[job].result = "failure";
  assert.deepEqual(failures(selected), [job]);
  const selectedOut = green();
  selectedOut[job].result = "skipped";
  selectedOut.native_changes.outputs.darwin_server = "false";
  assert.deepEqual(failures(selectedOut), []);
  const unexplained = green();
  unexplained[job].result = "skipped";
  assert.deepEqual(failures(unexplained), [job]);
});

test("workflow enrolls every required job in Check and keeps the cache pilot advisory", () => {
  const workflow = readFileSync(
    new URL("../../../.github/workflows/ci.yml", `file://${__filename}`),
    "utf8",
  );
  const jobs = Object.fromEntries(
    [...workflow.matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:\n|$(?![\s\S]))/gm)]
      .filter(
        ([, name]) => name !== "pull_request" && name !== "push" && name !== "workflow_dispatch",
      )
      .map(([, name, body]) => [name, body]),
  );
  assert.deepEqual(
    Object.keys(jobs)
      .filter((name) => name !== "check")
      .sort(),
    [...REQUIRED_JOBS, "server_cache_cold", "server_cache_warm"].sort(),
  );
  const needed = jobs.check
    .match(/needs:\s*\[([\s\S]*?)\]/)[1]
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  assert.deepEqual(needed.sort(), [...REQUIRED_JOBS].sort());
  assert.match(jobs.server_cache_cold, /inputs\.server_cache_pilot == true/);
  assert.match(jobs.server_cache_cold, /outputs\.server_cache_pilot == 'true'/);
  assert.match(jobs.server_cache_warm, /needs\.server_cache_cold\.result == 'success'/);
  assert.match(jobs.server_cache_warm, /needs\.test_server\.result == 'success'/);
  assert.match(jobs.test_server, /vars\.JONES_SERVER_RESULT_CACHE == 'on'/);
  assert.match(jobs.test_server, /outputs\.server_cache_eligible == 'true'/);
  assert.match(jobs.test_server, /steps\.result_restore\.outcome == 'success'/);
  assert.match(jobs.test_server, /lookup-only: \$\{\{ github\.event_name == 'push' \}\}/);
  assert.match(
    jobs.test_server,
    /restore-keys: \|\s+\$\{\{ steps\.result_cache\.outputs\.prefix \}\}\s+\$\{\{ steps\.result_cache\.outputs\.seed_key \}\}/,
  );
  assert.match(
    jobs.test_server,
    /JONES_RESULT_CACHE_READY: >-\s+\$\{\{ github\.event_name == 'pull_request' &&/,
  );
  assert.match(
    jobs.test_server,
    /\*test_receipt_upload[\s\S]*?id: result_seed\s+if: >-\s+\$\{\{ github\.event_name == 'push' && steps\.tests\.outcome == 'success'[\s\S]*?seed-main\s+- \*test_receipt_cleanup/,
  );
  assert.match(
    jobs.test_server,
    /else\n +echo "Running the server shard fresh\."\n +\$\{\{ env\.TEST_COMMAND \}\}/,
  );
  assert.doesNotMatch(jobs.server_timings, /vars\.JONES_SERVER_RESULT_CACHE/);
  for (const [job, output] of Object.entries(LINUX_GATES))
    assert.ok(jobs[job].includes(`needs.linux_changes.outputs.${output} != 'false'`), job);
  for (const [job, output] of Object.entries(NATIVE_GATES))
    assert.ok(jobs[job].includes(`needs.native_changes.outputs.${output} != 'false'`), job);
  assert.match(
    jobs.native_changes,
    /darwin_checkout: \$\{\{ steps\.detect\.outputs\.darwin_checkout \}\}/,
  );
  assert.match(
    jobs.jones_darwin_server_tests,
    /needs\.native_changes\.outputs\.darwin_checkout != 'false'/,
  );
  assert.doesNotMatch(jobs.lint, /needs:|\n    if:/);
  assert.doesNotMatch(jobs.native_enrollment_qualification, /needs:|\n    if:/);
  assert.match(jobs.test, /if: \$\{\{ !cancelled\(\) \}\}/);
  assert.match(jobs.test, /node --test --test-concurrency=1 scripts\/jones\/ci\/\*\.node-test\.\*/);
  for (const [job, packageName] of [
    ["test_desktop", "desktop"],
    ["test_mobile", "mobile"],
    ["test_client_runtime", "client-runtime"],
  ])
    assert.ok(jobs[job].includes(`vp run --filter @t3tools/${packageName} test`));
  assert.doesNotMatch(jobs.test_web, /matrix:|--shard/);
  assert.equal(
    jobs.test_web.match(/^ +TEST_COMMAND: (.+)$/m)?.[1],
    'vp run --filter @t3tools/web test --reporter=default --reporter=github-actions --reporter=json --outputFile.json="$RUNNER_TEMP/test-results.json"',
  );
  for (const node of ["24.22.1", "26.8.2"]) {
    assert.ok(jobs.native_enrollment_qualification.includes(node));
    assert.ok(jobs.native_enrollment_qualification_macos.includes(node));
  }
});

test("test evidence binds complete case counts and a digest to the run, and refuses unreported success", () => {
  const report = JSON.stringify({
    numTotalTests: 5,
    numPassedTests: 3,
    numFailedTests: 1,
    numPendingTests: 1,
  });
  const result = receipt(report, {
    outcome: "failure",
    run: "123",
    command: "vp run --filter @t3tools/web test --shard 1/2",
  });
  assert.equal(result.totalTests, 5);
  assert.equal(result.passedTests, 3);
  assert.equal(result.failedTests, 1);
  assert.equal(result.pendingTests, 1);
  assert.equal(result.run, "123");
  assert.match(result.reportSha256, /^[a-f0-9]{64}$/);
  assert.throws(() => receipt(null, { outcome: "success" }), /case report/);
  assert.equal(receipt(null, { outcome: "failure" }).reportSha256, null);
});

test("test evidence rejects a passing report with no cases or with an empty test file", () => {
  const module = (name, ...statuses) => ({
    name,
    assertionResults: statuses.map((status, index) => ({ title: `case ${index}`, status })),
  });
  const report = (testResults, counters = {}) =>
    JSON.stringify({
      numTotalTests: testResults.reduce((total, file) => total + file.assertionResults.length, 0),
      numPassedTests: 0,
      numFailedTests: 0,
      numPendingTests: 0,
      numTodoTests: 0,
      testResults,
      ...counters,
    });
  assert.throws(() => receipt(report([]), { outcome: "success" }), /at least one case/);
  assert.throws(
    () => receipt(JSON.stringify({ numPassedTests: 0 }), { outcome: "success" }),
    /at least one case/,
  );
  for (const testResults of [undefined, []]) {
    assert.throws(
      () => receipt(JSON.stringify({ numTotalTests: 1, testResults }), { outcome: "success" }),
      /at least one test module/,
    );
  }
  assert.throws(
    () => receipt(report([module("", "passed")]), { outcome: "success" }),
    /must name each test module/,
  );
  assert.throws(
    () =>
      receipt(
        JSON.stringify({
          numTotalTests: 1,
          testResults: [module("/repo/a.test.ts", "passed", "skipped")],
        }),
        { outcome: "success" },
      ),
    /does not match 2 collected cases/,
  );
  assert.throws(
    () =>
      receipt(report([module("/repo/a.test.ts", "passed"), module("/repo/scripts/b.test.mjs")]), {
        outcome: "success",
      }),
    (error) =>
      /must report cases/.test(error.message) &&
      error.message.includes("/repo/scripts/b.test.mjs") &&
      !error.message.includes("/repo/a.test.ts"),
  );
  // Skipped cases are still cases: a file whose cases are all gated is accepted.
  assert.equal(
    receipt(
      report([module("/repo/a.test.ts", "passed"), module("/repo/c.test.ts", "skipped")], {
        numPassedTests: 1,
        numPendingTests: 1,
      }),
      { outcome: "success" },
    ).totalTests,
    2,
  );
  assert.throws(
    () =>
      receipt(report([module("/repo/a.test.ts", "pending")], { numPendingTests: 1 }), {
        outcome: "success",
      }),
    /at least one passed case/,
  );
  assert.throws(
    () =>
      receipt(
        report([module("/repo/a.test.ts", "passed", "failed")], {
          numPassedTests: 1,
          numFailedTests: 1,
        }),
        { outcome: "success" },
      ),
    /no failed cases/,
  );
  assert.throws(
    () =>
      receipt(
        report([module("/repo/a.test.ts", "passed", undefined)], {
          numPassedTests: 1,
        }),
        { outcome: "success" },
      ),
    /invalid assertion status/,
  );

  const mixed = [module("/repo/a.test.ts", "passed", "pending", "skipped", "todo")];
  const counts = { numPassedTests: 1, numFailedTests: 0, numPendingTests: 2, numTodoTests: 1 };
  assert.equal(receipt(report(mixed, counts), { outcome: "success" }).totalTests, 4);
  for (const [counter, value] of Object.entries(counts))
    assert.throws(
      () => receipt(report(mixed, { ...counts, [counter]: value + 1 }), { outcome: "success" }),
      new RegExp(`Reported ${counter} does not match`),
    );

  // A failed run keeps its receipt whatever the report says, so the failure is recorded.
  assert.equal(receipt(report([module("/repo/b.test.mjs")]), { outcome: "failure" }).totalTests, 0);
});

function runNativeCompare(comparison) {
  const workflow = readFileSync(
    new URL("../../../.github/workflows/ci.yml", `file://${__filename}`),
    "utf8",
  );
  const gate = workflow.indexOf("\n  native_changes:\n");
  const runBlock = "\n        run: |\n";
  const start = workflow.indexOf(runBlock, gate);
  const end = workflow.indexOf("\n  mobile_native_static_analysis:", start);
  assert.ok(gate >= 0 && start > gate && end > start);
  const script = workflow.slice(start + runBlock.length, end).replace(/^ {10}/gm, "");
  const mockGitHub = `
    gh() {
      [[ "$1" == api && "$2" == repos/fixture/repository/compare/main...fixture && "$3" == --jq ]] || return 1
      jq -r "$4" <<< "$COMPARISON_FOR_TEST"
    }
  `;
  const scratch = mkdtempSync(join(tmpdir(), "jones-native-gate-"));
  const output = join(scratch, "outputs");
  try {
    execFileSync("bash", ["-c", mockGitHub + script], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        COMPARISON_FOR_TEST: JSON.stringify(comparison),
        DEFAULT_BRANCH: "main",
        EVENT_NAME: "workflow_dispatch",
        FORCE_NATIVE: "false",
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: "fixture/repository",
        GITHUB_SHA: "fixture",
        PR_NUMBER: "",
      },
    });
    return readFileSync(output, "utf8");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

for (const [name, comparison] of [
  ["missing", {}],
  ["null", { files: null }],
  ["object", { files: {} }],
]) {
  test(`Darwin stays selected when comparison files are ${name}`, () => {
    const output = runNativeCompare(comparison);
    assert.match(output, /^darwin_server=true$/m);
    assert.match(output, /^darwin_checkout=true$/m);
  });
}

test("a verified empty comparison can select Darwin out", () => {
  assert.match(runNativeCompare({ files: [] }), /^darwin_server=false$/m);
});

for (const path of [
  "apps/server/src/testUtils/gitConfig.setup.ts",
  "apps/server/src/testUtils/managedServiceEnv.setup.ts",
]) {
  test(`Darwin is selected by a change to ${path}`, () => {
    assert.match(runNativeCompare({ files: [{ filename: path }] }), /^darwin_server=true$/m);
  });
}

test("native lint gate skips only Swift E2E inputs while preserving production and enrollment inputs", () => {
  const workflow = readFileSync(
    new URL("../../../.github/workflows/ci.yml", `file://${__filename}`),
    "utf8",
  );
  const start = workflow.indexOf("          detect() {");
  const end = workflow.indexOf("\n  mobile_native_static_analysis:", start);
  assert.ok(start >= 0 && end > start);
  const script = workflow.slice(start, end).replace(/^ {10}/gm, "");
  const cases = [
    [["apps/mobile/e2e/xcuitest/PinWorkflowTests.swift"], false, false, false],
    [["apps/mobile/e2e/android/Workflow.kt"], true, false, false],
    [["apps/mobile/ios/T3Code/AppDelegate.swift"], true, false, false],
    [["apps/mobile/modules/t3-terminal/ios/Terminal.swift"], true, false, false],
    [["apps/mobile/.swiftlint.yml"], true, false, false],
    [["apps/mobile/Brewfile"], true, false, false],
    [["scripts/mobile-native-static-check.ts"], true, false, false],
    [["package.json"], true, true, true],
    [[".github/workflows/ci.yml"], true, true, true],
    [["pnpm-lock.yaml"], false, true, true],
    [["apps/server/package.json"], false, false, true],
    [["apps/server/src/jones/workspaceRetirement/DarwinFilesystem.ts"], false, false, true],
    [["apps/server/src/jones/workspaceRetirement/Qualification.testkit.ts"], false, false, true],
    [["apps/server/src/jones/workspaceLifecycle/ManagedCleanup.test.ts"], false, false, true],
    [["apps/server/src/jones/workspaceLifecycle/ManagedConsumer.testkit.ts"], false, false, true],
    [["apps/server/src/jones/workspaceRecreation/Native.ts"], false, false, true],
    [["apps/server/src/jones/workspaceRecreation/Native.test.ts"], false, false, true],
    [["apps/server/src/jones/workspaceRecreation/Native.testkit.ts"], false, false, true],
    [["apps/server/src/orchestration-v2/ProviderTurnStartService.test.ts"], false, false, true],
    [["apps/server/src/jones/orchestration/ProviderTurnStartService.test.ts"], false, false, true],
    [["apps/server/src/workspace/restoreMissingWorktree.ts"], false, false, true],
    [["apps/server/src/orchestration-v2/ProviderTurnStartService.ts"], false, false, false],
    [["apps/server/src/jones/workspaceLifecycle/Provenance.ts"], false, false, false],
    [["apps/server/src/jones/terminal/ShellIdlePrompt.ts"], false, false, true, false],
    [
      [
        "apps/server/src/jones/terminal/ShellIdlePrompt.ts",
        "apps/server/src/jones/workspaceRecreation/Native.ts",
      ],
      false,
      false,
      true,
    ],
    [["apps/server/src/jones/terminal/TerminalOutput.ts"], false, false, false],
    [
      ["apps/mobile/e2e/PinTests.swift", "apps/mobile/ios/T3Code/AppDelegate.swift"],
      true,
      false,
      false,
    ],
    [
      ["apps/mobile/e2e/PinTests.swift", "apps/server/src/jones/workstreams/enrollment/store.ts"],
      false,
      true,
      false,
    ],
  ];
  const scratch = mkdtempSync(join(tmpdir(), "jones-native-gate-"));
  try {
    for (const [paths, mobile, enrollment, darwinServer, checkout = darwinServer] of cases) {
      // Both names of a rename arrive as separate paths, including a production
      // file moved into e2e. Exercise the actual workflow shell, not a copied regex.
      execFileSync("bash", ["-c", 'set -euo pipefail; paths="$PATHS_FOR_TEST";\n' + script], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATHS_FOR_TEST: paths.join("\n"),
          GITHUB_OUTPUT: join(scratch, "outputs"),
        },
      });
      const output = readFileSync(join(scratch, "outputs"), "utf8");
      rmSync(join(scratch, "outputs"));
      assert.match(output, new RegExp(`^mobile=${mobile}$`, "m"), paths.join(", "));
      assert.match(output, new RegExp(`^enrollment=${enrollment}$`, "m"), paths.join(", "));
      assert.match(output, new RegExp(`^darwin_server=${darwinServer}$`, "m"), paths.join(", "));
      assert.match(output, new RegExp(`^darwin_checkout=${checkout}$`, "m"), paths.join(", "));
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
