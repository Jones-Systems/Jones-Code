// oxlint-disable effecttsgo/node-builtin-import -- verifies native task caching in isolated subprocesses.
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
  readRunSummary,
} from "./cached-tests.ts";

describe("cachedTestTasks", () => {
  it("passes the checkout scratch to cached tasks and keys their results on it", () => {
    // Cached tasks run in a clean environment; an undeclared variable never reaches Vitest.
    expect(cachedTestEnv).toContain("JONES_CHECKOUT_TEST_SCRATCH");
    const tasks = cachedTestTasks(
      JSON.stringify({
        run: "r",
        files: ["src/a.test.ts", "src/fresh.test.ts"],
        groupSize: 1,
        uncached: ["src/fresh.test.ts"],
      }),
    );
    const cached = tasks[cachedTestTaskName(["src/a.test.ts"])]!.cache;
    expect(cached === false ? [] : cached.env).toContain("JONES_CHECKOUT_TEST_SCRATCH");
    expect(tasks[cachedTestTaskName(["src/fresh.test.ts"])]!.cache).toBe(false);
  });

  it("reuses individual results across unrelated directories, invalidates filesystem inputs, and never caches failures", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-tests-"));
    const root = NodePath.resolve(import.meta.dirname, "../..");
    const pkg = NodePath.join(directory, "server");
    const a = "server/a.test.ts";
    const b = "server/b.test.ts";
    let runId = 0;
    const run = async (files = ["a.test.ts", "b.test.ts"], uncached: Array<string> = []) => {
      runId += 1;
      const requestFile = NodePath.join(directory, "request.json");
      await NodeFSP.writeFile(
        requestFile,
        JSON.stringify({ run: String(runId), files, groupSize: 1, uncached }),
      );
      return new Promise<number | null>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          process.execPath,
          [NodePath.join(root, "node_modules/vite-plus/dist/bin.js"), "run", "test-cache"],
          {
            cwd: directory,
            env: {
              ...process.env,
              NODE_OPTIONS: "",
              VP_REMOTE_CACHE: "off",
              T3_CACHED_TESTS_FILE: requestFile,
              VITE_CACHE_PATH: NodePath.join(directory, "cache"),
              PATH: `${NodePath.join(root, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
            },
            stdio: "ignore",
          },
        );
        child.once("error", reject);
        child.once("close", resolve);
      });
    };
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
        `import {cachedTestInclude} from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(root, "scripts/lib/cached-tests.ts")).href)}; export default {test:{include:(await cachedTestInclude()) ?? ["**/*.test.ts"]}};`,
      );
      await NodeFSP.symlink(
        NodePath.join(root, "node_modules/vite-plus"),
        NodePath.join(directory, "node_modules/vite-plus"),
        "dir",
      );
      await NodeFSP.writeFile(NodePath.join(directory, "package.json"), '{"type":"module"}');
      await NodeFSP.writeFile(
        NodePath.join(directory, "vite.config.ts"),
        `import {cachedTestInclude, cachedTestTasks} from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(root, "scripts/lib/cached-tests.ts")).href)}; export default {run:{tasks:cachedTestTasks(process.env.T3_CACHED_TESTS_FILE, import.meta.dirname)},test:{include:(await cachedTestInclude()) ?? ["**/*.test.ts"]}};`,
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
      await NodeFSP.mkdir(NodePath.join(pkg, "other"));
      expect(await run()).toBe(0);
      const report = NodePath.join(pkg, cachedTestReportPath(cachedTestTaskName([a])));
      const originalReport = await NodeFSP.readFile(report, "utf8");
      expect(JSON.parse(originalReport).numPassedTests).toBe(1);
      await NodeFSP.unlink(report);
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      expect(await NodeFSP.readFile(report, "utf8")).toBe(originalReport);
      await NodeFSP.writeFile(NodePath.join(pkg, "other/unrelated.ts"), "export {};");
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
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
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      await NodeFSP.unlink(NodePath.join(directory, "report.json"));
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      expect(await NodeFSP.readFile(NodePath.join(directory, "report.json"), "utf8")).toBe("{}");
      const pastEnvironmentLimit = Array.from(
        { length: 2_000 },
        (_, index) => `${"long/".repeat(16)}${index}.test.ts`,
      );
      expect(await run(undefined, pastEnvironmentLimit)).toBe(0);
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });
});
