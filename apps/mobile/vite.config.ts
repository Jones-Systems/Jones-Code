import { localVitestWorkers } from "../../scripts/jones/ci/local-vitest-workers.ts";
import { guardLaptopTests } from "../../scripts/jones/laptop-test-guard.ts";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import packageJson from "./package.json" with { type: "json" };
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import * as NodeWorkerThreads from "node:worker_threads";
import { defineConfig, normalizePath } from "vite-plus";
import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";
import "vite-plus/test/config";

guardLaptopTests("vite");

const compilerCheck = "src/reactCompilerCoverage.test.ts";
const unitSetup = [
  "./src/i18n/testing.ts",
  "../../packages/shared/src/testing/longTempDir.ts",
  "../../packages/shared/src/testing/providerEnv.ts",
  "../../packages/shared/src/testing/gitEnv.ts",
];

const reactTests = [
  "src/jones/usage/AntigravityLimits.test.tsx",
  "src/features/browser/LocalPreviewRouteScreen.test.tsx",
  "src/features/settings/ReadAloudSection.test.tsx",
  "src/features/threads/ThreadGuestShareSheet.test.tsx",
  "src/features/threads/PendingUserInputCard.test.tsx",
  "src/features/threads/useSubmitAfterNativeImages.test.tsx",
  "src/features/workstreams/Controls.operations.test.tsx",
  "src/jones/threadVisits/RoutedThreadMetadata.test.tsx",
  "src/jones/threadVisits/useFocusedRoutedArrivalDwell.test.tsx",
  "src/jones/threadSwipeUnread/row.test.tsx",
  "src/jones/updates/actionJournal.test.ts",
  "src/jones/updates/JonesUpdateControls.test.tsx",
  "src/jones/updates/SettingsEnvironmentDetailRouteScreen.test.tsx",
  "src/jones/descendantApproval/DescendantApprovalCard.test.tsx",
  "src/jones/descendantApproval/PendingApprovalStack.test.tsx",
  "src/jones/mobileOrchestrator/OrchestratorComposer.test.tsx",
  "src/jones/mobileOrchestrator/OrchestratorAnswerNotice.test.tsx",
  "src/jones/settings/SettingsFileHealthNotice.test.tsx",
  "src/jones/modelOptions/useModelPickerFavoritesOnly.test.tsx",
  "src/features/threads/useHandoffProject.test.tsx",
  "src/features/threads/git/GitBranchesSheet.test.tsx",
  "src/features/threads/git/GitConfirmSheet.test.tsx",
  "src/features/threads/git/GitCommitSheet.test.tsx",
  "src/features/threads/new-task-flow-provider.test.tsx",
  "src/features/layout/workspace/workspace-tabs-state.test.ts",
  "src/state/use-thread-pr.demand.test.tsx",
  "src/state/use-terminal-session.test.tsx",
  "src/features/threads/git/GitBranchesSheet.occupancy.test.tsx",
  "src/features/threads/git/GitBranchesSheet.pagination.test.tsx",
  "src/features/files/useFileTreeEntries.test.tsx",
  "src/features/files/source-file-document.test.ts",
  "src/features/projects/AddProjectScreen.test.ts",
  "src/lib/useMediaVideoPlayback.test.tsx",
  "src/features/pull-requests/usePullRequestEnvironmentFallback.test.tsx",
  "src/lib/filePreview.test.ts",
  "src/features/threads/thread-inspector-navigation.test.tsx",
  "src/features/diffs/nativeReviewDiffSurface.test.tsx",
  "src/features/pull-requests/usePullRequestDiff.test.tsx",
  "src/components/ui/Dialog.android.test.tsx",
  "src/features/pull-requests/usePullRequestList.test.tsx",
  "src/features/pull-requests/PullRequestInlineCommentScreen.test.tsx",
  "src/components/ui/AppBar.android.test.tsx",
  "src/components/ui/AppBar.test.tsx",
  "src/components/ui/SearchField.test.tsx",
  "src/features/files/ZipArchiveView.test.tsx",
  "src/features/files/WorkspaceFileWebPreview.test.tsx",
  "src/features/pull-requests/guide/useReviewGuide.test.tsx",
  "src/features/settings/SettingsServerControlsRouteScreen.test.tsx",
  "src/features/settings/SettingsScheduledTasksRouteScreen.test.tsx",
  "src/features/settings/components/BranchNamingSettings.test.tsx",
  "src/features/threads/ThreadMarkdownImage.test.tsx",
  "src/components/ui/FilePreviewSession.test.tsx",
  "src/features/threads/UsageLimitRecoveryCard.test.tsx",
  "src/features/threads/NewTaskDraftRouteScreen.test.tsx",
  "src/native/NativeHeaderToolbar.test.tsx",
  "src/components/ComposerEditor.ios.test.tsx",
  "src/native/V5StackHeader.ios.test.tsx",
  "src/native/createV5StackNavigator.ios.test.tsx",
  "src/native/useRetryingImageSource.test.tsx",
  "src/state/queries.debounce.test.tsx",
  "src/state/use-selected-thread-requests.test.tsx",
  "src/state/use-vcs-action-state.test.tsx",
  "src/features/terminal/useTerminalExitNavigation.test.tsx",
  "src/features/threads/use-composer-command-menu.select.test.tsx",
  "src/features/threads/ThreadScreenHost.test.tsx",
  "src/features/threads/useThreadList.test.tsx",
  "src/features/home/home-route-visibility.test.tsx",
  "src/features/connection/ConnectionsNewRouteScreen.test.tsx",
  "src/features/devices/device-stream.browser.test.ts",
  "src/features/keyboard/keyboardControllerState.test.tsx",
  "src/widgets/SubscriptionUsageCoordinator.test.tsx",
];

const sourceRoot = `${normalizePath(NodeURL.fileURLToPath(new URL("./src", import.meta.url)))}/`;
// The CI package step always sets TEST_PACKAGES, including for a full run.
// Keep local file filters on the single Vitest command.
const splitCompiler = process.env.TEST_PACKAGES !== undefined;
const testCache = {
  // Vitest reads and rewrites these caches while running otherwise unchanged tests.
  input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
  output: [],
  env: ["T3_MOBILE_TEST_PLATFORM"],
  untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"],
};

const babelConfigPath = NodeURL.fileURLToPath(new URL("./babel.config.js", import.meta.url));
const babelWorkerUrl = new URL("./src/jones/testing/reactCompilerBabelWorker.mjs", import.meta.url);
const testPlatform = process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios";

const HEAVY_TEST_SUFFIX = "/src/reactCompilerCoverage.test.ts";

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

class MobileTestSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    if (this.ctx.config.sequence.shuffle || shuffleFilesRequested) {
      return shuffleDeterministically(files, this.ctx.config.sequence.seed);
    }
    const sorted = await super.sort(files);
    const heavy: TestSpecification[] = [];
    const rest: TestSpecification[] = [];
    for (const spec of sorted) {
      if (normalizePath(spec.moduleId).endsWith(HEAVY_TEST_SUFFIX)) {
        heavy.push(spec);
      } else {
        rest.push(spec);
      }
    }
    return [...heavy, ...rest];
  }
}

interface BabelTransformOutput {
  readonly code: string;
  readonly map?: object | null;
}

interface PendingBabelJob {
  readonly id: number;
  readonly filename: string;
  readonly code: string;
  readonly resolve: (value: BabelTransformOutput | null) => void;
  readonly reject: (reason?: unknown) => void;
}

interface BabelWorkerSlot {
  readonly worker: NodeWorkerThreads.Worker;
  active: PendingBabelJob | null;
}

class LazyBabelWorkerPool {
  readonly #maxWorkers = Math.min(6, Math.max(2, NodeOS.availableParallelism() - 1));
  readonly #slots: BabelWorkerSlot[] = [];
  readonly #queue: PendingBabelJob[] = [];
  readonly #cache = new Map<string, Promise<BabelTransformOutput | null>>();
  #nextJobId = 1;

  transform(code: string, filename: string): Promise<BabelTransformOutput | null> {
    const cacheKey = `${filename}\0${code}`;
    const existing = this.#cache.get(cacheKey);
    if (existing) return existing;

    const promise = new Promise<BabelTransformOutput | null>((resolve, reject) => {
      this.#queue.push({ id: this.#nextJobId++, filename, code, resolve, reject });
      this.#drain();
    });
    this.#cache.set(cacheKey, promise);
    promise.catch(() => {
      if (this.#cache.get(cacheKey) === promise) {
        this.#cache.delete(cacheKey);
      }
    });
    return promise;
  }

  #spawnSlot(): BabelWorkerSlot {
    const worker = new NodeWorkerThreads.Worker(babelWorkerUrl, {
      workerData: {
        babelConfigPath,
        mobileConfigUrl: import.meta.url,
        testPlatform,
      },
    });
    worker.unref();
    const slot: BabelWorkerSlot = { worker, active: null };
    worker.on(
      "message",
      (message: {
        readonly id: number;
        readonly code?: string | null;
        readonly map?: object | null;
        readonly error?: { readonly message: string; readonly stack?: string } | string;
      }) => {
        const job = slot.active;
        slot.active = null;
        worker.unref();
        if (job) {
          if (message.error) {
            const err =
              typeof message.error === "string"
                ? new Error(message.error)
                : Object.assign(new Error(message.error.message), { stack: message.error.stack });
            job.reject(err);
          } else {
            job.resolve(message.code ? { code: message.code, map: message.map } : null);
          }
        }
        this.#drain();
      },
    );
    worker.on("error", (error) => {
      const job = slot.active;
      slot.active = null;
      const index = this.#slots.indexOf(slot);
      if (index !== -1) this.#slots.splice(index, 1);
      job?.reject(error);
      this.#drain();
    });
    this.#slots.push(slot);
    return slot;
  }

  #drain(): void {
    while (this.#queue.length > 0) {
      let slot = this.#slots.find((candidate) => candidate.active === null);
      if (!slot && this.#slots.length < this.#maxWorkers) {
        slot = this.#spawnSlot();
      }
      if (!slot) return;
      const job = this.#queue.shift()!;
      slot.active = job;
      slot.worker.ref();
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers accept no target origin.
      slot.worker.postMessage({ id: job.id, filename: job.filename, code: job.code });
    }
  }
}

const babelWorkerPool = new LazyBabelWorkerPool();

export default defineConfig(({ mode }) => {
  if (mode === "test") {
    // Reuse compiled V8 bytecode across Vitest workers and the main Vite process.
    process.env.NODE_COMPILE_CACHE ??= `${import.meta.dirname}/node_modules/.cache/node-compile-cache`;
    if (typeof NodeModule.enableCompileCache === "function") {
      NodeModule.enableCompileCache();
    }
  }

  return {
    run: {
      tasks: {
        "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]),
        test: splitCompiler
          ? { command: [], dependsOn: ["test:compiler", "test:runtime"] }
          : { command: "vp test run", cache: testCache },
        "test:runtime": { command: "vp test run --project unit --project react", cache: testCache },
        "test:compiler": { command: "vp test run --project compiler", cache: testCache },
      },
    },
    resolve: {
      // gt-react-native loads react-native; its testing entry does not, and renders English with no provider.
      alias: [{ find: /^gt-react-native$/, replacement: "gt-react-native/testing" }],
    },
    test: {
      ...localVitestWorkers(),
      hookTimeout: 60_000,
      testTimeout: 60_000,
      sequence: {
        sequencer: MobileTestSequencer,
      },
      projects: [
        {
          extends: true,
          test: { name: "compiler", include: [compilerCheck], setupFiles: unitSetup },
        },
        {
          extends: true,
          test: {
            name: "unit",
            // Deferred draft saves must never run against the next file’s native mocks.
            pool: "forks",
            isolate: true,
            include: ["**/*.test.{ts,tsx,mjs}"],
            exclude: ["**/node_modules/**", compilerCheck, ...reactTests],
            setupFiles: unitSetup,
          },
        },
        {
          extends: true,
          plugins: [
            {
              name: `mobile-release-react-compiler-${testPlatform}`,
              enforce: "pre",
              async transform(code, id) {
                if (
                  !normalizePath(id).startsWith(sourceRoot) ||
                  !/\.tsx?$/.test(id) ||
                  /\.test\.tsx?$/.test(id)
                ) {
                  return;
                }
                const transformed = await babelWorkerPool.transform(code, id);
                return transformed ?? undefined;
              },
            },
          ],
          test: {
            name: "react",
            pool: "forks",
            isolate: true,
            include: reactTests,
            // Native components mock React Native and render through react-dom in these tests.
            environment: "jsdom",
            setupFiles: [
              "./src/i18n/testing.ts",
              "../../packages/shared/src/testing/providerEnv.ts",
              "../../packages/shared/src/testing/gitEnv.ts",
            ],
          },
        },
      ],
    },
  };
});
