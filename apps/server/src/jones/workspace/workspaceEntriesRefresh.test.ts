/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// Jones: refresh touches only resident search index variants, and one variant's failure leaves
// its sibling alone. Moved from workspace/WorkspaceEntries.test.ts.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as LayerMap from "effect/LayerMap";
import * as Path from "effect/Path";
import * as RcMap from "effect/RcMap";
import { vi } from "vite-plus/test";

import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as WorkspaceEntries from "../../workspace/WorkspaceEntries.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import * as WorkspaceSearchIndex from "../../workspace/WorkspaceSearchIndex.ts";
import { nativeWorkspaceTestLayer } from "../serverParallelism/nativeWorkspace.testkit.ts";

const layerTest = WorkspaceEntries.layer.pipe(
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

it.layer(layerTest, { excludeTestServices: true })("WorkspaceEntries", (it) => {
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
