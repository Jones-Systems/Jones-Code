import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { localVitestWorkers } from "./local-vitest-workers.ts";

const run = (changes = {}) =>
  localVitestWorkers({
    argv: ["node", "/bin/vitest.mjs", "run"],
    env: {},
    invocation: {},
    parallelism: () => 16,
    load: () => 0,
    ...changes,
  });

NodeTest.test("a local run shares spare cores and keeps making progress under pressure", () => {
  for (const [cores, demand, expected] of [
    [1, 0, 1],
    [12, 0, 5],
    [14, 0, 6],
    [16, 0, 7],
    [16, 8.5, 3],
    [16, 22, 1],
    [32, 0, 15],
  ]) {
    NodeAssert.equal(run({ parallelism: () => cores, load: () => demand }).maxWorkers, expected);
  }
  NodeAssert.equal(run({ env: { VITEST_POOL_ID: "2" } }).maxWorkers, 1);
});

NodeTest.test("separately bundled projects share one sample, including a mobile opt-out", () => {
  const invocation = {};
  NodeAssert.equal(run({ invocation }).maxWorkers, 7);
  NodeAssert.equal(run({ invocation, load: () => 20 }).maxWorkers, 7);
  const mixed = {};
  NodeAssert.deepEqual(run({ invocation: mixed, includesMobile: true }), {});
  NodeAssert.deepEqual(run({ invocation: mixed }), {});
});

NodeTest.test("config environment changes cannot split the worker limit for one run", () => {
  const load = () => NodeAssert.fail("unexpected second host probe");
  for (const env of [{ CI: "false" }, { GITHUB_ACTIONS: "true" }, { VITEST_MAX_WORKERS: "2" }]) {
    const local = {};
    NodeAssert.equal(run({ invocation: local }).maxWorkers, 7);
    NodeAssert.equal(run({ invocation: local, env, load }).maxWorkers, 7);

    const optedOut = {};
    NodeAssert.deepEqual(run({ invocation: optedOut, env, load }), {});
    NodeAssert.deepEqual(run({ invocation: optedOut, load }), {});
  }
});

NodeTest.test("CI, environment overrides and other commands keep their own defaults", () => {
  const load = () => NodeAssert.fail("unexpected host probe");
  for (const env of [{ CI: "" }, { GITHUB_ACTIONS: "true" }, { VITEST_MAX_WORKERS: "9" }]) {
    NodeAssert.deepEqual(run({ env, load }), {});
  }
  for (const args of [
    ["vite", "build"],
    ["vp", "run", "dev"],
    ["vitest", "watch"],
  ]) {
    NodeAssert.deepEqual(run({ argv: ["node", ...args], env: { VITEST: "true" }, load }), {});
  }
});

NodeTest.test("Vitest keeps CLI priority, stricter projects and serial server files", async () => {
  const { parseCLI, resolveConfig } = await import("vite-plus/test/node");
  const workers = async (...args) => {
    const { options } = parseCLI(["vitest", "run", ...args]);
    const { test } = await resolveConfig(
      { ...options, config: false },
      {
        envDir: false,
        test: {
          ...run({ argv: ["node", "/bin/vitest.mjs", "run", ...args] }),
          projects: [
            { extends: true, test: { name: "unit" } },
            {
              extends: true,
              test: { name: "limited", maxWorkers: 2, sequence: { groupOrder: 1 } },
            },
            { extends: true, test: { name: "server", fileParallelism: false } },
          ],
        },
      },
    );
    return test.resolvedProjects.map(({ projectConfig }) => projectConfig.maxWorkers);
  };
  NodeAssert.deepEqual(await workers(), [7, 2, 1]);
  NodeAssert.deepEqual(await workers("--maxWorkers=9"), [9, 9, 1]);
  NodeAssert.deepEqual(await workers("--no-file-parallelism"), [1, 1, 1]);
});
