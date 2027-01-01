import packageConfig from "../../vite.package.config.ts";
import * as NodeOS from "node:os";
import { defineConfig } from "vite-plus";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import "vite-plus/test/config";
import packageJson from "./package.json" with { type: "json" };

// Leave room for the SQLite tests' own workers on large hosts.
const maxWorkers = Math.min(6, NodeOS.availableParallelism());

// Module mocks need fresh imports. Spies, timers, environment changes and the
// native writer's global lease registry also need their own process.
const isolatedTests = [
  "src/Net.test.ts",
  "src/dispatcherFailoverOrder.test.ts",
  "src/dpop.test.ts",
  "src/jones/checkpointContention.test.ts",
  "src/jones/jonesActions.test.ts",
  "src/jones/nativeWriterFence.test.ts",
  "src/jones/sqliteWriterAdmission.test.ts",
  "src/logging.rotation.test.ts",
  "src/messageTimestamp.test.ts",
  "src/nodeSqliteClient.test.ts",
  "src/shell.test.ts",
  "src/testing/gitEnv.test.ts",
  "src/threadLinks.test.ts",
];

export default defineConfig({
  resolve: packageConfig.resolve!,
  run: { tasks: { "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]) } },
  test: {
    allowOnly: !process.env.CI,
    // Keep the root config's literal file selection for generated cached tasks.
    projects:
      process.env.T3_CACHED_TEST_INCLUDE === "1"
        ? [{ extends: "../../vite.config.ts", test: { name: "shared" } }]
        : [
            {
              extends: "../../vite.config.ts",
              test: { name: "shared-isolated", isolate: true, maxWorkers },
              // Vite concatenates inherited include arrays. Replace the root glob
              // so this project runs only the files excluded from the other one.
              plugins: [
                {
                  name: "shared-isolated-tests",
                  config(config) {
                    if (config.test) config.test.include = isolatedTests;
                  },
                },
              ],
            },
            {
              extends: "../../vite.config.ts",
              test: { name: "shared-reused", exclude: isolatedTests, isolate: false, maxWorkers },
            },
          ],
  },
});
