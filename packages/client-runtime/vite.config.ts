import { localVitestWorkers } from "../../scripts/jones/ci/local-vitest-workers.ts";
import { guardLaptopTests } from "../../scripts/jones/laptop-test-guard.ts";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import packageJson from "./package.json" with { type: "json" };
import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

guardLaptopTests("vite");

// A vi.mock factory cannot replace imports already cached by another test file.
// Keep files that mock modules in fresh forks.
const moduleMockTests = [
  "src/jones/commandPermissionCompatibility.test.ts",
  "src/jones/pullRequestReadCompatibility.test.ts",
  "src/jones/queue/commands.test.ts",
  "src/jones/settlementRestore/commands.test.ts",
  "src/jones/sync/commandIsolation.test.ts",
  "src/rpc/backgroundActivity.test.ts",
  "src/state/commandPermissions.test.ts",
  "src/state/projectCommands.test.ts",
  "src/state/pullRequests.test.ts",
  "src/state/serverTokenAccounting.test.ts",
  "src/state/vcs.test.ts",
  "src/state/vcsAction.test.ts",
];

export default defineConfig({
  run: { tasks: { "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]) } },
  test: {
    ...localVitestWorkers(),
    environment: "node",
    include: ["src/**/*.test.ts", "stories/**/*.story.ts", "benchmarks/**/*.test.ts"],
    setupFiles: [
      "../shared/src/testing/i18n.ts",
      "../shared/src/testing/longTempDir.ts",
      "../shared/src/testing/providerEnv.ts",
      "../shared/src/testing/gitEnv.ts",
    ],
    projects: [
      {
        extends: true,
        test: {
          name: "client-runtime",
          include: ["src/**/*.test.ts"],
          exclude: moduleMockTests,
          isolate: false,
        },
      },
      {
        extends: true,
        test: { name: "client-runtime-mocks", include: moduleMockTests },
      },
    ],
  },
});
