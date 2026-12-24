import type {
  ProjectEntryKind,
  ProjectListEntriesResult,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesResult,
} from "@t3tools/contracts/project";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as LayerMap from "effect/LayerMap";
import {
  WorkspaceSearchIndexSearchFailed,
  WorkspaceSearchIndexRefreshFailed,
  WorkspaceSearchIndexScanTimedOut,
} from "../jones/serverCompute/workspaceErrors.ts";
export * from "../jones/serverCompute/workspaceErrors.ts";
import { makeSearchWorkerProxy } from "../jones/workspace/searchWorkerProxy.ts";

export const WORKSPACE_INDEX_IDLE_TTL = "15 minutes";
export class WorkspaceSearchIndex extends Context.Service<
  WorkspaceSearchIndex,
  {
    readonly list: () => Effect.Effect<ProjectListEntriesResult, WorkspaceSearchIndexSearchFailed>;
    readonly search: (
      query: string,
      limit: number,
      kind?: ProjectEntryKind,
      imageOnly?: boolean,
    ) => Effect.Effect<ProjectSearchEntriesResult, WorkspaceSearchIndexSearchFailed>;
    readonly searchContents: (
      input: Omit<ProjectSearchContentsInput, "cwd">,
    ) => Effect.Effect<
      ProjectSearchContentsResult,
      WorkspaceSearchIndexSearchFailed | WorkspaceSearchIndexScanTimedOut
    >;
    readonly refreshContent: () => Effect.Effect<
      void,
      WorkspaceSearchIndexRefreshFailed | WorkspaceSearchIndexScanTimedOut
    >;
    readonly refresh: (
      mode?: "passive",
    ) => Effect.Effect<void, WorkspaceSearchIndexRefreshFailed | WorkspaceSearchIndexScanTimedOut>;
  }
>()("t3/workspace/WorkspaceSearchIndex") {}

const make = Effect.fn("WorkspaceSearchIndex.make")(
  (cwd: string, variant: WorkspaceSearchIndexVariant = "paths") =>
    makeSearchWorkerProxy({ cwd, variant }).pipe(Effect.map(WorkspaceSearchIndex.of)),
);

export const WORKSPACE_SEARCH_INDEX_VARIANTS = ["paths", "content"] as const;
export type WorkspaceSearchIndexVariant = (typeof WORKSPACE_SEARCH_INDEX_VARIANTS)[number];

export const workspaceSearchIndexKey = (cwd: string, variant: WorkspaceSearchIndexVariant) =>
  `${variant}\n${cwd}`;

function parseWorkspaceSearchIndexKey(key: string): {
  readonly cwd: string;
  readonly variant: WorkspaceSearchIndexVariant;
} {
  const separatorIndex = key.indexOf("\n");
  return {
    variant: key.slice(0, separatorIndex) as WorkspaceSearchIndexVariant,
    cwd: key.slice(separatorIndex + 1),
  };
}

/** @public */
export const layer = (key: string) => {
  const { cwd, variant } = parseWorkspaceSearchIndexKey(key);
  return Layer.effect(WorkspaceSearchIndex, make(cwd, variant));
};

export class WorkspaceSearchIndexMap extends LayerMap.Service<WorkspaceSearchIndexMap>()(
  "t3/workspace/WorkspaceSearchIndexMap",
  {
    lookup: layer,
    idleTimeToLive: WORKSPACE_INDEX_IDLE_TTL,
  },
) {}
