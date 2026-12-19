/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// Jones: a write waits for both resident search refreshes, and cancelling it leaves the file.
// Moved from workspace/WorkspaceFileSystem.test.ts.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as LayerMap from "effect/LayerMap";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import * as WorkspaceSearchIndex from "../../workspace/WorkspaceSearchIndex.ts";
import { nativeWorkspaceTestLayer } from "../serverParallelism/nativeWorkspace.testkit.ts";

const layerKnownWorkspacesTest = Layer.succeed(
  KnownWorkspaces.KnownWorkspaces,
  KnownWorkspaces.KnownWorkspaces.of({
    contains: () => Effect.succeed(true),
    assertContains: () => Effect.void,
  }),
);

const layerTest = WorkspaceFileSystem.layer.pipe(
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

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-workspace-files-",
  });
});

const makeRefreshBarrierFixture = Effect.gen(function* () {
  const cwd = yield* makeTempDir;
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

it.layer(layerTest, { excludeTestServices: true })("WorkspaceFileSystemLive", (it) => {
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

        expect(yield* Deferred.isDone(gates.paths.interrupted)).toBe(true);
        expect(yield* Deferred.isDone(gates.content.interrupted)).toBe(true);
        expect(yield* Deferred.isDone(gates.paths.finished)).toBe(false);
        expect(yield* Deferred.isDone(gates.content.finished)).toBe(false);
        expect(yield* fileSystem.readFileString(path.join(cwd, "new.txt"))).toBe("already written");
      }),
    );
  });
});
