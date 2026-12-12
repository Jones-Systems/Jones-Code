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

// Keep module mocks, credential and signing caches, and the Alchemy action
// that captures its first temporary file path in fresh forks.
const isolatedTests = [
  "src/agentActivity/ApnsClient.test.ts",
  "src/agentActivity/ApnsDeliveries.test.ts",
  "src/agentActivity/ApnsProviderTokens.test.ts",
  "src/clientConfig.test.ts",
  "src/environments/EnvironmentCredentials.test.ts",
  "src/http/Api.test.ts",
  "src/t3chat/T3ChatAccounts.test.ts",
];

export default defineConfig({
  run: { tasks: { "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]) } },
  resolve: { ...baseConfig.resolve },
  test: {
    ...baseTest,
    maxWorkers: 4,
    // Cached tasks already supply a literal file list. Keep their original isolation.
    ...(process.env.T3_CACHED_TEST_INCLUDE === "1"
      ? { include }
      : {
          projects: [
            {
              extends: true,
              test: { name: "relay-isolated", include: isolatedTests, isolate: true },
            },
            {
              extends: true,
              test: { name: "relay", include, exclude: isolatedTests, isolate: false },
            },
          ],
        }),
  },
});
