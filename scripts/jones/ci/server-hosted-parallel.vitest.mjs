import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import serverConfig from "../../../apps/server/vite.config.ts";
import { hostedServer, serverLanes } from "./server-hosted-lanes.mjs";

if (!hostedServer(process.env)) throw new Error("Expected a GitHub-hosted Ubuntu 24.04 PR");
const root = NodePath.resolve(import.meta.dirname, "../../../apps/server");
const { shard, files } = JSON.parse(process.env.JONES_HOSTED_SERVER_PLAN);
const lanes = serverLanes(files, root, process.env);
const planned = new Map(lanes.flatMap((lane) => lane.files.map((file) => [file, lane])));
const directory = NodePath.join(process.env.RUNNER_TEMP, "hosted");
const timings = NodePath.join(directory, "server-timings.ndjson");
const cases = NodePath.join(process.env.RUNNER_TEMP, "server-case-events.ndjson");
const leakSetup = NodePath.join(import.meta.dirname, "server-hosted-pure-leaks.setup.mjs");

// Serial weights use time since the previous file ended. Keep overlapping
// observations separate so they cannot be consumed as serial measurements.
function progress() {
  const completedFiles = [];
  const started = performance.now();
  const elapsedMs = () => performance.now() - started;
  const write = (path, event) => NodeFS.appendFileSync(path, JSON.stringify(event) + "\n");
  function record(event, module) {
    const path = NodePath.relative(root, module.moduleId);
    const errors = module.errors();
    write(timings, {
      type: "module",
      event,
      path,
      elapsedMs: elapsedMs(),
      state: module.state(),
      errorCount: errors.length,
      errors: errors.slice(0, 3).map((error) => error.message?.slice(0, 1000)),
      ...(event === "end" ? { diagnostic: module.diagnostic() } : {}),
    });
    if (event === "end") completedFiles.push(path);
  }
  function detail(event, entity, hookName, state) {
    write(cases, {
      event,
      elapsedMs: elapsedMs(),
      relativeModuleId: (entity.module ?? entity).relativeModuleId,
      entityId: entity.id,
      entityName: entity.fullName,
      hookName,
      state,
    });
  }
  return {
    onTestRunStart(specs) {
      const remaining = new Set(files);
      for (const { moduleId, project } of specs) {
        const file = NodePath.relative(root, moduleId);
        const lane = planned.get(file);
        if (
          !remaining.delete(file) ||
          lane?.name !== project.name ||
          project.config.maxWorkers !== (project.config.fileParallelism ? lane.workers : 1) ||
          project.config.isolate !== (lane.name !== "pure") ||
          project.config.setupFiles.includes(leakSetup) !== (lane.name === "pure")
        )
          throw new Error("Unexpected hosted test assignment for " + file);
      }
      if (remaining.size) throw new Error("Hosted test missing: " + [...remaining].join(", "));
      NodeFS.mkdirSync(directory);
      const [shardIndex, shardCount] = shard.split("/").map(Number);
      write(timings, {
        type: "header",
        schema: "jones.server-hosted-timings/v1",
        shardIndex,
        shardCount,
        runId: process.env.GITHUB_RUN_ID,
        runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT),
        githubSha: process.env.GITHUB_SHA,
        lanes,
      });
      for (const lane of lanes) {
        const project = specs.find(({ project }) => project.name === lane.name).project;
        console.log(lane.name, lane.files.length, "files,", project.config.maxWorkers, "workers");
      }
    },
    onTestModuleQueued: (module) => record("queued", module),
    onTestModuleCollected: (module) => record("collected", module),
    onTestModuleStart: (module) => record("start", module),
    onTestModuleEnd: (module) => record("end", module),
    onTestCaseReady: (test) => detail("case-ready", test),
    onTestCaseResult: (test) => detail("case-result", test, undefined, test.result().state),
    onHookStart: (hook) => detail("hook-start", hook.entity, hook.name),
    onHookEnd: (hook) => detail("hook-end", hook.entity, hook.name),
    onTestRunEnd(_modules, errors, reason) {
      write(timings, {
        type: "terminal",
        reason,
        unhandledErrorCount: errors.length,
        completedFiles,
        elapsedMs: elapsedMs(),
      });
      if (
        reason === "passed" &&
        (new Set(completedFiles).size !== files.length ||
          completedFiles.length !== files.length ||
          completedFiles.some((file) => !planned.has(file)))
      )
        throw new Error("Hosted test completions do not match the shard");
    },
  };
}

// Keep the group barrier: overlapping the 4/3/2-worker lanes would exceed
// the hosted runner's four-vCPU budget and contend with stateful tests.
export default {
  ...serverConfig,
  test: {
    ...serverConfig.test,
    // Project includes are concatenated with the parent by Vite.
    include: [],
    setupFiles: [],
    reporters: ["default", "github-actions", "json", progress()],
    outputFile: { json: NodePath.join(process.env.RUNNER_TEMP, "test-results.json") },
    projects: lanes.map(({ name, files, workers }, index) => ({
      extends: true,
      test: {
        name,
        include: files.map((file) => file.replace(/[\\*?[\]{}()!+@|]/g, "\\$&")),
        isolate: name !== "pure",
        // Pure files cannot use Git, the migration template or the managed service
        // environment. Those setups write worker state each time a file is loaded.
        setupFiles: name === "pure" ? [leakSetup] : serverConfig.test.setupFiles,
        fileParallelism: workers > 1,
        maxWorkers: workers,
        sequence: { groupOrder: index + 1, ...(name === "pure" ? { hooks: "stack" } : {}) },
      },
    })),
  },
};
