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
          lane.workers !== project.config.maxWorkers ||
          !project.config.isolate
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
      for (const lane of lanes)
        console.log(lane.name, lane.files.length, "files,", lane.workers, "workers");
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

// Vitest awaits every project in one group before starting the next. One
// invocation keeps the JSON, failure status and case counts native to Vitest.
export default {
  ...serverConfig,
  test: {
    ...serverConfig.test,
    // Project includes are concatenated with the parent by Vite.
    include: [],
    reporters: ["default", "github-actions", "json", progress()],
    outputFile: { json: NodePath.join(process.env.RUNNER_TEMP, "test-results.json") },
    projects: lanes.map(({ name, files, workers }, index) => ({
      extends: true,
      test: {
        name,
        include: files.map((file) => file.replace(/[\\*?[\]{}()!+@|]/g, "\\$&")),
        isolate: true,
        fileParallelism: workers > 1,
        maxWorkers: workers,
        sequence: { groupOrder: index + 1 },
      },
    })),
  },
};
