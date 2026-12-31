import packageConfig from "../../vite.package.config.ts";
import { defineConfig } from "vite-plus";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import "vite-plus/test/config";
import packageJson from "./package.json" with { type: "json" };

// Keep tests that replace GitHub environment variables in fresh forks.
const isolatedTests = [
  "src/server/GitHubAppSignIn.test.ts",
  "src/server/GitHubCredentials.test.ts",
];

// Load the shared contracts graph directly with Node's TypeScript support.
const workerOptions = { maxWorkers: 2, experimental: { viteModuleRunner: false } };

export default defineConfig({
  resolve: packageConfig.resolve!,
  run: { tasks: { "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]) } },
  test: {
    allowOnly: !process.env.CI,
    // Generated cached tasks already specify an exact file list.
    projects:
      process.env.T3_CACHED_TEST_INCLUDE === "1"
        ? [{ extends: "../../vite.config.ts", test: { name: "source-control-github" } }]
        : [
            {
              extends: "../../vite.config.ts",
              test: { name: "source-control-github-isolated", isolate: true, ...workerOptions },
              // Vite concatenates include arrays. Replace the inherited glob
              // so only the files excluded from the shared workers run here.
              plugins: [
                {
                  name: "source-control-github-isolated-tests",
                  config(config) {
                    if (config.test) config.test.include = isolatedTests;
                  },
                },
              ],
            },
            {
              extends: "../../vite.config.ts",
              test: {
                name: "source-control-github",
                exclude: isolatedTests,
                isolate: false,
                ...workerOptions,
              },
            },
          ],
  },
});
