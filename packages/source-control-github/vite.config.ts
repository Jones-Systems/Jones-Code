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

// Keep tests that replace GitHub environment variables in fresh forks.
const isolatedTests = [
  "src/server/GitHubAppSignIn.test.ts",
  "src/server/GitHubCredentials.test.ts",
];

export default defineConfig({
  run: { tasks: { "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]) } },
  resolve: { ...baseConfig.resolve },
  test: {
    ...baseTest,
    maxWorkers: 2,
    // Load the shared contracts graph directly with Node's TypeScript support.
    experimental: { viteModuleRunner: false },
    // Cached tasks already supply a literal file list. Keep their original isolation.
    ...(process.env.T3_CACHED_TEST_INCLUDE === "1"
      ? { include }
      : {
          projects: [
            {
              extends: true,
              test: {
                name: "source-control-github-isolated",
                include: isolatedTests,
                isolate: true,
              },
            },
            {
              extends: true,
              test: {
                name: "source-control-github",
                include,
                exclude: isolatedTests,
                isolate: false,
              },
            },
          ],
        }),
  },
});
