import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import {
  caseResults,
  combineCaseReports,
  finishMainSeed,
  pilotCacheIdentity,
  rolloutCacheKeys,
  seedFiles,
  validateArchive,
  verifyCases,
} from "./server-result-cache.mjs";

import { serverLanes } from "./server-hosted-lanes.mjs";
import { receipt } from "./test-evidence.cjs";
import {
  decideAggregate,
  readCaptures,
  captureArtifactName,
} from "../server-shard-weights/aggregate-cli.ts";

const root = "/workspace/apps/server";

NodeTest.test("image rollouts retain the pilot key but platform changes do not", () => {
  const runner = {
    GITHUB_RUN_ID: "123",
    GITHUB_SHA: "a".repeat(40),
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    ImageOS: "ubuntu24",
    ImageVersion: "20261116.133.1",
  };
  const cold = pilotCacheIdentity("4/8", runner);
  NodeAssert.deepEqual(
    cold,
    pilotCacheIdentity("4/8", { ...runner, ImageVersion: "20261111.127.1" }),
  );
  NodeAssert.notDeepEqual(cold, pilotCacheIdentity("4/8", { ...runner, RUNNER_ARCH: "ARM64" }));
  NodeAssert.notDeepEqual(cold, pilotCacheIdentity("4/8", { ...runner, ImageOS: "ubuntu22" }));
  NodeAssert.notDeepEqual(
    cold,
    pilotCacheIdentity("4/8", { ...runner, GITHUB_SHA: "b".repeat(40) }),
  );
});

function moduleReport(name, status = "passed", title = "reads") {
  return { name, assertionResults: [{ ancestorTitles: ["git"], title, status }] };
}

function report(...files) {
  return { success: true, numFailedTests: 0, numTotalTests: files.length, testResults: files };
}

NodeTest.test("case comparison ignores absolute roots, enumeration order and timing", () => {
  const baseline = caseResults(
    report(moduleReport(root + "/a.test.ts"), moduleReport(root + "/b.test.mjs", "pending")),
    root,
  );
  const candidate = caseResults(
    report(moduleReport("/warm/apps/server/b.test.mjs", "pending"), {
      ...moduleReport("/warm/apps/server/a.test.ts"),
      startTime: 1234,
    }),
    "/warm/apps/server",
  );
  verifyCases(baseline, candidate);
});

NodeTest.test(
  "missing cases, substituted files and changed outcomes invalidate the cache proof",
  () => {
    const expected = caseResults(report(moduleReport("a.test.ts")), root);
    NodeAssert.throws(() => verifyCases(expected, new Map()), /file counts/);
    for (const candidate of [
      moduleReport("b.test.ts"),
      moduleReport("a.test.ts", "pending"),
      moduleReport("a.test.ts", "passed", "writes"),
    ]) {
      NodeAssert.throws(
        () => verifyCases(expected, caseResults(report(candidate), root)),
        /cases differ/,
      );
    }
  },
);

NodeTest.test("only complete successful reports for modules inside the project qualify", () => {
  const file = moduleReport("a.test.ts");
  NodeAssert.throws(() => caseResults(report(file, file), root), /duplicate test module/);
  NodeAssert.throws(() => caseResults(report(moduleReport("../b.test.ts")), root), /Invalid/);
  NodeAssert.throws(() => caseResults({ ...report(file), success: false }, root), /passing/);
  NodeAssert.throws(
    () => caseResults({ ...report(file), numTotalTests: 2 }, root),
    /do not reconcile/,
  );
});

const runner = {
  GITHUB_REPOSITORY: "Jones-Systems/Jones-Code",
  GITHUB_EVENT_NAME: "pull_request",
  GITHUB_REF: "refs/pull/1145/merge",
  GITHUB_RUN_ID: "123",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_SHA: "a".repeat(40),
  RUNNER_OS: "Linux",
  RUNNER_ARCH: "X64",
  ImageVersion: "20261116.133.1",
};
const toolchain = "a".repeat(64);

NodeTest.test(
  "restored tasks survive changes in other directories and rerun changed inputs",
  (t) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "server-result-cache-"));
    t.after(() => NodeFS.rmSync(dir, { recursive: true }));
    const path = (...parts) => NodePath.join(dir, ...parts);
    const write = (file, content) => NodeFS.writeFileSync(path(file), content);
    const read = (file) => JSON.parse(NodeFS.readFileSync(path(file), "utf8"));
    for (const folder of [
      "apps/server/src",
      "apps/server/other",
      "scripts/lib",
      "scripts/jones/ci",
      "node_modules/.bin",
      "cache",
    ]) {
      NodeFS.mkdirSync(path(folder), { recursive: true });
    }
    const dependencies = NodePath.resolve(import.meta.dirname, "../../../node_modules");
    NodeFS.symlinkSync(NodePath.join(dependencies, ".bin/vp"), path("node_modules/.bin/vp"));
    NodeFS.symlinkSync(
      NodePath.join(dependencies, "vite-plus"),
      path("node_modules/vite-plus"),
      "dir",
    );
    NodeFS.copyFileSync(
      new URL("./server-hosted-lanes.mjs", import.meta.url),
      path("scripts/jones/ci/server-hosted-lanes.mjs"),
    );
    NodeFS.copyFileSync(
      new URL("./server-result-cases.mjs", import.meta.url),
      path("scripts/jones/ci/server-result-cases.mjs"),
    );
    const driver = "scripts/jones/ci/server-result-cache.mjs";
    NodeFS.copyFileSync(new URL("./server-result-cache.mjs", import.meta.url), path(driver));
    NodeFS.copyFileSync(
      new URL("./server-result-cache.vitest.mjs", import.meta.url),
      path("scripts/jones/ci/server-result-cache.vitest.mjs"),
    );
    NodeFS.copyFileSync(
      new URL("../../lib/cached-tests.ts", import.meta.url),
      path("scripts/lib/cached-tests.ts"),
    );
    // cached-tests.ts loads this lazily, but bundling the fixture's Vite config still resolves it.
    NodeFS.copyFileSync(
      new URL("../../lib/cli-test-files.ts", import.meta.url),
      path("scripts/lib/cli-test-files.ts"),
    );
    write("package.json", '{"type":"module"}');
    write("pnpm-workspace.yaml", "packages: ['apps/*']\n");
    write("apps/server/package.json", '{"name":"server","type":"module"}');
    write(
      "vite.config.ts",
      `
    import { cachedTestTasks } from "./scripts/lib/cached-tests.ts";
    export default { run: { tasks: cachedTestTasks(process.env.T3_CACHED_TESTS, import.meta.dirname) } };
  `,
    );
    write("apps/server/vite.config.ts", "export default { test: { globals: true } };");
    const a = "src/a.test.ts";
    const b = "src/b.test.ts";
    // A literal filename with glob syntax must still use normal discovery.
    const c = "other/c[1].test.ts";
    write("apps/server/src/value.ts", "export const value = 1;");
    write(
      "apps/server/" + a,
      `
    import { value } from "./value.ts";
    test("reads dependency", () => expect(value).toBeGreaterThan(0));
    test.skip("pending", () => {});
  `,
    );
    write("apps/server/" + b, 'test("independent", () => expect(true).toBe(true));');

    const receipt = "cache/server-result-receipt.json";
    function run(id, files, failure) {
      const shard = "1/8";
      const work = path(id);
      NodeFS.mkdirSync(work);
      const env = {
        ...process.env,
        ...runner,
        GITHUB_JOB: "test_server",
        RUNNER_ENVIRONMENT: "github-hosted",
        ImageOS: "ubuntu24",
        GITHUB_RUN_ID: id,
        GITHUB_OUTPUT: path(id, "output"),
        GITHUB_STEP_SUMMARY: path(id, "summary"),
        JONES_RESULT_CACHE_DIR: work,
        JONES_RESULT_CACHE_RESTORED_KEY: NodeFS.existsSync(path(receipt)) ? read(receipt).key : "",
        RUNNER_TEMP: work,
        VITE_CACHE_PATH: path("cache"),
        VP_REMOTE_CACHE: "off",
      };
      write(
        id + "/selection.json",
        JSON.stringify({ ...rolloutCacheKeys(shard, toolchain, env), shard, files }),
      );
      const result = NodeChildProcess.spawnSync(process.execPath, [driver, "run-rollout"], {
        cwd: dir,
        env,
        encoding: "utf8",
      });
      if (result.error) throw result.error;
      if (failure) {
        NodeAssert.notEqual(result.status, 0);
        NodeAssert.match(result.stderr, failure);
        NodeAssert.equal(NodeFS.existsSync(env.GITHUB_OUTPUT), false);
        NodeAssert.equal(NodeFS.existsSync(path(id, "server-result-cache.json")), false);
        return;
      }
      NodeAssert.equal(result.status, 0, result.stdout + result.stderr);
      return read(id + "/server-result-cache.json");
    }

    const cold = run("1", [a, b]);
    NodeAssert.equal(cold.cacheHits, 0);
    // Exercise a first push with native entries and a matching main receipt.
    // The next push must then use the PR archive, including the moved file.
    const archive = read(receipt);
    archive.key = rolloutCacheKeys("1/8", toolchain, runner).seedKey;
    archive.producer = cold.files[a].producer;
    write(receipt, JSON.stringify(archive));
    write("apps/server/" + c, 'test("new", () => expect(true).toBe(true));');
    const warm = run("2", [a, c]);
    NodeAssert.equal(warm.restoredKey, archive.key);
    NodeAssert.equal(read(receipt).key, warm.key);
    NodeAssert.equal(warm.cacheHits, 1);
    NodeAssert.equal(warm.audit, a);
    NodeAssert.deepEqual(Object.keys(warm.files), [a, c]);
    NodeAssert.equal(warm.files[a].reportSha256, cold.files[a].reportSha256);
    NodeAssert.equal(warm.files[c].execution, "fresh");
    NodeAssert.equal(read("2/test-results.json").numPendingTests, 1);

    write("apps/server/src/value.ts", "export const value = 2;");
    const changed = run("3", [a, b]);
    NodeAssert.equal(changed.restoredKey, warm.key);
    NodeAssert.equal(changed.files[a].execution, "fresh");
    NodeAssert.equal(changed.audit, b);
    NodeAssert.deepEqual(changed.files[b].producer, cold.files[b].producer);
    verifyCases(
      caseResults(read("1/test-results.json"), path("apps/server")),
      caseResults(read("3/test-results.json"), path("apps/server")),
    );

    write("apps/server/src/value.ts", "export const value = 0;");
    run("4", [a], /Test task failed/);
    NodeAssert.equal(read(receipt).key, changed.key);

    const tampered = read(receipt);
    tampered.files[b].reportSha256 = "0".repeat(64);
    write(receipt, JSON.stringify(tampered));
    run("5", [b], /Unverified result reused/);
  },
);

NodeTest.test("only a canonical main push produces the one shared sample for this platform", () => {
  const main = {
    ...runner,
    JONES_RESULT_CACHE_SHARDS: "8",
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
  };
  const seed = rolloutCacheKeys("1/8", toolchain, main);
  const pr = rolloutCacheKeys("4/8", toolchain, runner);
  NodeAssert.deepEqual(seed, { key: pr.seedKey });
  NodeAssert.deepEqual(
    rolloutCacheKeys("1/6", toolchain, { ...main, JONES_RESULT_CACHE_SHARDS: "6" }),
    seed,
  );
  NodeAssert.throws(() => rolloutCacheKeys("1/6", toolchain, main), /identity/);
  NodeAssert.equal(
    seed.key,
    rolloutCacheKeys("1/8", toolchain, { ...main, GITHUB_RUN_ID: "456" }).key,
  );
  NodeAssert.notEqual(pr.key, seed.key);
  NodeAssert.notEqual(rolloutCacheKeys("1/8", "c".repeat(64), main).key, seed.key);
  NodeAssert.notEqual(
    rolloutCacheKeys("1/8", toolchain, { ...main, ImageVersion: "other" }).key,
    seed.key,
  );
  for (const invalid of [
    { ...main, GITHUB_EVENT_NAME: "workflow_dispatch" },
    { ...main, GITHUB_REPOSITORY: "other/Jones-Code" },
    { ...main, GITHUB_REF: runner.GITHUB_REF },
    { ...main, GITHUB_REF: "refs/heads/other" },
  ])
    NodeAssert.throws(() => rolloutCacheKeys("1/8", toolchain, invalid), /identity/);
  NodeAssert.throws(() => rolloutCacheKeys("2/8", toolchain, main), /identity/);
  const producer = { commit: main.GITHUB_SHA, run: main.GITHUB_RUN_ID, attempt: "1" };
  const record = { producer, reportSha256: "b".repeat(64) };
  const archive = {
    schema: "jones.server-result-cache/v1",
    key: seed.key,
    producer,
    files: { "a.test.ts": record },
  };
  const validate = (value) => validateArchive(value, value.key, pr.prefix, pr.seedKey);
  NodeAssert.deepEqual(validate(archive).get("a.test.ts"), record);
  NodeAssert.throws(() => validate({ ...archive, key: seed.key + "-other" }), /receipt/);
  NodeAssert.throws(
    () => validate({ ...archive, producer: { ...producer, run: "999" } }),
    /producer/,
  );
});

NodeTest.test("main seeds keep the shortest passing tasks within the replay budget", () => {
  const sample = (ms) => {
    const paths = [
      "integration/transferBudgetV2.integration.test.ts",
      "src/jones/hostService/systemServiceControl.test.ts",
      ...Array.from({ length: 50 }, (_, i) => `${i}.test.ts`),
    ];
    return seedFiles([
      { type: "module", event: "queued", elapsedMs: 0 },
      ...paths.map((path, i) => ({
        type: "module",
        event: "end",
        state: "passed",
        path,
        elapsedMs: (i + 1) * ms,
      })),
    ]);
  };
  NodeAssert.equal(sample(300).length, 22);
  NodeAssert.equal(sample(1000).length, 22);
  NodeAssert.deepEqual(sample(1001), []);
  NodeAssert.ok(sample(300).every((file) => /^\d+\.test\.ts$/.test(file)));
  const events = [
    { type: "module", event: "queued", elapsedMs: 0 },
    { type: "module", event: "end", path: "failed.test.ts", state: "failed", elapsedMs: 1 },
    { type: "module", event: "end", path: "slower.test.ts", state: "passed", elapsedMs: 901 },
    ...Array.from({ length: 22 }, (_, i) => ({
      type: "module",
      event: "end",
      path: `${i}.test.ts`,
      state: "passed",
      elapsedMs: 902 + i,
    })),
  ];
  NodeAssert.deepEqual(seedFiles(events), sample(300));
});

NodeTest.test("main seed saves count all raw bytes and refuse even one byte over 4 MiB", (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "main-seed-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true }));
  const cache = NodePath.join(dir, "cache");
  const nested = NodePath.join(cache, "nested");
  NodeFS.mkdirSync(nested, { recursive: true });
  const payload = NodePath.join(nested, "payload");
  NodeFS.writeFileSync(payload, "");
  const env = { VITE_CACHE_PATH: cache, GITHUB_OUTPUT: NodePath.join(dir, "output") };
  const available = 4 * 1024 * 1024 - NodeFS.lstatSync(nested).size;
  NodeFS.truncateSync(payload, available + 1);
  finishMainSeed(env, 22);
  NodeAssert.equal(NodeFS.existsSync(env.GITHUB_OUTPUT), false);
  NodeFS.truncateSync(payload, available);
  finishMainSeed(env, 22);
  NodeAssert.equal(NodeFS.readFileSync(env.GITHUB_OUTPUT, "utf8"), "save_cache=true\n");
});

NodeTest.test("PR pushes share candidates, isolated by PR, shard and runner identity", () => {
  const first = rolloutCacheKeys("4/8", toolchain, runner);
  const next = rolloutCacheKeys("4/8", toolchain, {
    ...runner,
    GITHUB_RUN_ID: "124",
    GITHUB_SHA: "b".repeat(40),
  });
  NodeAssert.equal(first.prefix, next.prefix);
  NodeAssert.notEqual(first.key, next.key);
  for (const changed of [
    { GITHUB_REF: "refs/pull/1146/merge" },
    { RUNNER_ARCH: "ARM64" },
    { ImageVersion: "20261117.100.1" },
  ]) {
    NodeAssert.notEqual(
      first.prefix,
      rolloutCacheKeys("4/8", toolchain, { ...runner, ...changed }).prefix,
    );
  }
  NodeAssert.notEqual(first.prefix, rolloutCacheKeys("5/8", toolchain, runner).prefix);
  NodeAssert.notEqual(first.prefix, rolloutCacheKeys("4/8", "b".repeat(64), runner).prefix);
  NodeAssert.throws(
    () =>
      rolloutCacheKeys("4/8", toolchain, {
        ...runner,
        GITHUB_REF: "refs/heads/main",
      }),
    /identity/,
  );
});

NodeTest.test(
  "restored results require a receipt for the matched archive and per-file producers",
  () => {
    const { key, prefix } = rolloutCacheKeys("4/8", toolchain, runner);
    const record = {
      producer: { commit: runner.GITHUB_SHA, run: runner.GITHUB_RUN_ID, attempt: "1" },
      reportSha256: "b".repeat(64),
    };
    const archive = { schema: "jones.server-result-cache/v1", key, files: { "a.test.ts": record } };
    NodeAssert.deepEqual(validateArchive(archive, key, prefix).get("a.test.ts"), record);
    NodeAssert.throws(() => validateArchive(archive, key + "1", prefix), /matching receipt/);
    NodeAssert.throws(
      () => validateArchive(archive, key, prefix + "unrelated"),
      /matching receipt/,
    );
    NodeAssert.throws(
      () => validateArchive({ ...archive, files: { "a.test.ts": {} } }, key, prefix),
      /producer/,
    );
  },
);

NodeTest.test("combined shard cases retain counts, identity and outcome from each file", () => {
  const totals = {
    numTotalTestSuites: 1,
    numPassedTestSuites: 1,
    numFailedTestSuites: 0,
    numPendingTestSuites: 0,
    numPassedTests: 1,
    numPendingTests: 0,
    numTodoTests: 0,
  };
  const one = { ...report(moduleReport("a.test.ts")), ...totals };
  const two = {
    ...report(moduleReport("b.test.mjs", "pending")),
    ...totals,
    numPassedTests: 0,
    numPendingTests: 1,
  };
  const combined = combineCaseReports([one, two]);
  verifyCases(
    caseResults(report(...one.testResults, ...two.testResults), root),
    caseResults(combined, root),
  );
  NodeAssert.equal(combined.numPassedTests, 1);
  NodeAssert.equal(combined.numPendingTests, 1);
  NodeAssert.throws(() => combineCaseReports([report(moduleReport("a.test.ts"))]), /totals/);
});

const hosted = {
  GITHUB_JOB: "test_server",
  RUNNER_ENVIRONMENT: "github-hosted",
  RUNNER_OS: "Linux",
  ImageOS: "ubuntu24",
  GITHUB_EVENT_NAME: "pull_request",
};

function temporary(t) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hosted-server-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true }));
  return dir;
}

NodeTest.test("unverified files and dependencies stay out of the pure and isolated lanes", (t) => {
  const root = temporary(t);
  NodeFS.mkdirSync(NodePath.join(root, "src/git"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(root, "integration"), { recursive: true });
  const pureInputs = {
    "src/pure.test.ts":
      'import {it} from "vite-plus/test"; import "./logic.ts"; it("adds", () => {});',
  };
  const isolatedInputs = {
    "src/helper.test.ts": 'import "./reexport.ts";',
    "src/config.test.ts": "process.env.DEBUG = '1';",
    "src/mutation.test.ts": "globalThis.x = 1;",
    "src/sql.test.ts": 'import "node:sqlite";',
    "src/db.test.ts": 'import "./migration.ts";',
    "src/mock.test.ts": 'vi.mock("some-module");',
    "src/cycle.test.ts": 'import "./cycle.test.ts";',
  };
  const statefulInputs = {
    "src/net.test.ts": 'import {createServer} from "node:net";',
    "src/browser.test.ts": 'import {chromium} from "playwright";',
    "src/git.test.ts": 'import "node:child_process";',
    "src/spawn.test.ts": 'import "node:child_process";',
    "src/unknown.test.ts": 'import "unreviewed";',
    "src/lazy.test.ts": "import(variable);",
    "src/broken.test.ts": "import {",
    "src/AccountJournalBootstrap.test.ts": 'import "node:sqlite";',
    "src/git/repo.test.ts": 'import "node:fs";',
    "src/replay.integration.test.ts": 'import "node:sqlite";',
    "src/flow.story.ts": 'import "node:sqlite";',
    "src/heap.memory.test.ts": 'import "node:sqlite";',
    "src/timing.test.ts": 'import "node:fs"; const start = performance.now();',
    "src/viaTestkit.test.ts": 'import "./heavy.testkit.ts";',
    "src/viaDep.test.ts": 'import "./runnerDep.ts";',
    "integration/budget.test.ts": 'import "node:sqlite";',
  };
  const inputs = { ...pureInputs, ...isolatedInputs, ...statefulInputs };
  for (const [file, source] of Object.entries({
    ...inputs,
    "src/logic.ts": "export const n=1;",
    "src/reexport.ts": 'export * from "./io.ts";',
    "src/io.ts": 'import "node:fs";',
    "src/migration.ts": "export const schema = 1;",
    "src/heavy.testkit.ts": 'import "node:child_process"; export const run = () => {};',
    "src/runnerDep.ts": 'import "node:child_process"; export const exec = () => {};',
  }))
    NodeFS.writeFileSync(NodePath.join(root, file), source);
  const files = [...Object.keys(inputs), "src/missing.test.ts"];
  const [pure, isolated, stateful] = serverLanes(files, root, hosted);
  NodeAssert.deepEqual(pure, { name: "pure", workers: 4, files: Object.keys(pureInputs) });
  NodeAssert.deepEqual(isolated, {
    name: "isolated",
    workers: 3,
    files: Object.keys(isolatedInputs),
  });
  NodeAssert.deepEqual(stateful, {
    name: "stateful",
    workers: 2,
    files: [...Object.keys(statefulInputs), "src/missing.test.ts"],
  });
  NodeAssert.throws(() => serverLanes([...files, files[0]], root, hosted), /duplicate/);
  NodeAssert.throws(() => serverLanes([], root, hosted), /nonempty/);
  for (const override of [
    { RUNNER_ENVIRONMENT: undefined },
    { RUNNER_ENVIRONMENT: "self-hosted" },
    { RUNNER_OS: "macOS" },
    { GITHUB_JOB: "server_cache_cold" },
    { ImageOS: "ubuntu22" },
    { GITHUB_EVENT_NAME: "push" },
  ]) {
    NodeAssert.deepEqual(serverLanes(files, root, { ...hosted, ...override }), [
      { name: "stateful", workers: 1, files },
    ]);
  }
});

NodeTest.test(
  "a hosted shard reports failures across all three groups and fresh receipts after repair",
  (t) => {
    const dir = temporary(t);
    const root = NodePath.resolve(import.meta.dirname, "../../..");
    const server = NodePath.join(dir, "apps/server");
    NodeFS.mkdirSync(NodePath.join(server, "src"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(dir, "scripts/jones/ci"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(dir, "scripts/lib"));
    NodeFS.symlinkSync(
      NodePath.join(root, "node_modules"),
      NodePath.join(dir, "node_modules"),
      "dir",
    );
    for (const file of [
      "server-hosted-lanes.mjs",
      "server-hosted-parallel.vitest.mjs",
      "server-hosted-pure-leaks.setup.mjs",
      "server-hosted-run.mjs",
      "server-result-cache.mjs",
      "server-result-manifest.mjs",
      "server-result-cases.mjs",
      "test-receipt.cjs",
      "../../lib/sharded-tests.ts",
      "../../lib/cached-tests.ts",
    ]) {
      NodeFS.copyFileSync(
        NodePath.resolve(import.meta.dirname, file),
        NodePath.resolve(dir, "scripts/jones/ci", file),
      );
    }
    NodeFS.writeFileSync(NodePath.join(dir, "package.json"), '{"type":"module"}');
    NodeFS.writeFileSync(
      NodePath.join(server, "vite.config.ts"),
      'if (["T3_TASK_CACHE_READ_TOKEN","GH_TOKEN","GITHUB_TOKEN","JONES_SERVER_R2_READ_TOKEN"].some(k => k in process.env)) throw Error("credential reached Vitest");' +
        'export default {test:{fileParallelism:false,include:["src/**/*.test.ts"],globals:true}};',
    );
    const files = ["src/logic.test.ts", "src/migration.test.ts", "src/bootstrap.test.ts"];
    for (const failed of [true, false]) {
      for (const file of files) {
        const prefix = file === "src/bootstrap.test.ts" ? 'import "node:child_process";' : "";
        NodeFS.writeFileSync(
          NodePath.join(server, file),
          prefix +
            'test("case",()=>expect(1).toBe(' +
            (failed ? 0 : 1) +
            '));test.skip("pending",()=>{});',
        );
      }
      const captures = NodePath.join(dir, failed ? "failed" : "passing");
      const work = NodePath.join(captures, captureArtifactName(1, 1, 1));
      NodeFS.mkdirSync(work, { recursive: true });
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/jones/ci/server-hosted-run.mjs", "--shard", "1/1"],
        {
          cwd: dir,
          encoding: "utf8",
          env: {
            ...process.env,
            ...hosted,
            T3_TASK_CACHE_READ_TOKEN: "synthetic",
            GH_TOKEN: "synthetic",
            GITHUB_TOKEN: "synthetic",
            JONES_SERVER_R2_READ_TOKEN: "synthetic",
            RUNNER_TEMP: work,
            GITHUB_RUN_ID: "123",
            GITHUB_RUN_ATTEMPT: "1",
            GITHUB_SHA: "a".repeat(40),
            JONES_SERVER_SHARD_WEIGHTS_DIGEST: "",
          },
        },
      );
      const log = result.stdout + result.stderr;
      NodeAssert.equal(result.status, failed ? 1 : 0, log);
      NodeAssert.ok(NodeFS.existsSync(NodePath.join(work, "test-results.json")), log);
      const report = NodeFS.readFileSync(NodePath.join(work, "test-results.json"), "utf8");
      const summary = receipt(report, { outcome: failed ? "failure" : "success" });
      NodeAssert.equal(summary.totalTests, 6);
      NodeAssert.equal(summary.failedTests, failed ? 3 : 0);
      NodeAssert.equal(summary.pendingTests, 3);
      const events = NodeFS.readFileSync(
        NodePath.join(work, "hosted/server-timings.ndjson"),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      NodeAssert.deepEqual(
        events.filter((e) => e.event === "end").map((e) => e.path),
        files,
      );
      NodeAssert.deepEqual(
        events[0].lanes.map((lane) => ({ name: lane.name, workers: lane.workers })),
        [
          { name: "pure", workers: 4 },
          { name: "isolated", workers: 3 },
          { name: "stateful", workers: 2 },
        ],
      );
      NodeAssert.ok(
        events.findIndex((e) => e.event === "end" && e.path === files[0]) <
          events.findIndex((e) => e.event === "start" && e.path === files[1]),
      );
      NodeAssert.ok(
        events.findIndex((e) => e.event === "end" && e.path === files[1]) <
          events.findIndex((e) => e.event === "start" && e.path === files[2]),
      );
      NodeAssert.equal(events.at(-1).reason, failed ? "failed" : "passed");
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(work, "server-result-cache.json")), !failed);
      if (failed) continue;
      NodeAssert.equal(caseResults(JSON.parse(report), server).size, 3);
      const attempt = { attempt: 1, shardCount: 1 };
      const outcome = decideAggregate({
        testResult: "success",
        shardCount: 1,
        runAttempt: 1,
        runId: "123",
        sha: "a".repeat(40),
        selection: { mode: "checked-in", digest: "", sourceRunId: "" },
        captures: readCaptures(captures, attempt),
        cacheReceipts: readCaptures(captures, attempt, "server-result-cache.json"),
      });
      // The hosted lanes overlap files, so Server Timings declines to rewrite serial weights.
      NodeAssert.equal(outcome.status, "ineligible", outcome.reason);
      NodeAssert.match(outcome.reason, /ran parallel lanes; serial weights are not rewritten/);
      NodeAssert.equal(
        JSON.parse(NodeFS.readFileSync(NodePath.join(work, "server-result-cache.json"), "utf8"))
          .executionMode,
        "parallel",
      );
    }
  },
);
