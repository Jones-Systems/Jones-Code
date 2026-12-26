import { defineConfig } from "vite-plus";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import "vite-plus/test/config";
import packageJson from "./package.json" with { type: "json" };

export default defineConfig({
  run: {
    tasks: {
      "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]),
      test: {
        command: "vp test run",
        cache: {
          // Vitest reads and rewrites these caches while running otherwise unchanged tests.
          input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
          output: [],
          untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"],
        },
      },
    },
  },
  test: {
    allowOnly: !process.env.CI,
    projects: [
      {
        extends: "../../vite.config.ts",
        test: {
          name: "source-control-tanstack-source",
          isolate: false,
          maxWorkers: 1,
          // Load the shared contracts graph directly with Node's TypeScript support.
          experimental: { viteModuleRunner: false },
        },
      },
    ],
  },
});
