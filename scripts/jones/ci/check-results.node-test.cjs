const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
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

test("Linux enrollment skips only when both classifiers select it out", () => {
  const job = "native_enrollment_qualification";
  const results = green();
  results[job].result = "skipped";
  results.native_changes.outputs.enrollment = "false";
  assert.deepEqual(failures(results), [job]);

  results.linux_changes.outputs.test_server = "false";
  assert.deepEqual(failures(results), []);
  results.linux_changes.result = "failure";
  assert.ok(failures(results).includes(job));

  results.linux_changes.result = "success";
  results.native_changes.outputs.enrollment = "true";
  assert.deepEqual(failures(results), [job]);
});

test("Check requires the active Typecheck route and authorizes a skip from the classifier", () => {
  for (const [active, inactive] of [
    ["typecheck", "typecheck_writer"],
    ["typecheck_writer", "typecheck"],
  ]) {
    const results = green();
    results.linux_changes.outputs[inactive] = "false";
    results[inactive].result = "skipped";
    assert.deepEqual(failures(results), []);

    results[active].result = "skipped";
    assert.deepEqual(failures(results), [active]);
  }
});

// The suites a main push or manual run must run in full, and the jobs that carry them.
const FULL_MAIN_JOBS = [
  "build",
  "test_swap_cli",
  "test_web",
  "test_server",
  "test_desktop",
  "test_mobile",
  "test_client_runtime",
  "rust",
  "release_smoke",
];

function onEvent(event, replay, change = () => {}) {
  const results = green();
  results.linux_changes.outputs.main_tree_replay = replay;
  change(results);
  return failures(results, { event });
}

function selectOut(results, job) {
  results[job].result = "skipped";
  results.linux_changes.outputs[LINUX_GATES[job]] = "false";
}

test("a main push or manual run cannot select out a full suite unless it declared an exact-tree replay", () => {
  for (const event of ["push", "workflow_dispatch", "schedule", "merge_group"]) {
    assert.deepEqual(onEvent(event, "false"), [], event);
    for (const job of FULL_MAIN_JOBS)
      assert.deepEqual(
        onEvent(event, "false", (results) => selectOut(results, job)),
        [job],
        `${event} ${job}`,
      );
    // The same skip is still the classifier's to make for a job outside the full set.
    assert.deepEqual(
      onEvent(event, "false", (results) => selectOut(results, "test_web_install_rehearsal")),
      [],
      event,
    );
  }
  // A pull request keeps its narrowed selection.
  assert.deepEqual(
    onEvent("pull_request", "false", (r) => FULL_MAIN_JOBS.forEach((job) => selectOut(r, job))),
    [],
  );
  // Without an event the legacy rules apply unchanged, with no replay output at all.
  const legacy = green();
  FULL_MAIN_JOBS.forEach((job) => selectOut(legacy, job));
  assert.deepEqual(failures(legacy), []);
  assert.deepEqual(failures(legacy, {}), []);
});

test("an exact-tree replay on a push selects out every full suite and nothing else", () => {
  const replayAll = (results) => FULL_MAIN_JOBS.forEach((job) => selectOut(results, job));
  assert.deepEqual(onEvent("push", "true", replayAll), []);
  assert.deepEqual(onEvent("push", "true"), [], "a replay whose jobs all ran is still green");
  // The replayed jobs may skip only on an explicit false from a successful classifier.
  assert.deepEqual(
    onEvent("push", "true", (results) => {
      replayAll(results);
      results.linux_changes.outputs.test_server = "true";
    }).sort(),
    ["test_server"],
  );
  assert.ok(
    onEvent("push", "true", (results) => {
      replayAll(results);
      results.linux_changes.result = "failure";
    }).includes("linux_changes"),
  );
  // A replay never excuses an unselected skip, a failure, Typecheck, Lint, Test or native jobs.
  for (const job of ["lint", "test", "typecheck_writer", "mobile_native_static_analysis"])
    for (const result of ["failure", "cancelled", "skipped"])
      assert.ok(
        onEvent("push", "true", (results) => {
          replayAll(results);
          results[job].result = result;
        }).includes(job),
        `${job}: ${result}`,
      );
  for (const job of FULL_MAIN_JOBS)
    for (const result of ["failure", "cancelled"])
      assert.deepEqual(
        onEvent("push", "true", (results) => {
          replayAll(results);
          results[job].result = result;
        }),
        [job],
        `${job}: ${result}`,
      );
  // Selecting a suite out through Linux selection leaves the Linux enrollment follow-up as
  // the classifiers already govern it: it may skip only when the native classifier agrees.
  assert.deepEqual(
    onEvent("push", "true", (results) => {
      replayAll(results);
      results.native_enrollment_qualification.result = "skipped";
    }),
    ["native_enrollment_qualification"],
  );
  assert.deepEqual(
    onEvent("push", "true", (results) => {
      replayAll(results);
      results.native_enrollment_qualification.result = "skipped";
      results.native_changes.outputs.enrollment = "false";
    }),
    [],
  );
});

test("only a push can claim a replay, and every event must say whether it did", () => {
  const replayAll = (results) => FULL_MAIN_JOBS.forEach((job) => selectOut(results, job));
  for (const event of ["workflow_dispatch", "pull_request", "schedule", "merge_group"]) {
    assert.deepEqual(onEvent(event, "true"), ["linux_changes"], event);
    assert.ok(onEvent(event, "true", replayAll).includes("linux_changes"), event);
  }
  // A manual run that claims a replay also loses the skips it claimed.
  assert.ok(onEvent("workflow_dispatch", "true", replayAll).includes("test_server"));
  for (const claim of [undefined, "", "TRUE", "True", "yes", "1", true, false, null, "off"])
    for (const event of ["push", "workflow_dispatch", "pull_request"])
      assert.ok(onEvent(event, claim).includes("linux_changes"), `${event}: ${String(claim)}`);
  // A classifier that never reported the claim, or never ran, cannot be trusted either.
  const missing = green();
  assert.ok(failures(missing, { event: "push" }).includes("linux_changes"));
  delete missing.linux_changes;
  assert.ok(failures(missing, { event: "push" }).includes("linux_changes"));
  // Callers that name no event keep the earlier contract.
  assert.deepEqual(failures(green()), []);
});

test("the Check command applies the workflow event to a replay claim", () => {
  const run = (event, replay, change = () => {}) => {
    const results = green();
    results.linux_changes.outputs.main_tree_replay = replay;
    change(results);
    return spawnSync(process.execPath, [join(__dirname, "check-results.cjs")], {
      env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: event, RESULTS: JSON.stringify(results) },
      encoding: "utf8",
    });
  };
  const replayAll = (results) => FULL_MAIN_JOBS.forEach((job) => selectOut(results, job));
  assert.equal(run("push", "true", replayAll).status, 0);
  assert.equal(run("push", "false").status, 0);
  const skipped = run("push", "false", replayAll);
  assert.equal(skipped.status, 1);
  assert.match(skipped.stderr, /Required jobs did not pass: .*test_server/);
  const dispatched = run("workflow_dispatch", "true", replayAll);
  assert.equal(dispatched.status, 1);
  assert.match(dispatched.stderr, /Required jobs did not pass: .*linux_changes/);
  assert.equal(run("pull_request", "false", replayAll).status, 0);
});

function workflowJobs() {
  const workflow = readFileSync(
    new URL("../../../.github/workflows/ci.yml", `file://${__filename}`),
    "utf8",
  );
  return Object.fromEntries(
    [...workflow.matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:\n|$(?![\s\S]))/gm)]
      .filter(
        ([, name]) => name !== "pull_request" && name !== "push" && name !== "workflow_dispatch",
      )
      .map(([, name, body]) => [name, body]),
  );
}

test("workflow enrolls every required job in Check and keeps timing and cache jobs advisory", () => {
  const jobs = workflowJobs();
  assert.deepEqual(
    Object.keys(jobs)
      .filter((name) => name !== "check")
      .sort(),
    [
      ...REQUIRED_JOBS,
      "server_cache_cold",
      "server_cache_warm",
      "server_r2_publisher",
      "server_timings",
    ].sort(),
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
  assert.match(jobs.test_server, /^    runs-on: ubuntu-24\.04$/m);
  assert.equal(
    jobs.linux_changes.match(/^ +INPUT_SERVER_SHARDS: (.+)$/m)?.[1],
    "${{ inputs.server_shards || '8' }}",
  );
  assert.match(jobs.test_server, /vars\.JONES_SERVER_RESULT_CACHE == 'on'/);
  assert.match(jobs.test_server, /outputs\.server_cache_eligible == 'true'/);
  assert.match(
    jobs.test_server,
    /\*test_receipt_upload[\s\S]*?id: result_seed\s+if: >-\s+\$\{\{ github\.event_name == 'push' && steps\.tests\.outcome == 'success'[\s\S]*?seed-main\s+- \*test_receipt_cleanup/,
  );
  assert.match(
    jobs.test_server,
    /else\n +echo "Running the server shard fresh\."\n +\$\{\{ env\.TEST_COMMAND \}\}/,
  );
  assert.doesNotMatch(jobs.server_timings, /vars\.JONES_SERVER_RESULT_CACHE/);
  for (const job of ["linux_changes", "server_timings"]) {
    assert.match(jobs[job], /uses: actions\/setup-node@/);
    assert.doesNotMatch(jobs[job], /uses: voidzero-dev\/setup-vp@/);
  }
  for (const [job, output] of Object.entries(LINUX_GATES)) {
    const gate = job === "typecheck_writer" ? "== 'true'" : "!= 'false'";
    assert.ok(jobs[job].includes(`needs.linux_changes.outputs.${output} ${gate}`), job);
  }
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
  assert.match(jobs.native_enrollment_qualification, /needs: \[native_changes, linux_changes\]/);
  assert.match(
    jobs.native_enrollment_qualification,
    /needs\.native_changes\.outputs\.enrollment != 'false' \|\| needs\.linux_changes\.outputs\.test_server != 'false'/,
  );
  assert.match(jobs.test, /if: \$\{\{ !cancelled\(\) \}\}/);
  assert.match(jobs.test, /node --test scripts\/jones\/ci\/\*\.node-test\.\*/);
  assert.match(
    jobs.linux_changes,
    /^      test_swap_cli: \$\{\{ steps\.detect\.outputs\.test_swap_cli \}\}$/m,
  );
  assert.match(jobs.test, /- &test_checkout\n        name: Checkout/);
  assert.match(jobs.test_swap_cli, /- \*test_checkout\n/);
  assert.match(
    jobs.test_swap_cli,
    /working-directory: apps\/server-swap-cli\n        run: npm test$/m,
  );
  for (const [job, packageName] of [
    ["test_desktop", "desktop"],
    ["test_mobile", "mobile"],
    ["test_client_runtime", "client-runtime"],
  ])
    assert.ok(jobs[job].includes(`vp run --filter @t3tools/${packageName} test`));
  assert.match(jobs.test_web, /name: Test Web \$\{\{ matrix\.shard \}\}/);
  assert.match(jobs.test_web, /fail-fast: false/);
  assert.match(jobs.test_web, /shard: \[1, 2, 3, 4\]/);
  assert.equal(
    jobs.test_web.match(/^ +TEST_COMMAND: (.+)$/m)?.[1],
    'vp run --filter @t3tools/web test --shard ${{ matrix.shard }}/${{ strategy.job-total }} --reporter=default --reporter=github-actions --reporter=json --outputFile.json="$RUNNER_TEMP/test-results.json"',
  );
  const rehearsal = jobs.test_web_install_rehearsal;
  assert.match(
    rehearsal,
    /vp run --filter @t3tools\/web test "\$GITHUB_WORKSPACE\/apps\/web\/src\/jones\/installStatus\/InstallStatusPanel\.rehearsal\.browser\.test\.tsx" /,
  );
  assert.doesNotMatch(rehearsal, /matrix:|--shard/);
  assert.match(rehearsal, /\*web_verify_chromium/);
  for (const node of ["24.22.1", "26.15.1"]) {
    assert.ok(jobs.native_enrollment_qualification.includes(node));
    assert.ok(jobs.native_enrollment_qualification_macos.includes(node));
  }
});

function step(job, name) {
  const found = job.match(
    new RegExp(
      `^      - name: ${name}\\n([\\s\\S]*?)(?=^      - name: |^      # |(?![\\s\\S]))`,
      "m",
    ),
  );
  assert.ok(found, name);
  return found[1];
}

test("the workflow classifies main replay in Linux Changes and records the qualified tree in Check", () => {
  const jobs = workflowJobs();
  assert.match(
    jobs.linux_changes,
    /^      main_tree_replay: \$\{\{ steps\.detect\.outputs\.main_tree_replay \}\}$/m,
  );
  const select = step(jobs.linux_changes, "Select Linux jobs");
  assert.match(select, /id: detect/);
  assert.match(select, /^ +JONES_MAIN_TREE_REPLAY: \$\{\{ vars\.JONES_MAIN_TREE_REPLAY \}\}$/m);
  assert.match(select, /run: node scripts\/jones\/ci\/linux-changes\.cjs$/m);
  // Replay reads Actions metadata with the job's own read token and has no write authority.
  assert.match(jobs.linux_changes, /^      actions: read$/m);
  assert.match(jobs.linux_changes, /^      contents: read$/m);
  assert.doesNotMatch(jobs.linux_changes, /id-token|: write/);
  // Only the classifier and the Check marker read the kill switch; no suite runs under it.
  for (const [name, body] of Object.entries(jobs))
    if (name !== "linux_changes" && name !== "check")
      assert.doesNotMatch(body, /JONES_MAIN_TREE_REPLAY/, name);

  const names = [...jobs.check.matchAll(/^      - name: (.+)$/gm)].map((match) => match[1]);
  const required = names.indexOf("Require selected jobs to pass");
  assert.deepEqual(names.slice(required), [
    "Require selected jobs to pass",
    "Require transfer measurements",
    "Record the qualified pull request tree",
    "Upload the qualified pull request tree",
  ]);
  // A missing measurement artifact fails Check before the marker exists. The step runs whenever
  // the server shards were selected, and only after check-results accepted them.
  const transfer = step(jobs.check, "Require transfer measurements");
  assert.match(
    transfer,
    /^ +if: \$\{\{ needs\.linux_changes\.outputs\.test_server != 'false' \}\}$/m,
  );
  assert.match(transfer, /uses: actions\/download-artifact@[0-9a-f]{40} # v\d+$/m);
  assert.match(transfer, /^ +name: thread-transfer-results$/m);
  assert.doesNotMatch(transfer, /continue-on-error/);
  assert.match(jobs.test_server, /^ +name: thread-transfer-results$/m);
  // The marker steps follow those passing steps, and no later step can fail Check.
  const record = step(jobs.check, "Record the qualified pull request tree");
  assert.match(record, /id: tested_tree/);
  assert.match(record, /^ +continue-on-error: true$/m);
  assert.match(record, /^ +RESULTS: \$\{\{ toJSON\(needs\) \}\}$/m);
  assert.match(record, /run: node scripts\/jones\/ci\/main-tree-replay\.cjs marker$/m);
  for (const condition of [
    "github.event_name == 'pull_request'",
    "github.repository == 'Jones-Systems/Jones-Code'",
    "github.event.pull_request.head.repo.full_name == github.repository",
    "github.event.pull_request.base.ref == github.event.repository.default_branch",
    "vars.JONES_MAIN_TREE_REPLAY != 'off'",
  ])
    assert.ok(record.includes(condition), condition);
  const upload = step(jobs.check, "Upload the qualified pull request tree");
  assert.match(upload, /^ +if: \$\{\{ steps\.tested_tree\.outputs\.marker_name != '' \}\}$/m);
  assert.match(upload, /^ +continue-on-error: true$/m);
  assert.match(upload, /uses: actions\/upload-artifact@[0-9a-f]{40} # v\d+$/m);
  assert.match(upload, /^ +name: \$\{\{ steps\.tested_tree\.outputs\.marker_name \}\}$/m);
  assert.match(upload, /^ +path: \$\{\{ steps\.tested_tree\.outputs\.marker_path \}\}$/m);
  assert.match(upload, /^ +if-no-files-found: error$/m);
  assert.match(upload, /^ +retention-days: 2$/m);
  // A fork pull request, which has no secrets and no write token, can never reach the marker, and
  // Check itself holds no secret or elevated permission.
  assert.doesNotMatch(jobs.check, /secrets\.|id-token|: write/);
});

test("Typecheck grants OIDC only to the canonical writer and shares one checkout bootstrap", () => {
  const jobs = workflowJobs();
  const mainPush =
    /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' &&\s+github\.repository == 'Jones-Systems\/Jones-Code'/;
  assert.match(jobs.typecheck_writer, mainPush);
  assert.match(jobs.linux_changes, mainPush);
  assert.match(jobs.linux_changes, /vars\.JONES_TASK_CACHE_URL != ''/);
  assert.match(
    jobs.linux_changes,
    /secrets\.T3_TASK_CACHE_READ_TOKEN != '' && 'true' \|\| 'false'/,
  );
  assert.match(
    jobs.typecheck_writer,
    /\n    permissions:\n      contents: read\n      id-token: write\n/,
  );
  assert.match(jobs.typecheck_writer, /mode: read-write/);
  assert.doesNotMatch(jobs.typecheck, /id-token:|mode: read-write/);
  assert.match(jobs.typecheck, /github\.event_name == 'pull_request'/);
  assert.match(
    jobs.typecheck,
    /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/,
  );
  assert.match(
    jobs.typecheck,
    /github\.actor != 'dependabot\[bot\]' && github\.event\.pull_request\.user\.login != 'dependabot\[bot\]'/,
  );
  assert.match(
    jobs.typecheck,
    /vars\.JONES_TASK_CACHE_URL != '' && secrets\.T3_TASK_CACHE_READ_TOKEN \|\| ''/,
  );
  assert.match(jobs.typecheck, /- &typecheck_checkout\n        name: Checkout/);
  assert.match(jobs.typecheck_writer, /- \*typecheck_checkout\n/);
  assert.doesNotMatch(jobs.typecheck_writer, /JONES_CHECKOUT_DEPTH:/);
  for (const [name, job] of Object.entries(jobs)) {
    if (name === "typecheck" || name === "typecheck_writer") {
      assert.match(job, /uses: \.\/\.github\/actions\/jones-setup-task-cache/);
    } else {
      assert.doesNotMatch(job, /uses: \.\/\.github\/actions\/jones-setup-task-cache/);
    }
  }
});

test("only the desktop build and desktop test jobs provision Electron", () => {
  const jobs = workflowJobs();
  for (const job of ["lint", "typecheck", "typecheck_writer", "test"])
    assert.doesNotMatch(jobs[job], /ensure:electron|cache_electron|~\/\.cache\/electron/);
  assert.match(jobs.build, /&cache_electron[\s\S]+path: ~\/\.cache\/electron/);
  assert.match(jobs.test_desktop, /\*cache_electron/);
  for (const job of ["build", "test_desktop"])
    assert.match(jobs[job], /vp run --filter @t3tools\/desktop ensure:electron/);
});

test("server shards enter result-cache rollout only on a verified PR archive hit and skip cold seed restores", () => {
  const job = workflowJobs().test_server;
  const steps = job.split(/^      - /m);
  const restores = steps.filter((step) => step.includes("uses: actions/cache/restore@"));
  assert.equal(restores.length, 1);
  const [pr] = restores;
  assert.match(pr, /continue-on-error: true/);
  assert.match(pr, /timeout-minutes: 2\b/);
  assert.match(pr, /SEGMENT_DOWNLOAD_TIMEOUT_MINS: "1"/);
  assert.match(pr, /path: \$\{\{ env\.JONES_RESULT_CACHE_PATH \}\}/);
  assert.match(pr, /if: steps\.result_cache\.outcome == 'success'/);
  assert.match(pr, /key: \$\{\{ steps\.result_cache\.outputs\.key \}\}/);
  assert.match(pr, /lookup-only: \$\{\{ github\.event_name == 'push' \}\}/);
  assert.match(pr, /restore-keys: \$\{\{ steps\.result_cache\.outputs\.prefix \}\}$/m);
  assert.doesNotMatch(pr, /seed_key/);
  assert.equal(
    steps.find((step) => step.includes("id: seed_restore\n")),
    undefined,
  );
  assert.equal(
    steps.find((step) => step.includes("id: seed_check\n")),
    undefined,
  );
  const check = steps.find((step) => step.includes("id: result_check\n"));
  assert.ok(check.includes("if: steps.result_restore.outcome == 'success'"));
  assert.match(check, /continue-on-error: true/);
  for (const output of ["cache-primary-key", "cache-matched-key", "cache-hit"])
    assert.ok(check.includes(`steps.result_restore.outputs.${output}`));
  const prChecked =
    "github.event_name == 'pull_request' && steps.result_check.outcome == 'success'";
  const canSeed =
    "steps.result_check.outputs.miss == 'true' && steps.result_budget.outputs.allow_save == 'true'";
  const budget = steps.find((step) => step.includes("id: result_budget\n"));
  assert.equal(
    budget.match(/if: >-\s+\$\{\{ ([^}]+) \}\}/)[1].replace(/\s+/g, " "),
    "steps.result_check.outcome == 'success' && ((github.event_name == 'pull_request' && steps.result_check.outputs.key != '') || (github.event_name == 'push' && steps.result_check.outputs.miss == 'true'))",
  );
  // Only an existing verified PR archive hit enters per-file run-rollout;
  // cold PR misses fall through to the single-invocation hosted runner.
  const ready = job.match(/JONES_RESULT_CACHE_READY: >-\s+\$\{\{ ([^}]+) \}\}/)[1];
  assert.equal(ready.replace(/\s+/g, " "), prChecked + " && steps.result_check.outputs.key != ''");
  assert.match(
    job,
    /JONES_RESULT_CACHE_RESTORED_KEY: \$\{\{ steps\.result_check\.outputs\.key \}\}/,
  );
  assert.match(
    job,
    /node scripts\/jones\/ci\/server-hosted-run\.mjs --shard \$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\}/,
  );
  const main = steps.find((step) => step.includes("id: result_seed\n"));
  assert.ok(main.replace(/\s+/g, " ").includes(canSeed));
  const save = steps.find((step) => step.includes("uses: actions/cache/save@"));
  assert.match(save, /steps\.result_budget\.outputs\.allow_save == 'true'/);
  assert.match(save, /steps\.tests\.outputs\.save_cache == 'true'/);
  assert.match(save, /key: \$\{\{ steps\.result_cache\.outputs\.key \}\}/);
});

test("the workflow distinguishes prefix hits, clean misses and unusable result archives", (t) => {
  const job = workflowJobs().test_server;
  const checkStep = job.split(/^      - /m).find((step) => step.includes("id: result_check\n"));
  const block = checkStep.match(/run: \|\n((?: {10}.*\n)+)/)[1];
  const script = block.replace(/^ {10}/gm, "");
  const scratch = mkdtempSync(join(tmpdir(), "jones-result-restore-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const dir = join(scratch, "cache");
  mkdirSync(dir);
  const output = join(scratch, "output");
  const prefix = "pr-42-shard-";
  const pr = { EXPECTED_KEY: prefix + "2-1", PR_PREFIX: prefix };
  const seed = { EXPECTED_KEY: "main-sample", PR_PREFIX: "" };
  const check = (source, matched, overrides = {}) => {
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-e", "-c", script], {
      cwd: join(__dirname, "../../.."),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_OUTPUT: output,
        JONES_RESULT_CACHE_PATH: dir,
        PRIMARY_KEY: source.EXPECTED_KEY,
        MATCHED_KEY: matched,
        CACHE_HIT: matched ? String(matched === source.EXPECTED_KEY) : "",
        ...source,
        ...overrides,
      },
    });
    const decision = readFileSync(output, "utf8").trim();
    if (result.status === 0) return decision;
    assert.equal(decision, "");
    assert.match(result.stderr, /Error:/);
    return "fresh";
  };
  const writeReceipt = (key) =>
    writeFileSync(
      join(dir, "server-result-receipt.json"),
      JSON.stringify({ schema: "jones.server-result-cache/v1", key, files: {} }),
    );
  assert.equal(check(pr, ""), "miss=true");
  assert.equal(check(seed, ""), "miss=true");
  assert.equal(check(pr, "", { PRIMARY_KEY: "", CACHE_HIT: "false" }), "fresh");
  assert.equal(check(seed, seed.EXPECTED_KEY, { GITHUB_EVENT_NAME: "push" }), "key=main-sample");
  writeFileSync(join(dir, ".partial"), "");
  assert.equal(check(pr, ""), "fresh");
  assert.equal(check(seed, ""), "fresh");
  rmSync(join(dir, ".partial"));
  writeReceipt(prefix + "invalid");
  assert.equal(check(pr, prefix + "invalid"), "fresh");
  writeReceipt(prefix + "1-1");
  assert.equal(check(pr, prefix + "1-1"), "key=" + prefix + "1-1");
  assert.equal(check(pr, pr.EXPECTED_KEY), "fresh");
  writeReceipt(pr.EXPECTED_KEY);
  assert.equal(check(pr, pr.EXPECTED_KEY), "key=" + pr.EXPECTED_KEY);
  writeReceipt(seed.EXPECTED_KEY);
  assert.equal(check(pr, seed.EXPECTED_KEY), "fresh");
  assert.equal(check(seed, seed.EXPECTED_KEY), "key=main-sample");
  writeReceipt(seed.EXPECTED_KEY + "-other");
  assert.equal(check(seed, seed.EXPECTED_KEY + "-other"), "fresh");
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
      if command -v jq >/dev/null 2>&1; then
        jq -r "$4" <<< "$COMPARISON_FOR_TEST"
        return $?
      fi
      "$NODE_FOR_TEST" -e '
        const expected = "if (.files | type) == \\"array\\" then .files[] | [.filename, (.previous_filename // empty)] | @tsv else error(\\"Expected a comparison files array\\") end";
        if (process.argv[1] !== expected) process.exit(2);
        const data = JSON.parse(process.env.COMPARISON_FOR_TEST);
        if (!Array.isArray(data.files)) process.exit(5);
        for (const f of data.files) {
          const cols = f.previous_filename ? [f.filename, f.previous_filename] : [f.filename];
          process.stdout.write(cols.join("\\t") + "\\n");
        }
      ' "$4"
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
        NODE_FOR_TEST: process.execPath,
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
    [["apps/web/src/components/Sidebar.tsx"], false, false, false],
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
