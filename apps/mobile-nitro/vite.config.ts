import { localVitestWorkers } from "../../scripts/jones/ci/local-vitest-workers.ts";
import { guardLaptopTests } from "../../scripts/jones/laptop-test-guard.ts";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

guardLaptopTests("vite");

export default defineConfig({
  run: {
    tasks: {
      // Jones runs every workspace's typecheck through its verified compiler; the installed
      // effect-tsgo has no `tsrs` subcommand.
      typecheck: typecheckTask("node ../../scripts/jones/tsrs/typecheck.ts --noEmit"),
      test: {
        command: "vp test run",
        cache: {
          // Vitest reads and rewrites these caches while running otherwise unchanged tests.
          input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
          output: [],
        },
      },
    },
  },
  test: {
    ...localVitestWorkers(),
    environment: "node",
    // The saved-draft tests reload the app's modules for every simulated relaunch, which can pause
    // for more than Vitest's default 5 seconds when CI runs other packages beside them.
    testTimeout: 30_000,
    setupFiles: [
      "../../packages/shared/src/testing/i18n.ts",
      "../../packages/shared/src/testing/gitEnv.ts",
    ],
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
  },
});
