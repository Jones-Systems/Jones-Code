import { localVitestWorkers } from "../../scripts/jones/ci/local-vitest-workers.ts";
import { guardLaptopTests } from "../../scripts/jones/laptop-test-guard.ts";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import { cachedTestInclude } from "../../scripts/lib/cached-tests.ts";
import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

guardLaptopTests("vite");

const defaultInclude = ["src/**/*.test.ts", "scripts/**/*.test.ts"];

// Module mocks, global stubs/polyfills, fake timers, and module-reset tests need fresh forks.
const isolatedTests = [
  "src/features/home/threadUndoNotice.test.ts",
  "src/features/thread/mcpAppRelayDocument.test.ts",
  "src/features/usage/usageLimitsRefresh.test.ts",
  "src/features/voice/environmentTranscriber.test.ts",
  "src/i18n/messages.test.ts",
  "src/jones/savedDrafts/deletedThread.test.ts",
  "src/jones/savedDrafts/draftFiles.test.ts",
  "src/jones/savedDrafts/failedRead.test.ts",
  "src/jones/savedDrafts/savedComputers.test.ts",
  "src/jones/shownBranch/gitAction.test.ts",
  "src/jones/signOut/signOut.test.ts",
  "src/platform/startupTrace.test.ts",
  "src/state/composerAttachments.test.ts",
  "src/state/composerDrafts.test.ts",
  "src/state/newChat.test.ts",
  "src/state/projectClones.test.ts",
  "src/state/reviewComments.test.ts",
  "src/widgets/subscriptionUsageSnapshot.test.ts",
];

const cachedInclude = await cachedTestInclude();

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
    testTimeout: 30_000,
    setupFiles: [
      "../../packages/shared/src/testing/i18n.ts",
      "../../packages/shared/src/testing/gitEnv.ts",
    ],
    // Keep literal file selection for generated cached test tasks.
    ...(process.env.T3_CACHED_TEST_INCLUDE === "1"
      ? { include: cachedInclude ?? defaultInclude }
      : {
          projects: [
            {
              extends: true,
              test: {
                name: "mobile-nitro",
                include: defaultInclude,
                exclude: isolatedTests,
                isolate: false,
              },
            },
            {
              extends: true,
              test: {
                name: "mobile-nitro-isolated",
                include: isolatedTests,
                isolate: true,
              },
            },
          ],
        }),
  },
});
