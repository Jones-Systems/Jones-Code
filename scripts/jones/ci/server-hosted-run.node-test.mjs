import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { runHostedShard } from "./server-hosted-run.mjs";
import {
  caseOutcomes,
  cacheEnvironment,
  prepareManifest,
  canonicalRepository,
  serverEnvironmentDigest,
  sha256,
} from "./server-result-manifest.mjs";
import {
  baseCommit,
  commit,
  exact,
  fileEntry,
  githubStub,
  mainRun,
  makeManifest,
  marker,
  prEnvironment,
  report,
  runtime,
  scratch,
  send,
  serve,
  server,
  stubInputs,
} from "./server-result-stubs.node-test-support.mjs";

const planned = [
  "src/a.test.ts",
  "src/b.test.ts",
  "src/c.test.ts",
  "src/d.test.ts",
  "src/e.test.ts",
  "src/f.test.ts",
];
const shard = "4/8";
const cases = [
  ["adds", "passed"],
  ["skips", "skipped"],
];

// What a fresh Vitest run would report for these files, as the hosted reporter writes it.
function freshReport(directory, files) {
  const value = report(files.map((file) => [NodePath.join(server(directory), file), cases]));
  for (const module of value.testResults) module.status = "passed";
  return value;
}
function freshOutcome(directory, file) {
  return caseOutcomes(freshReport(directory, [file]), server(directory)).get(file);
}
const digestFor = (file) => sha256("input:" + file);

function manifestFor(directory, mutate = (entry) => entry) {
  return makeManifest(
    Object.fromEntries(
      planned.map((file) => {
        const { caseDigest, passed, skipped, failed } = freshOutcome(directory, file);
        return [
          file,
          mutate({ inputDigest: digestFor(file), caseDigest, passed, skipped, failed }, file),
        ];
      }),
    ),
  );
}

// A spawn double: it records every Vitest invocation and writes the report a fresh run would.
function spawnDouble(
  directory,
  { status = 0, mutate, reason = status ? "failed" : "passed" } = {},
) {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    if (status === 0 || mutate) {
      const { files } = JSON.parse(options.env.JONES_HOSTED_SERVER_PLAN);
      const hosted = NodePath.join(options.env.RUNNER_TEMP, "hosted");
      NodeFS.mkdirSync(hosted);
      NodeFS.writeFileSync(
        NodePath.join(hosted, "server-timings.ndjson"),
        JSON.stringify({ type: "terminal", reason, completedFiles: files }) + "\n",
      );
      NodeFS.writeFileSync(
        NodePath.join(options.env.RUNNER_TEMP, "test-results.json"),
        JSON.stringify(
          mutate ? mutate(freshReport(directory, files)) : freshReport(directory, files),
        ),
      );
    }
    return { status };
  };
  return { spawn, calls };
}

// Keep the synthetic workflow commands out of the parent Actions runner's log.
function captureOutput(t) {
  const lines = [];
  for (const method of ["log", "error"]) t.mock.method(console, method, (line) => lines.push(line));
  return lines;
}

function assertEscape(lines, directory, temp = NodePath.join(directory, "temp")) {
  const alarms = lines.filter((line) => line.startsWith('{"event":"jones_ci_cache_escape_alarm"'));
  NodeAssert.equal(alarms.length, 1);
  const alarm = JSON.parse(alarms[0]);
  const errors = lines.filter((line) =>
    line.startsWith("::error title=Server result cache audit::"),
  );
  NodeAssert.equal(errors.length, 1);
  NodeAssert.ok(errors[0].includes(alarm.file));
  const summary = NodeFS.readFileSync(NodePath.join(directory, "summary.md"), "utf8");
  NodeAssert.match(summary, /P0.*cache escape/i);
  NodeAssert.ok(summary.includes(alarm.file));
  NodeAssert.deepEqual(
    JSON.parse(NodeFS.readFileSync(NodePath.join(temp, "server-cache-escape.json"), "utf8")),
    alarm,
  );
  NodeAssert.ok(!NodeFS.existsSync(NodePath.join(temp, "server-result-cache.json")));
  return alarm;
}

function hostedEnvironment(directory, urls, extra = {}) {
  NodeFS.mkdirSync(NodePath.join(directory, "temp"), { recursive: true });
  return {
    ...prEnvironment(directory, urls),
    RUNNER_ENVIRONMENT: "github-hosted",
    RUNNER_OS: "Linux",
    ImageOS: "ubuntu24",
    GITHUB_JOB: "test_server",
    RUNNER_TEMP: NodePath.join(directory, "temp"),
    GITHUB_STEP_SUMMARY: NodePath.join(directory, "summary.md"),
    JONES_SERVER_R2_CACHE: "on",
    JONES_SERVER_SHARD_WEIGHTS_DIGEST: "",
    // Both would change what Vitest runs or reveal credentials.
    T3_CACHED_TEST_INCLUDE: "1",
    VP_REMOTE_CACHE: "on",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-token",
    ...extra,
  };
}

async function environment(t, { manifest, worker, ancestors, artifacts } = {}) {
  const directory = scratch(t);
  const built = manifest?.(directory) ?? manifestFor(directory);
  const github = await githubStub(t, {
    runs: [mainRun()],
    ancestors: ancestors ?? [commit],
    artifacts: artifacts ?? { 500: [marker(commit, "1", built.sha256)] },
  });
  const cache = await serve(
    t,
    worker ??
      ((_request, response) =>
        send(response, 200, exact(built.bytes), { "Content-Type": "application/cbor" })),
  );
  const urls = { github: github.url, worker: cache.url };
  return { directory, built, github, cache, urls };
}

async function run(setup, double, extra = {}, options = {}) {
  const env = hostedEnvironment(setup.directory, setup.urls, extra);
  const prepared = await prepareManifest({
    env,
    runtime,
    allowLoopbackHttp: true,
    timeoutMs: 400,
    sleep: async () => {},
  });
  return runHostedShard({
    env,
    prepared,
    root: setup.directory,
    shard,
    planned,
    spawn: double.spawn,
    inputsFor: async () => stubInputs(),
    ...options,
  });
}

const assertOneFullFreshInvocation = (double, setup, reason) => {
  NodeAssert.equal(double.calls.length, 1, "one Vitest invocation");
  const [{ options }] = double.calls;
  NodeAssert.deepEqual(JSON.parse(options.env.JONES_HOSTED_SERVER_PLAN), { shard, files: planned });
  NodeAssert.ok(!("T3_CACHED_TEST_INCLUDE" in options.env));
  for (const name of [
    "T3_TASK_CACHE_READ_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "JONES_TASK_CACHE_URL",
    "JONES_SERVER_R2_CACHE",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    "VP_REMOTE_CACHE",
  ])
    NodeAssert.ok(!(name in options.env), name);
  const evidence = JSON.parse(
    NodeFS.readFileSync(NodePath.join(setup.directory, "temp/server-result-cache.json"), "utf8"),
  );
  NodeAssert.equal(evidence.r2.mode, "fallback");
  NodeAssert.equal(evidence.r2.reason, reason);
  NodeAssert.equal(evidence.cacheHits, 0);
  NodeAssert.equal(evidence.audit, null);
  NodeAssert.deepEqual(Object.keys(evidence.files).sort(), planned);
  NodeAssert.ok(Object.values(evidence.files).every((file) => file.execution === "fresh"));
};

NodeTest.test(
  "a shard runs the changed files and one audit in a single Vitest invocation",
  async (t) => {
    const setup = await environment(t);
    const double = spawnDouble(setup.directory);
    const changed = "src/d.test.ts";
    const { plan, evidence } = await run(
      setup,
      double,
      {},
      {
        inputsFor: async (_, snapshot) => {
          NodeAssert.equal(snapshot.GH_TOKEN, undefined);
          NodeAssert.equal(snapshot.T3_TASK_CACHE_READ_TOKEN, undefined);
          NodeAssert.equal(snapshot.NODE_ENV, undefined);
          return stubInputs({
            [changed]: { eligible: true, inputDigest: "7".repeat(64), inputs: 1 },
          });
        },
      },
    );

    NodeAssert.equal(plan.mode, "r2");
    NodeAssert.ok(plan.audit && plan.audit !== changed);
    NodeAssert.equal(double.calls.length, 1);
    const [{ command, args, options }] = double.calls;
    NodeAssert.equal(NodePath.basename(command), "vp");
    NodeAssert.deepEqual(args.slice(0, 2), ["test", "run"]);
    NodeAssert.match(args[2], /^--config=.*server-hosted-parallel\.vitest\.mjs$/);
    NodeAssert.equal(options.cwd, server(setup.directory));
    // Exactly the fresh files, never an include marker or a credential.
    NodeAssert.deepEqual(JSON.parse(options.env.JONES_HOSTED_SERVER_PLAN), {
      shard,
      files: [changed, plan.audit].sort(),
    });
    NodeAssert.ok(!("T3_CACHED_TEST_INCLUDE" in options.env));
    for (const name of [
      "T3_TASK_CACHE_READ_TOKEN",
      "GH_TOKEN",
      "JONES_TASK_CACHE_URL",
      "JONES_SERVER_R2_CACHE",
      "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
      "VP_REMOTE_CACHE",
    ])
      NodeAssert.ok(!(name in options.env), name);
    NodeAssert.equal(options.env.GITHUB_RUN_ID, "900");

    // Every planned file is accounted for once; the audit counts as fresh evidence.
    NodeAssert.deepEqual(Object.keys(evidence.files).sort(), planned);
    const reused = planned.filter((file) => evidence.files[file].execution === "cached");
    NodeAssert.equal(reused.length, planned.length - 2);
    NodeAssert.ok(!reused.includes(plan.audit) && !reused.includes(changed));
    NodeAssert.equal(evidence.files[plan.audit].execution, "fresh");
    NodeAssert.equal(evidence.audit.matched, true);
    NodeAssert.equal(evidence.audit.file, plan.audit);
    NodeAssert.equal(evidence.cacheHits, reused.length);
    NodeAssert.deepEqual(evidence.r2.producer, {
      repository: canonicalRepository,
      commit,
      run: "500",
      attempt: "1",
      manifestSha256: setup.built.sha256,
    });
    for (const file of reused) {
      NodeAssert.equal(evidence.files[file].producer.commit, commit);
      NodeAssert.equal(
        evidence.files[file].caseDigest,
        freshOutcome(setup.directory, file).caseDigest,
      );
    }
    const written = JSON.parse(
      NodeFS.readFileSync(NodePath.join(setup.directory, "temp/server-result-cache.json"), "utf8"),
    );
    NodeAssert.deepEqual(written, JSON.parse(JSON.stringify(evidence)));
    const summary = NodeFS.readFileSync(NodePath.join(setup.directory, "summary.md"), "utf8");
    NodeAssert.match(summary, /^Server shard 4\/8.*R2 hits 5.*misses 1.*files saved 4.*\n$/);
    // The cache was read once: one manifest fetch for the shard.
    NodeAssert.equal(setup.cache.requests.length, 1);
  },
);

NodeTest.test(
  "an audit that disagrees with the cached result fails the shard loudly",
  async (t) => {
    const setup = await environment(t, {
      manifest: (directory) =>
        manifestFor(directory, (entry) => ({ ...entry, caseDigest: "e".repeat(64) })),
    });
    const double = spawnDouble(setup.directory);
    const lines = captureOutput(t);
    await NodeAssert.rejects(
      run(
        setup,
        double,
        { JONES_SERVER_R2_CACHE_EPOCH: "epoch-2" },
        {
          inputsFor: async (_root, sanitized, environmentDigest) => {
            NodeAssert.equal(sanitized.JONES_SERVER_R2_CACHE_EPOCH, undefined);
            NodeAssert.equal(
              environmentDigest,
              serverEnvironmentDigest({
                ...sanitized,
                JONES_SERVER_R2_CACHE_EPOCH: "epoch-2",
              }),
            );
            return stubInputs();
          },
        },
      ),
      (error) => {
        NodeAssert.match(
          error.message,
          /Fresh audit disagreed with the cached result for src\/[a-f]\.test\.ts \(caseDigest\)/,
        );
        return true;
      },
    );
    NodeAssert.equal(double.calls.length, 1);
    const alarm = assertEscape(lines, setup.directory);
    NodeAssert.equal(alarm.severity, "P0");
    NodeAssert.equal(
      alarm.file,
      JSON.parse(double.calls[0].options.env.JONES_HOSTED_SERVER_PLAN).files[0],
    );
    NodeAssert.equal(alarm.inputDigest, digestFor(alarm.file));
    NodeAssert.equal(alarm.cachedProducer.commit, commit);
    NodeAssert.equal(alarm.freshRun.run, "900");
    NodeAssert.deepEqual(alarm.freshRun.differing, ["caseDigest"]);
    NodeAssert.deepEqual(alarm.executionMode, { cache: "r2", lane: "stateful", isolate: true });
    NodeAssert.equal(alarm.cacheEpoch, "epoch-2");
    NodeAssert.match(alarm.remediation, /JONES_SERVER_R2_CACHE_EPOCH/);

    // A different count disagrees as well.
    const counts = await environment(t, {
      manifest: (directory) =>
        manifestFor(directory, (entry) => ({ ...entry, passed: entry.passed + 1 })),
    });
    await NodeAssert.rejects(run(counts, spawnDouble(counts.directory)), /disagreed.*\(passed\)/);
  },
);

NodeTest.test(
  "a failed audit file emits an escape alarm without accepting the failed report",
  async (t) => {
    const setup = await environment(t);
    const lines = captureOutput(t);
    const double = spawnDouble(setup.directory, {
      status: 1,
      mutate: (value) => ({
        ...value,
        success: false,
        testResults: value.testResults.map((module) => ({ ...module, status: "failed" })),
      }),
    });
    await NodeAssert.rejects(run(setup, double), /Server shard failed: 1/);
    const alarm = assertEscape(lines, setup.directory);
    NodeAssert.deepEqual(alarm.freshRun.outcome, { moduleStatus: "failed" });
    NodeAssert.equal(alarm.cacheEpoch, null);
  },
);

NodeTest.test(
  "incomplete, malformed or interrupted reports never establish a cache escape",
  async (t) => {
    const lines = captureOutput(t);
    // Only a is a hit, so a is the mandatory audit and b is an ordinary fresh file.
    const manifest = (directory) =>
      manifestFor(directory, (entry, file) =>
        file === planned[0] ? { ...entry, passed: 99 } : { ...entry, inputDigest: "0".repeat(64) },
      );
    for (const [name, change, reason, status = 1] of [
      ["interrupted", {}, "interrupted"],
      ["interrupted report", { wasInterrupted: true }],
      ["wrong total", { numTotalTests: 99 }],
      ["contradictory success", { success: true }],
      ["failed module on success", { success: true }, "passed", 0],
      ["non-audit failure", { failedIndex: 1 }],
      ["missing module", { dropLast: true }],
      ["missing assertions", { omitAssertions: true }],
    ]) {
      const setup = await environment(t, { manifest });
      const double = spawnDouble(setup.directory, {
        status,
        reason,
        mutate(value) {
          const { failedIndex = 0, dropLast, omitAssertions, ...fields } = change;
          value.testResults[failedIndex].status = "failed";
          if (dropLast) value.numTotalTests -= value.testResults.pop().assertionResults.length;
          if (omitAssertions) delete value.testResults[0].assertionResults;
          return { ...value, success: false, ...fields };
        },
      });
      await NodeAssert.rejects(
        run(setup, double),
        status ? /Server shard failed: 1/ : /inconsistent hosted audit report/,
        name,
      );
      for (const file of ["server-result-cache.json", "server-cache-escape.json"])
        NodeAssert.ok(!NodeFS.existsSync(NodePath.join(setup.directory, "temp", file)), name);
    }
    NodeAssert.ok(!lines.some((line) => /::error|jones_ci_cache_escape_alarm/.test(line)));
  },
);

NodeTest.test("reruns run the entire shard without contacting GitHub or R2", async (t) => {
  const setup = await environment(t);
  const double = spawnDouble(setup.directory);
  await run(setup, double, { GITHUB_RUN_ATTEMPT: "2" });
  assertOneFullFreshInvocation(double, setup, "rerun");
  NodeAssert.equal(setup.github.requests.length, 0);
  NodeAssert.equal(setup.cache.requests.length, 0);
  const summary = NodeFS.readFileSync(NodePath.join(setup.directory, "summary.md"), "utf8");
  NodeAssert.match(summary, /^Server shard 4\/8.*R2 hits 0.*misses 6.*files saved 0.*rerun.*\n$/);
});

NodeTest.test(
  "the shard workflow bypasses reuse on retry and retains escape evidence on failure",
  () => {
    const workflow = NodeFS.readFileSync(
      new URL("../../../.github/workflows/ci.yml", import.meta.url),
      "utf8",
    );
    const steps = workflow
      .slice(workflow.indexOf("\n  test_server:"), workflow.indexOf("\n  server_r2_publisher:"))
      .split(/^      - /m);
    const prepare = steps.find((step) => step.includes("id: server_manifest"));
    NodeAssert.match(prepare, /github\.run_attempt == 1/);
    const run = steps.find((step) => step.includes("run_shard()"));
    NodeAssert.match(run, /"\$GITHUB_RUN_ATTEMPT" == 1 && "\$JONES_RESULT_CACHE_READY" == true/);
    const upload = steps.find((step) => step.includes("/server-cache-escape.json"));
    NodeAssert.match(upload, /if: failure\(\)/);
    NodeAssert.match(upload, /uses: actions\/upload-artifact@/);
    NodeAssert.ok(
      upload.includes("server-cache-escape-a${{ github.run_attempt }}-s${{ matrix.shard }}"),
    );
    NodeAssert.match(upload, /if-no-files-found: ignore/);
    NodeAssert.match(upload, /retention-days: 30\b/);
  },
);

NodeTest.test("a matching audit passes and an incomplete fresh report is rejected", async (t) => {
  const setup = await environment(t);
  await run(setup, spawnDouble(setup.directory));
  const dropped = await environment(t);
  await NodeAssert.rejects(
    run(
      dropped,
      spawnDouble(dropped.directory, {
        mutate: (value) => ({
          ...value,
          numTotalTests: value.numTotalTests - value.testResults[0].assertionResults.length,
          testResults: value.testResults.slice(1),
        }),
      }),
    ),
    /does not match the fresh files/,
  );
});

NodeTest.test(
  "only an intentional main baseline suppresses the missing-manifest notice",
  async (t) => {
    const lines = captureOutput(t);
    for (const [event, prepared, reason] of [
      ["push", undefined, "main-fresh-baseline"],
      ["push", { value: "unexpected" }, "unexpected-manifest"],
      ["pull_request", undefined, "missing-manifest"],
      [
        "pull_request",
        { reason: "malformed-cbor", stage: "decode", detail: "truncated" },
        "malformed-cbor",
      ],
    ]) {
      const directory = scratch(t);
      const env = hostedEnvironment(
        directory,
        { github: "https://github.invalid", worker: "https://worker.invalid" },
        {
          GITHUB_EVENT_NAME: event,
          GITHUB_REF: "refs/heads/main",
        },
      );
      lines.length = 0;
      const double = spawnDouble(directory);
      const { evidence } = await runHostedShard({
        env,
        prepared,
        root: directory,
        shard,
        planned,
        spawn: double.spawn,
      });
      assertOneFullFreshInvocation(double, { directory }, reason);
      NodeAssert.equal(
        lines.some((line) => line.startsWith("::notice")),
        reason !== "main-fresh-baseline",
      );
      NodeAssert.ok(NodeFS.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8").includes(reason));
      if (prepared?.stage) {
        NodeAssert.equal(evidence.r2.detail, "truncated");
        NodeAssert.equal(evidence.r2.stage, "decode");
        NodeAssert.ok(lines.some((line) => line.includes('"stage":"decode"')));
      }
    }
  },
);

NodeTest.test("every cache failure runs the whole shard fresh in one invocation", async (t) => {
  const scenarios = [
    ["rate-limited", { worker: (_request, response) => send(response, 429, "slow down") }],
    ["server-error-500", { worker: (_request, response) => send(response, 500, "boom") }],
    [
      "server-error-503",
      {
        worker: (_request, response) =>
          send(response, 503, "Service unavailable (db)", { "Retry-After": "60" }),
      },
    ],
    [
      "cloudflare-1027",
      { worker: (_request, response) => send(response, 403, "error code: 1027") },
    ],
    ["timeout", { worker: () => {} }],
    [
      "redirect",
      {
        worker: (_request, response) =>
          send(response, 302, "", { Location: "https://elsewhere.invalid/" }),
      },
    ],
    [
      "malformed-cbor",
      { worker: (_request, response) => send(response, 200, Buffer.from("garbage")) },
    ],
    ["sha256-mismatch", { artifacts: { 500: [marker(commit, "1", sha256("another manifest"))] } }],
    ["no-canonical-producer", { artifacts: { 500: [] } }],
    ["no-canonical-producer", { ancestors: [baseCommit] }],
    [
      "metadata-mismatch",
      {
        manifest: (directory) => {
          const forged = manifestFor(directory);
          const value = JSON.parse(forged.bytes);
          value.producer.run = "501";
          const bytes = Buffer.from(JSON.stringify(value));
          return { bytes, sha256: sha256(bytes) };
        },
      },
    ],
  ];
  for (const [reason, options] of scenarios) {
    const setup = await environment(t, options);
    const double = spawnDouble(setup.directory);
    const { plan } = await run(setup, double);
    NodeAssert.equal(plan.reason, reason);
    assertOneFullFreshInvocation(double, setup, reason);
  }
  // A GitHub outage is a cache outage too.
  const outage = await environment(t);
  const double = spawnDouble(outage.directory);
  const failing = await serve(t, (_request, response) => send(response, 502, "bad gateway"));
  await run({ ...outage, urls: { ...outage.urls, github: failing.url } }, double);
  assertOneFullFreshInvocation(double, outage, "github-server-error-502");
});

NodeTest.test("missing configuration, token or trust never reads the cache", async (t) => {
  const scenarios = [
    ["disabled", { JONES_SERVER_R2_CACHE: "off" }],
    ["missing-endpoint", { JONES_TASK_CACHE_URL: "" }],
    ["missing-read-token", { T3_TASK_CACHE_READ_TOKEN: "" }],
    ["missing-github-token", { GH_TOKEN: "" }],
    ["untrusted-actor", { GITHUB_ACTOR: "dependabot[bot]" }],
    ["foreign-repository", { GITHUB_REPOSITORY: "stranger/Jones-Code" }],
  ];
  for (const [reason, extra] of scenarios) {
    const setup = await environment(t);
    const double = spawnDouble(setup.directory);
    await run(setup, double, extra);
    assertOneFullFreshInvocation(double, setup, reason);
    NodeAssert.equal(setup.cache.requests.length, 0, reason);
    NodeAssert.equal(setup.github.requests.length, 0, reason);
  }
  // Rollback by repository variable: the off switch outranks everything else.
  NodeAssert.equal(
    cacheEnvironment({
      JONES_SERVER_R2_CACHE: "off",
      JONES_TASK_CACHE_URL: "https://cache.example/p",
    }).reason,
    "disabled",
  );
});

NodeTest.test(
  "an unusable input digest module also falls back to a full fresh shard",
  async (t) => {
    const setup = await environment(t);
    const double = spawnDouble(setup.directory);
    await run(
      setup,
      double,
      {},
      { inputsFor: async () => Promise.reject(new TypeError("parser unavailable")) },
    );
    assertOneFullFreshInvocation(double, setup, "inputs-unavailable");
  },
);

NodeTest.test("real test failures still fail the shard, with or without the cache", async (t) => {
  for (const extra of [{}, { JONES_SERVER_R2_CACHE: "off" }]) {
    const setup = await environment(t);
    const double = spawnDouble(setup.directory, { status: 1 });
    await NodeAssert.rejects(run(setup, double, extra), /Server shard failed: 1/);
    NodeAssert.equal(double.calls.length, 1);
    NodeAssert.ok(
      !NodeFS.existsSync(NodePath.join(setup.directory, "temp/server-result-cache.json")),
    );
  }
  const setup = await environment(t);
  await NodeAssert.rejects(
    runHostedShard({
      env: { ...hostedEnvironment(setup.directory, setup.urls), RUNNER_ENVIRONMENT: "self-hosted" },
      root: setup.directory,
      shard,
      planned,
      spawn: () => ({ status: 0 }),
    }),
    /GitHub-hosted Ubuntu 24\.04 PR/,
  );
});

NodeTest.test("the runtime of the producer must match the consumer", async (t) => {
  const setup = await environment(t);
  const double = spawnDouble(setup.directory);
  await run(
    setup,
    double,
    {},
    {
      inputsFor: async () => ({ ...stubInputs(), toolchain: { ...runtime, node: "v26.0.0" } }),
    },
  );
  assertOneFullFreshInvocation(double, setup, "runtime-mismatch");
});

// The same planner and runner against real Vitest in a miniature repository.
async function realVitest(t) {
  const directory = scratch(t);
  const root = NodePath.resolve(import.meta.dirname, "../../..");
  const server = NodePath.join(directory, "apps/server");
  NodeFS.mkdirSync(NodePath.join(server, "src"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(directory, "scripts/jones/ci"), { recursive: true });
  NodeFS.symlinkSync(
    NodePath.join(root, "node_modules"),
    NodePath.join(directory, "node_modules"),
    "dir",
  );
  for (const file of [
    "server-hosted-lanes.mjs",
    "server-hosted-parallel.vitest.mjs",
    "server-hosted-pure-leaks.setup.mjs",
  ])
    NodeFS.copyFileSync(
      NodePath.join(import.meta.dirname, file),
      NodePath.join(directory, "scripts/jones/ci", file),
    );
  NodeFS.writeFileSync(NodePath.join(directory, "package.json"), '{"type":"module"}');
  NodeFS.writeFileSync(
    NodePath.join(server, "vite.config.ts"),
    'export default {test:{fileParallelism:false,include:["src/**/*.test.ts"],globals:true}};',
  );
  const files = ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"];
  for (const file of files)
    NodeFS.writeFileSync(
      NodePath.join(server, file),
      'test("case",()=>expect(1).toBe(1));test.skip("pending",()=>{});',
    );
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push(options.env);
    const result = NodeChildProcess.spawnSync(command, [...args, "--no-file-parallelism"], {
      ...options,
      stdio: "pipe",
      encoding: "utf8",
    });
    if (result.status !== 0) console.log(result.stdout + result.stderr);
    return result;
  };
  let count = 0;
  const run = async (urls, extra, options = {}) => {
    const temp = NodePath.join(directory, `run-${count++}`);
    NodeFS.mkdirSync(temp);
    const env = {
      ...process.env,
      ...hostedEnvironment(directory, urls, { RUNNER_TEMP: temp, ...extra }),
    };
    const result = await runHostedShard({
      env,
      prepared: await prepareManifest({
        env,
        runtime,
        allowLoopbackHttp: true,
        sleep: async () => {},
      }),
      root: directory,
      shard: "1/1",
      planned: files,
      spawn,
      inputsFor: async () => stubInputs(),
      config: NodePath.join(directory, "scripts/jones/ci/server-hosted-parallel.vitest.mjs"),
      ...options,
    });
    const reported = JSON.parse(
      NodeFS.readFileSync(NodePath.join(temp, "test-results.json"), "utf8"),
    );
    return { ...result, temp, reported };
  };
  return { directory, files, calls, run };
}

NodeTest.test(
  "the real pure worker rejects a persistent prototype descriptor change",
  async (t) => {
    const { directory, files, run } = await realVitest(t);
    NodeFS.writeFileSync(
      NodePath.join(server(directory), files[0]),
      'test("runs", () => { Object["prototype"].jonesLeakFixture = true; });',
    );
    const log = t.mock.method(console, "log", () => {});
    const none = { github: "http://127.0.0.1:1", worker: "http://127.0.0.1:1" };
    await NodeAssert.rejects(run(none, { JONES_SERVER_R2_CACHE: "off" }), /Server shard failed: 1/);
    NodeAssert.ok(
      log.mock.calls.some(({ arguments: [line] }) =>
        line.includes("Pure server test leaked worker state: Object.prototype"),
      ),
    );
  },
);

NodeTest.test(
  "real Vitest runs only the audit when every other file has a verified hit",
  { timeout: 300_000 },
  async (t) => {
    const { directory, files, calls, run } = await realVitest(t);
    const none = { github: "http://127.0.0.1:1", worker: "http://127.0.0.1:1" };
    const baseline = await run(none, { JONES_SERVER_R2_CACHE: "off" });
    NodeAssert.equal(baseline.plan.reason, "disabled");
    NodeAssert.equal(baseline.reported.testResults.length, 3);
    NodeAssert.deepEqual(Object.keys(baseline.evidence.files).sort(), files);

    const manifest = makeManifest(
      Object.fromEntries(
        files.map((file) => {
          const { caseDigest, passed, skipped, failed } = baseline.evidence.files[file];
          return [file, { inputDigest: digestFor(file), caseDigest, passed, skipped, failed }];
        }),
      ),
    );
    const setup = await environment(t, { manifest: () => manifest });
    const reused = await run(setup.urls, {});
    NodeAssert.equal(reused.plan.mode, "r2", reused.plan.reason ?? "");
    NodeAssert.deepEqual(reused.plan.freshFiles, [reused.plan.audit]);
    NodeAssert.equal(reused.reported.testResults.length, 1);
    NodeAssert.ok(reused.reported.testResults[0].name.endsWith(reused.plan.audit));
    NodeAssert.equal(reused.evidence.audit.matched, true);
    NodeAssert.equal(
      Object.values(reused.evidence.files).filter((file) => file.execution === "cached").length,
      2,
    );
    const hosted = NodeFS.readFileSync(
      NodePath.join(reused.temp, "hosted/server-timings.ndjson"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    NodeAssert.deepEqual(
      hosted.filter((event) => event.event === "end").map((event) => event.path),
      [reused.plan.audit],
    );
    NodeAssert.equal(calls.length, 2);
    NodeAssert.ok(
      !("T3_TASK_CACHE_READ_TOKEN" in calls[1]) && !("T3_CACHED_TEST_INCLUDE" in calls[1]),
    );

    // A cache whose result disagrees with the fresh audit fails the shard.
    const wrong = makeManifest(
      Object.fromEntries(
        files.map((file) => [
          file,
          { ...fileEntry({ inputDigest: digestFor(file) }), caseDigest: "e".repeat(64) },
        ]),
      ),
    );
    const disagreeing = await environment(t, { manifest: () => wrong });
    const lines = captureOutput(t);
    await NodeAssert.rejects(run(disagreeing.urls, {}), /Fresh audit disagreed/);
    const alarm = assertEscape(lines, directory, calls.at(-1).RUNNER_TEMP);
    NodeAssert.equal(alarm.file, reused.plan.audit);

    // Keep the synthetic input digest fixed to simulate a dependency the cache missed.
    lines.length = 0;
    NodeFS.writeFileSync(
      NodePath.join(server(directory), reused.plan.audit),
      'test("case", () => expect(1).toBe(2));',
    );
    await NodeAssert.rejects(run(setup.urls, {}), /Server shard failed: 1/);
    const failed = assertEscape(lines, directory, calls.at(-1).RUNNER_TEMP);
    NodeAssert.deepEqual(failed.freshRun.outcome, { moduleStatus: "failed" });
  },
);

NodeTest.test(
  "real Vitest still runs the whole shard in one invocation when the cache is down",
  { timeout: 300_000 },
  async (t) => {
    const { files, calls, run } = await realVitest(t);
    const down = await serve(t, (_request, response) =>
      send(response, 503, "Service unavailable (db)"),
    );
    const github = await githubStub(t, { runs: [mainRun()], artifacts: { 500: [marker(commit)] } });
    const result = await run({ github: github.url, worker: down.url }, {});
    NodeAssert.equal(result.plan.reason, "server-error-503");
    NodeAssert.equal(result.reported.testResults.length, files.length);
    NodeAssert.equal(calls.length, 1);
    NodeAssert.ok(Object.values(result.evidence.files).every((file) => file.execution === "fresh"));
  },
);
