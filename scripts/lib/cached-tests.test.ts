// @effect-diagnostics nodeBuiltinImport:off - verifies native task caching in isolated subprocesses.
import { describe, expect, it } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  cachedTestEnv,
  cachedTestReportPath,
  cachedTestTaskName,
  cachedTestTasks,
  matchesTestPath,
  readRunSummary,
} from "./cached-tests.ts";

describe("cachedTestTasks", () => {
  it("selects every test for a checkout-root path", () => {
    const root = NodePath.resolve(import.meta.dirname, "../..");
    for (const path of [".", root]) {
      expect(
        matchesTestPath("apps/server/src/auth/utils.test.ts", [
          NodePath.relative(root, NodePath.resolve(root, path)),
        ]),
      ).toBe(true);
    }
    expect(matchesTestPath("apps/server/src/auth/utils.test.ts", ["apps/server"])).toBe(true);
    expect(matchesTestPath("apps/server-other/a.test.ts", ["apps/server"])).toBe(false);
  });
  it("keeps a file's cache task stable when unrelated tests are added", () => {
    const first = cachedTestTasks(
      JSON.stringify({ run: "r", files: ["src/b.test.ts"], groupSize: 1 }),
    );
    const second = cachedTestTasks(
      JSON.stringify({ run: "r", files: ["src/a.test.ts", "src/b.test.ts"], groupSize: 1 }),
    );
    const key = Object.keys(first).find((key) => key !== "test-cache")!;
    expect(second[key]).toEqual(first[key]);
  });

  it("passes the checkout scratch and browser gates to cached tasks and keys results on them", () => {
    // Cached tasks run in a clean environment; an undeclared variable never reaches Vitest.
    const gates = [
      "JONES_CHECKOUT_TEST_SCRATCH",
      "T3CODE_TEST_HEADLESS_SHELL",
      "JONES_PREVIEW_COMPANION_CHROMIUM",
      "JONES_PREVIEW_COMPANION_SCRATCH",
    ];
    expect(cachedTestEnv).toEqual(expect.arrayContaining(gates));
    const tasks = cachedTestTasks(
      JSON.stringify({
        run: "r",
        files: ["src/a.test.ts", "src/fresh.test.ts"],
        groupSize: 1,
        uncached: ["src/fresh.test.ts"],
      }),
    );
    const cached = tasks[cachedTestTaskName(["src/a.test.ts"])]!.cache;
    expect(cached === false ? [] : cached.env).toEqual(expect.arrayContaining(gates));
    expect(tasks[cachedTestTaskName(["src/fresh.test.ts"])]!.cache).toBe(false);
  });

  it("keeps shell metacharacters in filenames out of the command", () => {
    const tasks = cachedTestTasks(
      JSON.stringify({ run: "r", files: ["src/a'$(touch injected).test.ts"], groupSize: 1 }),
    );
    const task = Object.entries(tasks).find(([key]) => key !== "test-cache")![1];
    expect(task.command).toBe("vp test run 'src/a'\"'\"'$(touch injected).test.ts'");
  });

  it("rejects paths outside the checkout, empty groups, and unsafe run ids", () => {
    for (const request of [
      { run: "r", files: ["../elsewhere.test.ts"], groupSize: 1 },
      { run: "r", files: ["/absolute.test.ts"], groupSize: 1 },
      { run: "r", files: ["src/a.test.ts"], groupSize: 0 },
      { files: ["src/a.test.ts"], groupSize: 1 },
      { run: "r; touch injected", files: ["src/a.test.ts"], groupSize: 1 },
    ]) {
      expect(() => cachedTestTasks(JSON.stringify(request))).toThrow();
    }
  });

  it("accepts spec files discovered by Vitest", () => {
    const tasks = cachedTestTasks(
      JSON.stringify({ run: "r", files: ["src/example.spec.ts"], groupSize: 1 }),
    );
    expect(
      Object.values(tasks).some((task) => task.command === "vp test run 'src/example.spec.ts'"),
    ).toBe(true);
  });

  it("does not add tasks without an explicit request", () => {
    expect(cachedTestTasks(undefined)).toEqual({});
  });

  it("reads only the task summary of the given run", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-tests-"));
    const write = async (version: string, run: string) => {
      const file = NodePath.join(directory, version, "last-summary.json");
      await NodeFSP.mkdir(NodePath.dirname(file));
      const tasks = cachedTestTasks(JSON.stringify({ run, files: ["a.test.ts"], groupSize: 1 }));
      await NodeFSP.writeFile(
        file,
        JSON.stringify({
          tasks: Object.entries(tasks).map(([task_name, task]) => ({
            task_name,
            command: task.command,
            result: {},
          })),
        }),
      );
    };
    try {
      expect(readRunSummary(NodePath.join(directory, "missing"), "own")).toBeUndefined();
      await NodeFSP.writeFile(NodePath.join(directory, "file"), "");
      expect(readRunSummary(NodePath.join(directory, "file"), "own")).toBeUndefined();
      await write("v18", "other");
      expect(readRunSummary(directory, "own")).toBeUndefined();
      await write("v19", "own");
      await NodeFSP.mkdir(NodePath.join(directory, "corrupt"));
      await NodeFSP.writeFile(NodePath.join(directory, "corrupt", "last-summary.json"), "{");
      expect(readRunSummary(directory, "own")?.tasks).toHaveLength(3);
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("reuses individual results, invalidates filesystem inputs, and never caches failures", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-tests-"));
    const root = NodePath.resolve(import.meta.dirname, "../..");
    const pkg = NodePath.join(directory, "server");
    const a = "server/a.test.ts";
    const b = "server/b.test.ts";
    let runId = 0;
    const run = (files = [a, b], uncached: Array<string> = []) =>
      new Promise<number | null>((resolve, reject) => {
        runId += 1;
        const child = NodeChildProcess.spawn(
          process.execPath,
          [NodePath.join(root, "node_modules/vite-plus/dist/bin.js"), "run", "test-cache"],
          {
            cwd: directory,
            env: {
              ...process.env,
              NODE_OPTIONS: "",
              VP_REMOTE_CACHE: "off",
              T3_CACHED_TESTS: JSON.stringify({
                run: String(runId),
                files,
                groupSize: 1,
                uncached,
                reportResults: true,
              }),
              VITE_CACHE_PATH: NodePath.join(directory, "cache"),
              PATH: `${NodePath.join(root, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
            },
            stdio: "ignore",
          },
        );
        child.once("error", reject);
        child.once("close", resolve);
      });
    const summary = async () =>
      readRunSummary(NodePath.join(directory, "cache"), String(runId))!.tasks.filter(
        (task) => task.result.CacheHit,
      ).length;
    try {
      await NodeFSP.mkdir(NodePath.join(directory, "node_modules"));
      await NodeFSP.mkdir(pkg);
      await NodeFSP.writeFile(
        NodePath.join(directory, "pnpm-workspace.yaml"),
        "packages: [server]\n",
      );
      await NodeFSP.writeFile(
        NodePath.join(pkg, "package.json"),
        '{"name":"server","type":"module"}',
      );
      await NodeFSP.writeFile(
        NodePath.join(pkg, "vite.config.ts"),
        'export default {test:{include:["*.test.ts"]}};',
      );
      await NodeFSP.symlink(
        NodePath.join(root, "node_modules/vite-plus"),
        NodePath.join(directory, "node_modules/vite-plus"),
        "dir",
      );
      await NodeFSP.writeFile(NodePath.join(directory, "package.json"), '{"type":"module"}');
      await NodeFSP.writeFile(
        NodePath.join(directory, "vite.config.ts"),
        `import {cachedTestTasks} from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(root, "scripts/lib/cached-tests.ts")).href)}; export default {run:{tasks:cachedTestTasks(process.env.T3_CACHED_TESTS, import.meta.dirname)},test:{include:["*.test.ts"]}};`,
      );
      await NodeFSP.writeFile(
        NodePath.join(pkg, "a.test.ts"),
        'import {test,expect} from "vite-plus/test"; import {readFileSync} from "node:fs"; test("fixture",()=>expect(readFileSync("fixture.txt","utf8")).toMatch(/^hello/));',
      );
      await NodeFSP.writeFile(
        NodePath.join(pkg, "b.test.ts"),
        'import {test,expect} from "vite-plus/test"; test("independent",()=>expect(1).toBe(1));',
      );
      await NodeFSP.writeFile(NodePath.join(pkg, "fixture.txt"), "hello");
      expect(await run()).toBe(0);
      const report = NodePath.join(pkg, cachedTestReportPath(cachedTestTaskName([a])));
      const originalReport = await NodeFSP.readFile(report, "utf8");
      expect(JSON.parse(originalReport).numPassedTests).toBe(1);
      await NodeFSP.unlink(report);
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      expect(await NodeFSP.readFile(report, "utf8")).toBe(originalReport);
      expect(await run([b])).toBe(0);
      expect(await summary()).toBe(1);
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      await NodeFSP.writeFile(NodePath.join(pkg, "fixture.txt"), "hello changed");
      expect(await run()).toBe(0);
      expect(await summary()).toBe(1);
      await NodeFSP.writeFile(NodePath.join(pkg, "fixture.txt"), "broken");
      expect(await run()).toBe(1);
      expect(await run()).toBe(1);
      expect(await summary()).toBe(1);
      await NodeFSP.writeFile(NodePath.join(pkg, "fixture.txt"), "hello again");
      await NodeFSP.writeFile(
        NodePath.join(pkg, "b.test.ts"),
        `import {test} from "vite-plus/test";
import {writeFileSync} from "node:fs";
import {execFileSync} from "node:child_process";
test("report", () => {
  const observed = execFileSync(process.execPath, ["-p", "JSON.stringify(process.env)"], {
    env: {},
    encoding: "utf8",
  });
  const childEnv = JSON.parse(observed);
  const tracingVars = ["FSPY_PAYLOAD", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES"]
    .filter((key) => key in childEnv);
  writeFileSync("report.json", JSON.stringify(tracingVars));
});`,
      );
      expect(await run(undefined, [b])).toBe(0);
      await NodeFSP.unlink(NodePath.join(pkg, "report.json"));
      expect(await run(undefined, [b])).toBe(0);
      expect(await NodeFSP.readFile(NodePath.join(pkg, "report.json"), "utf8")).toBe("[]");
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });
});
