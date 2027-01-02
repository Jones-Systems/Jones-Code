import { localVitestWorkers } from "../../scripts/jones/ci/local-vitest-workers.ts";
import { guardLaptopTests } from "../../scripts/jones/laptop-test-guard.ts";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import { cachedTestInclude } from "../../scripts/lib/cached-tests.ts";
import packageJson from "./package.json" with { type: "json" };
import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

guardLaptopTests("vite");

const include = (await cachedTestInclude(process.env, process.argv, import.meta.dirname)) ?? [
  "src/**/*.test.ts",
  "stories/**/*.story.ts",
  "benchmarks/**/*.test.ts",
];

export default defineConfig({
  run: { tasks: { "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]) } },
  test: {
    ...localVitestWorkers(),
    name: "client-runtime",
    environment: "node",
    include,
    isolate: false,
    setupFiles: ["../shared/src/testing/i18n.ts"],
  },
});
