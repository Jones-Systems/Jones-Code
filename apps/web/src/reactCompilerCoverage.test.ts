// oxlint-disable effecttsgo/node-builtin-import -- compiles real source files on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { transform } from "oxc-transform-react";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const repoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../..",
);

const TRANSFORM_OPTIONS = {
  jsx: { runtime: "automatic", development: false, refresh: false },
  reactCompiler: { reportDiagnostics: true },
} as const;

const webSourceFiles = NodeFS.readdirSync(NodePath.join(repoRoot, "apps/web/src"), {
  recursive: true,
})
  .map(String)
  .filter((file) => /\.tsx?$/.test(file) && !/\.(test|browser)\.tsx?$/.test(file))
  .filter((file) => !file.endsWith(".gen.ts"))
  .map((file) => `apps/web/src/${file.split(NodePath.sep).join("/")}`)
  .sort();

const fileByteSizes = new Map<string, number>();

function fileByteSize(file: string): number {
  const cached = fileByteSizes.get(file);
  if (cached !== undefined) return cached;
  let size = 0;
  try {
    size = NodeFS.statSync(NodePath.join(repoRoot, file)).size;
  } catch {
    size = 0;
  }
  fileByteSizes.set(file, size);
  return size;
}

// `vp run check:changed` and boundary check recipes filter individual files with `-t`.
// Keep per-file test registration whenever a test-name filter is active (or worker config is
// unavailable); on unfiltered full runs, batch by directory to cut Vitest per-test overhead.
const workerConfig = (
  globalThis as {
    readonly __vitest_worker__?: { readonly config?: { readonly testNamePattern?: RegExp } };
  }
).__vitest_worker__?.config;
const batchByDirectory = workerConfig !== undefined && workerConfig.testNamePattern === undefined;

// Order directories largest-first (and files largest-first within each directory) so heavy
// directories start immediately and small directories pack the tail cleanly.
const directoryEntries: ReadonlyArray<readonly [string, readonly string[]]> = batchByDirectory
  ? (() => {
      const byDir = new Map<string, string[]>();
      for (const file of webSourceFiles) {
        const dir = NodePath.posix.dirname(file);
        const list = byDir.get(dir);
        if (list) list.push(file);
        else byDir.set(dir, [file]);
      }
      return [...byDir.entries()]
        .map(([dir, files]) => {
          const ordered = [...files].sort(
            (a, b) => fileByteSize(b) - fileByteSize(a) || (a < b ? -1 : 1),
          );
          const totalBytes = ordered.reduce((sum, file) => sum + fileByteSize(file), 0);
          const label = `compiles ${dir} (${ordered.length} ${ordered.length === 1 ? "file" : "files"})`;
          return { dir, label, ordered, totalBytes };
        })
        .sort((a, b) => b.totalBytes - a.totalBytes || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0))
        .map(({ label, ordered }) => [label, ordered] as const);
    })()
  : [];

const directoryFilesByTestName = new Map<string, readonly string[]>(directoryEntries);

// Files above this size dominate compilation latency (e.g. ChatView.tsx), so dispatch them
// before smaller files to avoid single-thread tail stalls.
const LARGE_FILE_BYTES = 50 * 1024;
const MAX_CONCURRENCY = 16;

const compileFile = async (file: string): Promise<readonly string[]> => {
  const absolute = NodePath.join(repoRoot, file);
  const result = await transform(
    absolute,
    NodeFS.readFileSync(absolute, "utf8"),
    TRANSFORM_OPTIONS,
  );
  return result.errors.map((error) => error.codeframe ?? error.message);
};

function startCompilerQueue(files: readonly string[]) {
  if (files.length <= 1) return;

  // Dispatch large files first (largest-first LPT) so the slowest files start at t=0,
  // then follow caller test order so early tests do not wait behind unrelated directories.
  const largeFiles: string[] = [];
  const regularFiles: string[] = [];
  for (const file of files) {
    if (fileByteSize(file) >= LARGE_FILE_BYTES) largeFiles.push(file);
    else regularFiles.push(file);
  }
  largeFiles.sort((a, b) => fileByteSize(b) - fileByteSize(a));
  const orderedFiles = [...largeFiles, ...regularFiles];

  const results = new Map(
    orderedFiles.map((file) => [file, Promise.withResolvers<readonly string[]>()] as const),
  );
  // Each test awaits its own file later; until then a rejection is not unhandled.
  for (const { promise } of results.values()) promise.catch(() => {});

  // oxc-transform-react's async `transform()` runs on Node's native libuv threadpool.
  // Keep slightly more tasks in flight than pool threads so worker threads stay saturated
  // without idle gaps between microtask hops or excess queued source buffers.
  const uvPoolSize = Number.parseInt(process.env.UV_THREADPOOL_SIZE ?? "", 10);
  const poolThreads = Number.isInteger(uvPoolSize) && uvPoolSize > 0 ? uvPoolSize : 4;
  const concurrency = Math.min(
    orderedFiles.length,
    MAX_CONCURRENCY,
    Math.max(poolThreads + 2, Math.min(NodeOS.availableParallelism(), poolThreads * 2)),
  );
  let nextIndex = 0;
  let stopped = false;

  const workers = Array.from({ length: concurrency }, async () => {
    while (!stopped) {
      const file = orderedFiles[nextIndex++];
      if (file === undefined) break;
      const deferred = results.get(file)!;
      try {
        deferred.resolve(await compileFile(file));
      } catch (error) {
        deferred.reject(error);
      }
    }
  });

  return {
    check: (file: string) => results.get(file)?.promise,
    stop: async () => {
      stopped = true;
      await Promise.all(workers);
    },
  };
}

// Lint reports most compiler bailouts, but not every one (try/finally, throw
// inside try). A skipped file still builds, just unmemoized, so check the output.
describe("React Compiler coverage", () => {
  let queue: ReturnType<typeof startCompilerQueue>;

  const checkFile = (file: string): Promise<readonly string[]> =>
    queue?.check(file) ?? compileFile(file);

  // `vp run check:changed` filters to the changed files, so queue only the selected ones.
  // oxlint-disable-next-line no-empty-pattern -- Vitest requires destructuring the first argument.
  beforeAll(({}, suite) => {
    const selectedFiles = new Set<string>();
    for (const task of suite.tasks) {
      if (task.mode !== "run") continue;
      if (batchByDirectory) {
        for (const file of directoryFilesByTestName.get(task.name) ?? []) {
          selectedFiles.add(file);
        }
      } else if (task.name.startsWith("compiles ")) {
        selectedFiles.add(task.name.slice("compiles ".length));
      }
    }
    queue = startCompilerQueue([...selectedFiles]);
  });

  afterAll(async () => {
    await queue?.stop();
  });

  if (batchByDirectory) {
    it.each(directoryEntries)("%s", async (_label, files) => {
      const results = await Promise.all(
        files.map(async (file) => [file, await checkFile(file)] as const),
      );
      const failures: string[] = [];
      for (const [file, bailouts] of results) {
        if (bailouts.length > 0) {
          failures.push(`${file}:\n  ${bailouts.join("\n  ")}`);
        }
      }
      expect(failures, failures.join("\n\n")).toEqual([]);
    });
  } else {
    it.each(webSourceFiles)("compiles %s", async (file) => {
      const bailouts = await checkFile(file);
      expect(bailouts).toEqual([]);
    });
  }
});
