/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// Jones resident search refresh. Refresh touches only resident search index variants, and one
// variant's failure leaves its sibling alone (moved from workspace/WorkspaceEntries.test.ts). A
// write waits for both resident refreshes, and cancelling it leaves the file (moved from
// workspace/WorkspaceFileSystem.test.ts).
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as LayerMap from "effect/LayerMap";
import * as Path from "effect/Path";
import * as RcMap from "effect/RcMap";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import * as WorkspaceSearchIndex from "../../workspace/WorkspaceSearchIndex.ts";
import { nativeWorkspaceTestLayer } from "../serverParallelism/nativeWorkspace.testkit.ts";

const entriesLayerTest = WorkspaceEntries.layer.pipe(
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(nativeWorkspaceTestLayer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.fn(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-workspace-entries-" });
});

const primeIndex = (
  entries: WorkspaceEntries.WorkspaceEntries["Service"],
  cwd: string,
  variant: WorkspaceSearchIndex.WorkspaceSearchIndexVariant,
) =>
  variant === "paths"
    ? Effect.asVoid(entries.list({ cwd }))
    : Effect.asVoid(
        entries.searchContents({
          cwd,
          query: "file",
          limit: 1,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
        }),
      );

it.layer(entriesLayerTest, { excludeTestServices: true })("WorkspaceEntries", (it) => {
  describe("refresh resident variants", () => {
    it.effect("refreshes only resident indexes using normalized workspace keys", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir();
        const path = yield* Path.Path;
        const cwdAlias = `${cwd}${path.sep}.`;
        const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
        const normalizedCwd = yield* workspacePaths.normalizeWorkspaceRoot(cwd);
        const refreshed: string[] = [];
        const lookup = vi.fn((key: string): ReturnType<typeof WorkspaceSearchIndex.layer> =>
          Layer.mock(WorkspaceSearchIndex.WorkspaceSearchIndex)({
            list: () => Effect.succeed({ entries: [], truncated: false }),
            refresh: () =>
              Effect.sync(() => {
                refreshed.push(key);
              }),
          }),
        );
        const indexes = yield* LayerMap.make(lookup, {
          idleTimeToLive: WorkspaceSearchIndex.WORKSPACE_INDEX_IDLE_TTL,
        });
        const entries = yield* WorkspaceEntries.make.pipe(
          Effect.provideService(WorkspaceSearchIndex.WorkspaceSearchIndexMap, indexes),
        );
        yield* entries.refresh(cwdAlias);
        expect(lookup).not.toHaveBeenCalled();
        const pathKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "paths");
        const contentKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "content");
        yield* primeIndex(entries, cwd, "paths");

        yield* entries.refresh(cwdAlias);

        expect(lookup).toHaveBeenCalledTimes(1);
        expect(refreshed).toEqual([pathKey]);
        expect(yield* RcMap.has(indexes.rcMap, contentKey)).toBe(false);
      }),
    );

    it.effect.each(
      WorkspaceSearchIndex.WORKSPACE_SEARCH_INDEX_VARIANTS.flatMap((failingVariant) =>
        (["create", "timeout", "refresh"] as const).map((failure) => ({ failingVariant, failure })),
      ),
    )(
      "invalidates only $failingVariant after $failure failure and refreshes its sibling",
      ({ failingVariant, failure }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTempDir();
          const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
          const normalizedCwd = yield* workspacePaths.normalizeWorkspaceRoot(cwd);
          const siblingVariant = failingVariant === "paths" ? "content" : "paths";
          const failedKey = WorkspaceSearchIndex.workspaceSearchIndexKey(
            normalizedCwd,
            failingVariant,
          );
          const siblingKey = WorkspaceSearchIndex.workspaceSearchIndexKey(
            normalizedCwd,
            siblingVariant,
          );
          const error =
            failure === "timeout"
              ? new WorkspaceSearchIndex.WorkspaceSearchIndexScanTimedOut({
                  cwd,
                  timeout: "15 seconds",
                })
              : new WorkspaceSearchIndex.WorkspaceSearchIndexRefreshFailed({
                  cwd,
                  reason: "test failure",
                });
          const refreshed: string[] = [];
          const lookup = vi.fn((key: string): ReturnType<typeof WorkspaceSearchIndex.layer> =>
            Layer.mock(WorkspaceSearchIndex.WorkspaceSearchIndex)({
              list: () => Effect.succeed({ entries: [], truncated: false }),
              searchContents: () => Effect.succeed({ matches: [], truncated: false }),
              refresh: () =>
                Effect.gen(function* () {
                  refreshed.push(key);
                  if (key === failedKey) return yield* error;
                }),
            }),
          );
          const indexes = yield* LayerMap.make(lookup, {
            idleTimeToLive: WorkspaceSearchIndex.WORKSPACE_INDEX_IDLE_TTL,
          });
          const entries = yield* WorkspaceEntries.make.pipe(
            Effect.provideService(WorkspaceSearchIndex.WorkspaceSearchIndexMap, {
              ...indexes,
              contextEffectOption: (key) =>
                failure === "create" && key === failedKey
                  ? Effect.fail(
                      new WorkspaceSearchIndex.WorkspaceSearchIndexCreateFailed({
                        cwd,
                        reason: "test acquisition failure",
                      }),
                    )
                  : indexes.contextEffectOption(key),
            }),
          );

          yield* primeIndex(entries, cwd, failingVariant);
          yield* primeIndex(entries, cwd, siblingVariant);
          yield* entries.refresh(cwd);

          expect(refreshed.toSorted()).toEqual(
            (failure === "create" ? [siblingKey] : [failedKey, siblingKey]).toSorted(),
          );
          expect(yield* RcMap.has(indexes.rcMap, failedKey)).toBe(false);
          expect(yield* RcMap.has(indexes.rcMap, siblingKey)).toBe(true);
          yield* indexes.contextEffect(failedKey);
          expect(lookup.mock.calls.map(([key]) => key)).toEqual([failedKey, siblingKey, failedKey]);
        }),
    );
  });
});

const layerKnownWorkspacesTest = Layer.succeed(
  KnownWorkspaces.KnownWorkspaces,
  KnownWorkspaces.KnownWorkspaces.of({
    contains: () => Effect.succeed(true),
    assertContains: () => Effect.void,
  }),
);

const fileSystemLayerTest = WorkspaceFileSystem.layer.pipe(
  Layer.provide(layerKnownWorkspacesTest),
  Layer.provideMerge(WorkspaceEntries.layer),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(nativeWorkspaceTestLayer),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-files-test-",
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const makeRefreshBarrierFixture = Effect.gen(function* () {
  const cwd = yield* makeTempDir();
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const normalizedCwd = yield* workspacePaths.normalizeWorkspaceRoot(cwd);
  const makeGate = Effect.gen(function* () {
    return {
      started: yield* Deferred.make<void>(),
      release: yield* Deferred.make<void>(),
      finished: yield* Deferred.make<void>(),
      interrupted: yield* Deferred.make<void>(),
    };
  });
  const gates = { paths: yield* makeGate, content: yield* makeGate };
  const indexes = yield* LayerMap.make(
    (key: string): ReturnType<typeof WorkspaceSearchIndex.layer> => {
      const gate =
        key === WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "paths")
          ? gates.paths
          : gates.content;
      return Layer.mock(WorkspaceSearchIndex.WorkspaceSearchIndex)({
        list: () => Effect.succeed({ entries: [], truncated: false }),
        searchContents: () => Effect.succeed({ matches: [], truncated: false }),
        refresh: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(gate.started, undefined);
            yield* Deferred.await(gate.release);
            yield* Deferred.succeed(gate.finished, undefined);
          }).pipe(Effect.onInterrupt(() => Deferred.succeed(gate.interrupted, undefined))),
      });
    },
    { idleTimeToLive: WorkspaceSearchIndex.WORKSPACE_INDEX_IDLE_TTL },
  );
  const entries = yield* WorkspaceEntries.make.pipe(
    Effect.provideService(WorkspaceSearchIndex.WorkspaceSearchIndexMap, indexes),
    Effect.provide(VcsProcess.layer),
  );
  yield* entries.list({ cwd });
  yield* entries.searchContents({
    cwd,
    query: "new",
    limit: 1,
    caseSensitive: false,
    wholeWord: false,
    useRegex: false,
  });
  const files = yield* WorkspaceFileSystem.make.pipe(
    Effect.provideService(WorkspaceEntries.WorkspaceEntries, entries),
    Effect.provide(layerKnownWorkspacesTest),
  );
  return { cwd, gates, files };
});

it.layer(fileSystemLayerTest, { excludeTestServices: true })("WorkspaceFileSystemLive", (it) => {
  describe("writeFile", () => {
    it.effect.each(WorkspaceSearchIndex.WORKSPACE_SEARCH_INDEX_VARIANTS)(
      "starts both resident refreshes and waits for both when %s finishes first",
      (first) =>
        Effect.gen(function* () {
          const { cwd, gates, files } = yield* makeRefreshBarrierFixture;
          const second = first === "paths" ? "content" : "paths";
          const writing = yield* files
            .writeFile({
              cwd,
              relativePath: "new.txt",
              contents: "written before refresh",
            })
            .pipe(Effect.forkChild);

          yield* Deferred.await(gates.paths.started);
          yield* Deferred.await(gates.content.started);
          expect(yield* Deferred.isDone(gates.paths.finished)).toBe(false);
          expect(yield* Deferred.isDone(gates.content.finished)).toBe(false);
          expect(writing.pollUnsafe()).toBeUndefined();
          yield* Deferred.succeed(gates[first].release, undefined);
          yield* Deferred.await(gates[first].finished);
          expect(writing.pollUnsafe()).toBeUndefined();
          expect(yield* Deferred.isDone(gates[second].finished)).toBe(false);
          yield* Deferred.succeed(gates[second].release, undefined);
          expect(yield* Fiber.join(writing)).toEqual({ relativePath: "new.txt" });
          expect(yield* Deferred.isDone(gates[second].finished)).toBe(true);
        }),
    );

    it.effect("cancels both resident refresh waits without rolling back the written file", () =>
      Effect.gen(function* () {
        const { cwd, gates, files } = yield* makeRefreshBarrierFixture;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const writing = yield* files
          .writeFile({
            cwd,
            relativePath: "new.txt",
            contents: "already written",
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(gates.paths.started);
        yield* Deferred.await(gates.content.started);

        yield* Fiber.interrupt(writing);

        // The save runs detached and passes the interrupt on after its caller is released.
        yield* Deferred.await(gates.paths.interrupted);
        yield* Deferred.await(gates.content.interrupted);
        expect(yield* Deferred.isDone(gates.paths.finished)).toBe(false);
        expect(yield* Deferred.isDone(gates.content.finished)).toBe(false);
        expect(yield* fileSystem.readFileString(path.join(cwd, "new.txt"))).toBe("already written");
      }),
    );
  });
});
