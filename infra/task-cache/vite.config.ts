import { defineConfig } from "vite-plus";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import baseConfig from "../../vite.config.ts";
import { configDefaults } from "vite-plus/test/config";
import packageJson from "./package.json" with { type: "json" };

const {
  projects: _rootProjects,
  include = configDefaults.include,
  ...baseTest
} = baseConfig.test ?? {};

// Keep the database module mock and fake clock in fresh forks.
const isolatedTests = ["src/Cache.test.ts", "src/telemetryAuth.test.ts"];

export default defineConfig({
  run: { tasks: { "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]) } },
  resolve: { ...baseConfig.resolve },
  test: {
    ...baseTest,
    maxWorkers: 3,
    // Cached tasks already supply a literal file list. Keep their original isolation.
    ...(process.env.T3_CACHED_TEST_INCLUDE === "1"
      ? { include }
      : {
          projects: [
            {
              extends: true,
              test: { name: "task-cache-isolated", include: isolatedTests, isolate: true },
            },
            {
              extends: true,
              test: { name: "task-cache", include, exclude: isolatedTests, isolate: false },
            },
          ],
        }),
  },
});
