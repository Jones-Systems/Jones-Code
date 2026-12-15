import { defineConfig } from "vite-plus";
import baseConfig from "../vite.config.ts";
import { typecheckTask } from "./jones/tsrs/task-cache.ts";
import packageJson from "./package.json" with { type: "json" };

// Opt in only suites that don't mock modules or change process state. New
// files keep their own forks until checked for shared-module safety.
const sharedFiles = [
  "build-cli-archive.test.ts",
  "jones/ci-native-gate/native-gate.test.ts",
  "jones/packaging/cliArchiveDependencies.test.ts",
  "jones/packaging/cliArchiveLockfile.test.ts",
  "jones/packaging/linuxRuntimeLibraries.test.ts",
  "jones/platforms/supportedTargets.test.ts",
  "jones/preview-companion/packageVariant.test.ts",
  "jones/server-shard-weights/aggregate.test.ts",
  "jones/server-shard-weights/envelope.test.ts",
  "jones/signing/profile.test.ts",
  "jones/updates/packaged-picker-scenario.test.ts",
  "lib/cli-external-packages.test.ts",
  "lib/dev-runner-lock.test.ts",
  "lib/dev-share.test.ts",
  "lib/linux-arm64-sea.test.ts",
  "lib/resolve-catalog.test.ts",
  "lib/sharded-tests.test.ts",
  "lib/tagged-source-version.test.ts",
  "lib/windows-jsign.test.ts",
  "linux-after-pack.test.ts",
  "linux-glibc.test.ts",
  "merge-release-update-manifests.test.ts",
  "merge-update-manifests.test.ts",
  "metrics/mobile/report.test.ts",
  "metrics/server/server-metrics.test.ts",
  "metrics/web/client-metrics.test.ts",
  "metrics/wire/wire-metrics.test.ts",
  "mobile-behavior/run.test.ts",
  "mobile-e2e/checks.test.ts",
  "mobile-native-client.test.ts",
  "notify-discord-release.test.ts",
  "prove-scenario.test.ts",
  "resolve-previous-release-tag.test.ts",
  "update-release-package-versions.test.ts",
];

const { projects: _projects, ...baseTest } = baseConfig.test ?? {};
const { include, exclude = [], ...defaults } = baseTest;

export default defineConfig({
  run: { tasks: { "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]) } },
  // Generated cached tasks must keep the root config's literal file selection.
  test:
    process.env.T3_CACHED_TEST_INCLUDE === "1"
      ? baseTest
      : {
          ...defaults,
          projects: [
            {
              extends: true,
              test: { name: "scripts-shared", include: sharedFiles, exclude, isolate: false },
            },
            {
              extends: true,
              test: {
                name: "scripts",
                ...(include && { include }),
                exclude: [...exclude, ...sharedFiles],
              },
            },
          ],
        },
});
