import { defineConfig } from "vite-plus";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import "vite-plus/test/config";
import packageJson from "./package.json" with { type: "json" };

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

const maxWorkers = 4;

export default defineConfig({
  run: { tasks: { "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]) } },
  test: {
    allowOnly: !process.env.CI,
    // Generated cached tasks already specify an exact file list.
    projects:
      process.env.T3_CACHED_TEST_INCLUDE === "1"
        ? [{ extends: "../../vite.config.ts", test: { name: "relay" } }]
        : [
            {
              extends: "../../vite.config.ts",
              test: { name: "relay-isolated", isolate: true, maxWorkers },
              // Vite concatenates include arrays. Replace the inherited glob
              // so only the files excluded from the shared workers run here.
              plugins: [
                {
                  name: "relay-isolated-tests",
                  config(config) {
                    if (config.test) config.test.include = isolatedTests;
                  },
                },
              ],
            },
            {
              extends: "../../vite.config.ts",
              test: { name: "relay", exclude: isolatedTests, isolate: false, maxWorkers },
            },
          ],
  },
});
