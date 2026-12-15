import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import {
  createPeriodicChromiumGc,
  hostedLinuxBrowserWorkers,
  localVitestWorkers,
  webBrowserChromiumLaunchOptions,
} from "./local-vitest-workers.ts";

const run = (changes = {}) =>
  localVitestWorkers({
    argv: ["node", "/bin/vitest.mjs", "run"],
    env: {},
    platform: "linux",
    invocation: {},
    parallelism: () => 16,
    ...changes,
  });

const unexpectedParallelism = () => NodeAssert.fail("unexpected parallelism probe");

NodeTest.test("local workers default to half the available cores on Linux and one on macOS", () => {
  for (const [cores, expected] of [
    [1, 1],
    [12, 6],
    [14, 7],
    [16, 8],
    [32, 16],
  ]) {
    NodeAssert.deepEqual(run({ parallelism: () => cores }), { maxWorkers: expected });
  }
  for (const cores of [12, 16]) {
    NodeAssert.deepEqual(run({ platform: "darwin", parallelism: () => cores }), { maxWorkers: 1 });
  }
});

NodeTest.test("nested Vitest runs stay serial ahead of every opt-out", () => {
  for (const platform of ["linux", "darwin"]) {
    for (const env of [
      {},
      { CI: "true" },
      { GITHUB_ACTIONS: "true" },
      { VITEST_MAX_WORKERS: "9" },
      { CI: "true", GITHUB_ACTIONS: "true", VITEST_MAX_WORKERS: "9" },
    ]) {
      NodeAssert.deepEqual(
        run({ platform, env: { ...env, VITEST_POOL_ID: "2" }, parallelism: unexpectedParallelism }),
        { maxWorkers: 1 },
      );
    }
  }
  NodeAssert.deepEqual(run({ env: { VITEST_POOL_ID: "2" }, includesMobile: true }), {
    maxWorkers: 1,
  });
});

NodeTest.test(
  "separately bundled projects share the first decision, including a mobile opt-out",
  () => {
    const invocation = {};
    NodeAssert.equal(run({ invocation }).maxWorkers, 8);
    NodeAssert.equal(
      run({ invocation, includesMobile: true, parallelism: unexpectedParallelism }).maxWorkers,
      8,
    );
    const mixed = {};
    NodeAssert.deepEqual(
      run({ invocation: mixed, includesMobile: true, parallelism: unexpectedParallelism }),
      {},
    );
    NodeAssert.deepEqual(run({ invocation: mixed, parallelism: unexpectedParallelism }), {});
  },
);

NodeTest.test("later config .env changes cannot split the worker limit for one run", () => {
  for (const env of [{ CI: "false" }, { GITHUB_ACTIONS: "true" }, { VITEST_MAX_WORKERS: "2" }]) {
    const local = {};
    NodeAssert.equal(run({ invocation: local }).maxWorkers, 8);
    NodeAssert.equal(
      run({ invocation: local, env, parallelism: unexpectedParallelism }).maxWorkers,
      8,
    );

    const optedOut = {};
    NodeAssert.deepEqual(
      run({ invocation: optedOut, env, parallelism: unexpectedParallelism }),
      {},
    );
    NodeAssert.deepEqual(run({ invocation: optedOut, parallelism: unexpectedParallelism }), {});
  }
});

NodeTest.test("explicit overrides and hosted GitHub Actions keep their own defaults", () => {
  for (const platform of ["linux", "darwin"]) {
    for (const env of [
      { VITEST_MAX_WORKERS: "9" },
      { GITHUB_ACTIONS: "true" },
      { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" },
    ]) {
      NodeAssert.deepEqual(run({ platform, env, parallelism: unexpectedParallelism }), {});
    }
  }
});

NodeTest.test("only hosted GitHub Actions bypass the macOS default for CI", () => {
  for (const env of [
    { CI: "" },
    { CI: "true" },
    { GITHUB_ACTIONS: "false" },
    { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" },
    { CI: "true", GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" },
  ]) {
    for (const platform of ["linux", "win32"]) {
      NodeAssert.deepEqual(run({ platform, env, parallelism: unexpectedParallelism }), {});
    }
    NodeAssert.deepEqual(run({ platform: "darwin", env, parallelism: unexpectedParallelism }), {
      maxWorkers: 1,
    });
  }
});

NodeTest.test("other commands keep their own defaults", () => {
  for (const args of [
    ["vite", "build"],
    ["vp", "run", "dev"],
    ["vitest", "watch"],
  ]) {
    NodeAssert.deepEqual(
      run({
        argv: ["node", ...args],
        env: { VITEST: "true", VITEST_POOL_ID: "2" },
        parallelism: unexpectedParallelism,
      }),
      {},
    );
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
  NodeAssert.deepEqual(await workers(), [8, 2, 1]);
  NodeAssert.deepEqual(await workers("--maxWorkers=9"), [9, 9, 1]);
  NodeAssert.deepEqual(await workers("--no-file-parallelism"), [1, 1, 1]);
});

NodeTest.test(
  "hosted Linux browser workers cap concurrency above 3 in a dedicated group without altering 4-vCPU or other environments",
  () => {
    const runBrowser = (changes = {}) =>
      hostedLinuxBrowserWorkers({
        argv: ["node", "/bin/vitest.mjs", "run"],
        env: { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" },
        platform: "linux",
        parallelism: () => 8,
        ...changes,
      });

    for (const cores of [1, 2, 4]) {
      NodeAssert.deepEqual(runBrowser({ parallelism: () => cores }), {});
    }
    for (const cores of [5, 8, 16]) {
      NodeAssert.deepEqual(runBrowser({ parallelism: () => cores }), {
        maxWorkers: 3,
        sequence: { groupOrder: 2 },
      });
    }
    NodeAssert.deepEqual(runBrowser({ env: { GITHUB_ACTIONS: "true" } }), {
      maxWorkers: 3,
      sequence: { groupOrder: 2 },
    });

    for (const env of [
      {},
      { CI: "true" },
      { GITHUB_ACTIONS: "false" },
      { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" },
      { GITHUB_ACTIONS: "true", VITEST_MAX_WORKERS: "4" },
      { GITHUB_ACTIONS: "true", VITEST_POOL_ID: "1" },
    ]) {
      NodeAssert.deepEqual(runBrowser({ env, parallelism: unexpectedParallelism }), {});
    }
    for (const platform of ["darwin", "win32"]) {
      NodeAssert.deepEqual(runBrowser({ platform, parallelism: unexpectedParallelism }), {});
    }
    NodeAssert.deepEqual(
      runBrowser({
        argv: ["node", "/bin/vitest.mjs", "watch"],
        parallelism: unexpectedParallelism,
      }),
      {},
    );
  },
);

NodeTest.test(
  "periodic Chromium GC collects once per N distinct test files on each page and tolerates CDP errors",
  async () => {
    const gcCalls = [];
    let detached = 0;
    const context = {
      async newCDPSession(page) {
        return {
          async send(method) {
            gcCalls.push({ page, method });
          },
          async detach() {
            detached += 1;
          },
        };
      },
    };
    const pageA = { id: "A" };
    const pageB = { id: "B" };
    const collect = createPeriodicChromiumGc({ everyFiles: 3 });

    // Repeated calls for the same file only count once.
    NodeAssert.equal(await collect({ context, page: pageA, testPath: "a1.test.tsx" }), false);
    NodeAssert.equal(await collect({ context, page: pageA, testPath: "a1.test.tsx" }), false);
    NodeAssert.equal(await collect({ context, page: pageA, testPath: "a2.test.tsx" }), false);
    // Page B tracks its own count independently.
    NodeAssert.equal(await collect({ context, page: pageB, testPath: "b1.test.tsx" }), false);
    NodeAssert.equal(gcCalls.length, 0);

    // Third distinct file on page A triggers GC and detaches its CDP session.
    NodeAssert.equal(await collect({ context, page: pageA, testPath: "a3.test.tsx" }), true);
    NodeAssert.equal(gcCalls.length, 1);
    NodeAssert.deepEqual(gcCalls[0], { page: pageA, method: "HeapProfiler.collectGarbage" });
    NodeAssert.equal(detached, 1);

    // Repeating the 3rd file does not re-trigger GC.
    NodeAssert.equal(await collect({ context, page: pageA, testPath: "a3.test.tsx" }), false);
    NodeAssert.equal(gcCalls.length, 1);

    // Failing CDP session is swallowed and still detaches if created.
    let failedDetach = 0;
    const failingContext = {
      async newCDPSession() {
        return {
          async send() {
            throw new Error("Target closed");
          },
          async detach() {
            failedDetach += 1;
          },
        };
      },
    };
    const pageC = { id: "C" };
    const collectEvery = createPeriodicChromiumGc({ everyFiles: 1 });
    NodeAssert.equal(
      await collectEvery({ context: failingContext, page: pageC, testPath: "c1.test.tsx" }),
      false,
    );
    NodeAssert.equal(failedDetach, 1);
    NodeAssert.equal(
      await collectEvery({ context: {}, page: pageC, testPath: "c2.test.tsx" }),
      false,
    );
    NodeAssert.equal(await collectEvery({ context, page: pageC, testPath: undefined }), false);
  },
);

NodeTest.test("web browser Chromium launch options apply Linux CI stability args cleanly", () => {
  const first = webBrowserChromiumLaunchOptions({ platform: "linux" });
  const second = webBrowserChromiumLaunchOptions({ platform: "linux" });
  NodeAssert.deepEqual(first, {
    launchOptions: {
      args: ["--disable-dev-shm-usage", "--disable-gpu"],
    },
  });
  NodeAssert.deepEqual(second, first);
  NodeAssert.notEqual(first.launchOptions, second.launchOptions);
  NodeAssert.notEqual(first.launchOptions?.args, second.launchOptions?.args);

  for (const platform of ["darwin", "win32"]) {
    NodeAssert.deepEqual(webBrowserChromiumLaunchOptions({ platform }), {});
  }
});

NodeTest.test(
  "Vitest resolves hosted Linux browser groupOrder and maxWorkers cleanly with unit, desktop, and CLI overrides",
  async () => {
    const { parseCLI, resolveConfig } = await import("vite-plus/test/node");
    const env = { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" };
    const resolveHosted = async (cores, ...args) => {
      const argv = ["node", "/bin/vitest.mjs", "run", ...args];
      const { options } = parseCLI(["vitest", "run", ...args]);
      const { test } = await resolveConfig(
        { ...options, config: false },
        {
          envDir: false,
          test: {
            ...localVitestWorkers({ argv, env, platform: "linux", invocation: {} }),
            projects: [
              { extends: true, test: { name: "unit" } },
              { extends: true, test: { name: "desktop-shared", sequence: { groupOrder: 1 } } },
              {
                extends: true,
                test: {
                  name: "browser",
                  ...hostedLinuxBrowserWorkers({
                    argv,
                    env,
                    platform: "linux",
                    parallelism: () => cores,
                  }),
                },
              },
            ],
          },
        },
      );
      return test.resolvedProjects.map(({ projectConfig }) => ({
        name: projectConfig.name,
        maxWorkers: projectConfig.maxWorkers,
        groupOrder: projectConfig.sequence.groupOrder,
      }));
    };

    const fourCoreRun = await resolveHosted(4);
    NodeAssert.equal(fourCoreRun[0].groupOrder, 0);
    NodeAssert.equal(fourCoreRun[1].groupOrder, 1);
    NodeAssert.equal(fourCoreRun[2].groupOrder, 0);

    const eightCoreRun = await resolveHosted(8);
    NodeAssert.equal(eightCoreRun[0].groupOrder, 0);
    NodeAssert.equal(eightCoreRun[1].groupOrder, 1);
    NodeAssert.deepEqual(eightCoreRun[2], { name: "browser", maxWorkers: 3, groupOrder: 2 });

    const singleWorker = await resolveHosted(8, "--maxWorkers=1");
    NodeAssert.deepEqual(
      singleWorker.map(({ maxWorkers }) => maxWorkers),
      [1, 1, 1],
    );
    const serial = await resolveHosted(8, "--no-file-parallelism");
    NodeAssert.deepEqual(
      serial.map(({ maxWorkers }) => maxWorkers),
      [1, 1, 1],
    );
  },
);
