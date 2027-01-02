import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import {
  compilerFileCheck,
  type CompilerFileCheckResult,
  type CompilerWorkerData,
  type CompilerWorkerMessage,
  mobileRoot,
  requireFromMobile,
} from "./reactCompilerCoverage.worker.mts";

// Remove bailout entries and manual memoization when compilation starts; this check rejects stale entries.
const KNOWN_BAILOUTS: Record<string, string> = {
  "src/components/ui/Menu.tsx": "ref read during render",
  "src/features/diffs/nativeReviewDiffSurface.ts": "ref read during render",
  "src/features/threads/ThreadArrangementSheet.tsx": "ref read during render",
  "src/features/voice-input/useVoiceInputController.ts": "ref read during render",
  "src/native/T3ComposerEditor.ios.tsx": "ref read during render",
  "src/native/T3ComposerEditor.native.tsx": "ref read during render",
};

// Checked in the same Babel pass as bailout coverage so these files are not re-compiled serially.
const CACHED_CALL_CHECKS: Readonly<Record<string, readonly string[]>> = {
  "src/features/threads/ThreadFeed.tsx": ["deriveThreadFeedPresentation"],
  "src/features/threads/new-task-flow-provider.tsx": [
    "buildModelOptions",
    "repositoryGroupingKeyOf",
  ],
  "src/features/layout/AdaptiveWorkspaceLayout.tsx": ["registerWorkspaceInspector"],
};

const CACHED_CALL_TEST_FILES: Readonly<Record<string, string>> = {
  "caches the thread feed derivation": "src/features/threads/ThreadFeed.tsx",
  "caches the new-task model options and host environments":
    "src/features/threads/new-task-flow-provider.tsx",
  "registers the workspace inspector only when its renderer changes":
    "src/features/layout/AdaptiveWorkspaceLayout.tsx",
};

const sourceFiles = NodeFS.readdirSync(NodePath.join(mobileRoot, "src"), { recursive: true })
  .map(String)
  .filter((file) => /\.tsx?$/.test(file) && !/\.(test\.tsx?|d\.ts)$/.test(file))
  .map((file) => `src/${file.split(NodePath.sep).join("/")}`)
  .sort();

const fileByteSizes = new Map<string, number>(
  sourceFiles.map((file) => {
    try {
      return [file, NodeFS.statSync(NodePath.join(mobileRoot, file)).size] as const;
    } catch {
      return [file, 0] as const;
    }
  }),
);

// Order directories largest-first (and files largest-first within each directory) so each batched
// test only waits for its own directory's files while small directories pack the tail cleanly.
const directoryEntries: ReadonlyArray<readonly [string, readonly string[]]> = (() => {
  const byDir = new Map<string, string[]>();
  for (const file of sourceFiles) {
    const dir = NodePath.posix.dirname(file);
    const list = byDir.get(dir);
    if (list) list.push(file);
    else byDir.set(dir, [file]);
  }
  return [...byDir.entries()]
    .map(([dir, files]) => {
      const ordered = [...files].sort(
        (a, b) => (fileByteSizes.get(b) ?? 0) - (fileByteSizes.get(a) ?? 0),
      );
      const totalBytes = ordered.reduce((sum, file) => sum + (fileByteSizes.get(file) ?? 0), 0);
      const label = `compiles ${dir} (${ordered.length} ${ordered.length === 1 ? "file" : "files"})`;
      return { dir, label, ordered, totalBytes };
    })
    .sort((a, b) => b.totalBytes - a.totalBytes || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0))
    .map(({ label, ordered }) => [label, ordered] as const);
})();

const directoryFilesByTestName = new Map<string, readonly string[]>(directoryEntries);

// `vp run check:changed` filters individual files with `-t "compiles <file>$|^(?!.*compiles )"`.
// Keep per-file test registration whenever a test-name filter is active (or worker config is
// unavailable); on unfiltered full runs, batch by directory to cut Vitest per-test overhead.
const workerConfig = (
  globalThis as {
    readonly __vitest_worker__?: { readonly config?: { readonly testNamePattern?: RegExp } };
  }
).__vitest_worker__?.config;
const batchByDirectory = workerConfig !== undefined && workerConfig.testNamePattern === undefined;

const MAX_WORKERS = 8;
// Each worker loads its own copy of Babel. Amortize that cost across a batch.
const FILES_PER_WORKER = 8;

function startCompilerPool(
  files: readonly string[],
  cachedCallChecks: Readonly<Record<string, readonly string[]>>,
) {
  if (files.length < FILES_PER_WORKER) return;
  let running = Math.min(
    MAX_WORKERS,
    NodeOS.availableParallelism(),
    Math.max(2, Math.ceil(files.length / FILES_PER_WORKER)),
  );
  if (running < 2) return;

  // Preserve caller dispatch order (directory-aligned in batched mode, registration order when
  // filtered) so early tests never head-of-line block behind unrelated files.
  const orderedFiles = [...files];
  const results = new Map(
    orderedFiles.map((file) => [file, Promise.withResolvers<CompilerFileCheckResult>()] as const),
  );
  // Each test awaits its own file later; until then a rejection is not unhandled.
  for (const { promise } of results.values()) promise.catch(() => {});
  const rejectPending = (error: unknown) => {
    for (const { reject } of results.values()) reject(error);
  };

  const workerData: CompilerWorkerData = {
    kind: "react-compiler-coverage",
    files: orderedFiles,
    cachedCallChecks,
    nextIndex: new Int32Array(new SharedArrayBuffer(4)),
  };
  const workers = Array.from({ length: running }, () => {
    const worker = new NodeWorkerThreads.Worker(
      NodePath.join(import.meta.dirname, "reactCompilerCoverage.worker.mts"),
      { workerData },
    );
    worker.on("message", (message: CompilerWorkerMessage) => {
      const result = results.get(message.file);
      if ("error" in message) result?.reject(message.error);
      else
        result?.resolve({
          bailouts: message.bailouts,
          ...(message.cachedCalls ? { cachedCalls: message.cachedCalls } : {}),
        });
    });
    worker.once("error", rejectPending);
    worker.once("exit", (code) => {
      running -= 1;
      if (code !== 0 || running === 0) {
        rejectPending(new Error(`React Compiler worker exited with code ${code}`));
      }
    });
    return worker;
  });

  return {
    check: (file: string) => results.get(file)?.promise,
    terminate: () => Promise.all(workers.map((worker) => worker.terminate())),
  };
}

describe("React Compiler coverage", () => {
  let pool: ReturnType<typeof startCompilerPool>;
  const directChecks = new Map<string, CompilerFileCheckResult>();

  const checkFile = async (file: string): Promise<CompilerFileCheckResult> => {
    const pooled = pool?.check(file);
    if (pooled) return pooled;
    const cached = directChecks.get(file);
    if (cached) return cached;
    const computed = compilerFileCheck(file, CACHED_CALL_CHECKS[file]);
    directChecks.set(file, computed);
    return computed;
  };

  const compilerCachedCalls = async (file: string, callee: string): Promise<readonly boolean[]> => {
    const result = await checkFile(file);
    if (result.cachedCalls && callee in result.cachedCalls) {
      return result.cachedCalls[callee]!;
    }
    return compilerFileCheck(file, [callee]).cachedCalls?.[callee] ?? [];
  };

  // Start the pool before the Metro check so workers boot and load Babel in parallel.
  // `vp run check:changed` filters to the changed files, so pool only the selected ones.
  // oxlint-disable-next-line no-empty-pattern -- Vitest requires destructuring the first argument.
  beforeAll(({}, suite) => {
    const selectedFiles = new Set<string>();
    for (const task of suite.tasks) {
      if (task.type === "suite" && task.name === "source files") {
        for (const sourceTask of task.tasks) {
          if (sourceTask.mode !== "run") continue;
          if (batchByDirectory) {
            for (const file of directoryFilesByTestName.get(sourceTask.name) ?? []) {
              selectedFiles.add(file);
            }
          } else if (sourceTask.name.startsWith("compiles ")) {
            selectedFiles.add(sourceTask.name.slice("compiles ".length));
          }
        }
      } else if (task.mode === "run" && task.name in CACHED_CALL_TEST_FILES) {
        selectedFiles.add(CACHED_CALL_TEST_FILES[task.name]!);
      }
    }
    pool = startCompilerPool([...selectedFiles], CACHED_CALL_CHECKS);
  });

  afterAll(async () => {
    await pool?.terminate();
  });

  it("Metro's transformer applies the compiler", () => {
    const { transformer }: { transformer: { babelTransformerPath: string } } =
      requireFromMobile("./metro.base.js");
    const metroTransformer = requireFromMobile(transformer.babelTransformerPath);
    const filename = NodePath.join(
      mobileRoot,
      "src/features/archive/ArchivedThreadsRouteScreen.tsx",
    );
    const transformed = (reactCompiler: string) => {
      const { ast } = metroTransformer.transform({
        filename,
        src: NodeFS.readFileSync(filename, "utf8"),
        plugins: [],
        options: {
          dev: false,
          hot: false,
          platform: "ios",
          projectRoot: mobileRoot,
          type: "module",
          enableBabelRCLookup: false,
          experimentalImportSupport: false,
          customTransformOptions: { reactCompiler, routerRoot: "app" },
        },
      });
      return JSON.stringify(ast.program.body);
    };
    expect(transformed("true")).toContain("react/compiler-runtime");
    expect(transformed("false")).not.toContain("react/compiler-runtime");
  });

  describe("source files", () => {
    if (batchByDirectory) {
      it.each(directoryEntries)("%s", async (_label, files) => {
        const results = await Promise.all(
          files.map(async (file) => [file, await checkFile(file)] as const),
        );
        const failures: string[] = [];
        for (const [file, { bailouts }] of results) {
          if (file in KNOWN_BAILOUTS) {
            if (bailouts.length === 0) {
              failures.push(`${file} compiles now; remove it from KNOWN_BAILOUTS`);
            }
          } else if (bailouts.length > 0) {
            failures.push(`${file}:\n  ${bailouts.join("\n  ")}`);
          }
        }
        expect(failures, failures.join("\n")).toEqual([]);
      });
    } else {
      it.each(sourceFiles)("compiles %s", async (file) => {
        const { bailouts } = await checkFile(file);
        if (file in KNOWN_BAILOUTS) {
          expect(bailouts, `${file} compiles now; remove it from KNOWN_BAILOUTS`).not.toEqual([]);
        } else {
          expect(bailouts).toEqual([]);
        }
      });
    }
  });

  // The compiler once silently dropped this cache, so every
  // ThreadFeed render rebuilt the feed and handed LegendList a new data array.
  it("caches the thread feed derivation", async () => {
    expect(
      await compilerCachedCalls(
        "src/features/threads/ThreadFeed.tsx",
        "deriveThreadFeedPresentation",
      ),
    ).toEqual([true]);
  });

  // The compiler once silently dropped these caches, so the new-task context
  // value changed on every provider render and re-rendered every consumer.
  it("caches the new-task model options and host environments", async () => {
    const file = "src/features/threads/new-task-flow-provider.tsx";
    expect(await compilerCachedCalls(file, "buildModelOptions")).toEqual([true]);
    expect(await compilerCachedCalls(file, "repositoryGroupingKeyOf")).toEqual([true, true]);
  });

  // An uncached registration would re-register the workspace inspector on every render.
  it("registers the workspace inspector only when its renderer changes", async () => {
    expect(
      await compilerCachedCalls(
        "src/features/layout/AdaptiveWorkspaceLayout.tsx",
        "registerWorkspaceInspector",
      ),
    ).toEqual([true]);
  });

  it("lists only files that exist", () => {
    expect(Object.keys(KNOWN_BAILOUTS).filter((file) => !sourceFiles.includes(file))).toEqual([]);
  });
});
