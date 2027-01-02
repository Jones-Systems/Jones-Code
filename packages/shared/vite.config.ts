import packageConfig from "../../vite.package.config.ts";
import * as NodeOS from "node:os";
import { defineConfig, normalizePath } from "vite-plus";
import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import "vite-plus/test/config";
import packageJson from "./package.json" with { type: "json" };

// Leave room for the SQLite tests' own workers on large hosts.
const maxWorkers = Math.min(6, NodeOS.availableParallelism());

// Start the longest-running files alongside CPU-only suites so heavy
// SQLite/fsync suites do not pile onto disk simultaneously or sit queued
// behind smaller files at the end of the run.
const heavyTestSuffixes = [
  "/src/jones/sqliteReaders/outsideReader.test.ts",
  "/src/markdownChunks.test.ts",
  "/src/openVsxThemes.test.ts",
  "/src/markdownNativeAutolinks.test.ts",
  "/src/mcpResponsePayloads.test.ts",
  "/src/nodeSqliteClient.test.ts",
];

function heavyPriority(spec: TestSpecification): number {
  const normalized = normalizePath(spec.moduleId);
  const index = heavyTestSuffixes.findIndex((suffix) => normalized.endsWith(suffix));
  return index === -1 ? heavyTestSuffixes.length : index;
}

function shuffleDeterministically<T>(items: readonly T[], seed: number): T[] {
  const result = items.slice();
  let state = seed >>> 0 || 1;
  for (let i = result.length - 1; i > 0; i -= 1) {
    // Mulberry32 step for reproducible --sequence.shuffle file ordering.
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    const j = ((t ^ (t >>> 14)) >>> 0) % (i + 1);
    const tmp = result[i]!;
    result[i] = result[j]!;
    result[j] = tmp;
  }
  return result;
}

const shuffleFilesRequested = process.argv.some(
  (arg) =>
    arg === "--sequence.shuffle" ||
    arg === "--sequence.shuffle.files" ||
    arg === "--sequence.shuffle.files=true",
);

class SharedTestSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    if (this.ctx.config.sequence.shuffle || shuffleFilesRequested) {
      const canonical = [...files].sort(
        (left, right) =>
          left.project.name.localeCompare(right.project.name) ||
          left.moduleId.localeCompare(right.moduleId) ||
          left.pool.localeCompare(right.pool),
      );
      return shuffleDeterministically(canonical, this.ctx.config.sequence.seed);
    }
    const sorted = await super.sort(files);
    return [...sorted].sort((left, right) => heavyPriority(left) - heavyPriority(right));
  }
}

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
    sequence: {
      sequencer: SharedTestSequencer,
    },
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
