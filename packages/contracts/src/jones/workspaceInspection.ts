import { MAX_THREAD_TOOL_ID_LENGTH } from "./threadToolIds.ts";
import * as Schema from "effect/Schema";

import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "../baseSchemas.ts";
import { OrchestratorMcpEnvironmentTarget } from "../orchestratorMcp.ts";

export const WORKSPACE_INSPECTION_VERSION = "jones.workspace-inspection/v1" as const;
export const WORKSPACE_FETCH_VERSION = "jones.workspace-fetch/v1" as const;
export const WORKSPACE_SNAPSHOT_ROUTE = "/api/peer-link/workspace-snapshot";
export const WORKSPACE_SNAPSHOT_MEDIA_TYPE = "application/vnd.jones.workspace-snapshot";
export const MAX_WORKSPACE_BUNDLE_BYTES = 50 * 1024 * 1024;
export const MAX_WORKSPACE_MANIFEST_BYTES = 1024 * 1024;

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const pageOffset = count.check(Schema.isLessThanOrEqualTo(100_000));
const path = Schema.String.check(Schema.isMaxLength(1024));
const checkoutId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const pageInput = {
  offset: Schema.optionalKey(pageOffset),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
};

const grantOptions = {
  enabled: Schema.Boolean,
  excludedProjectIds: Schema.Array(ProjectId).check(Schema.isMaxLength(100)),
};

export const SourceReadGrant = Schema.Struct({
  // Inbound MCP session IDs are unique to a pairing generation.
  sessionId: AuthSessionId,
  label: Schema.String,
  revision: count,
  ...grantOptions,
  updatedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});
export type SourceReadGrant = typeof SourceReadGrant.Type;

export const SourceReadGrantsResult = Schema.Struct({ grants: Schema.Array(SourceReadGrant) });

export const SetSourceReadGrantInput = Schema.Struct({
  sessionId: AuthSessionId,
  expectedRevision: count,
  ...grantOptions,
});
export type SetSourceReadGrantInput = typeof SetSourceReadGrantInput.Type;

export class SourceReadGrantError extends Schema.TaggedError<SourceReadGrantError>()(
  "SourceReadGrantError",
  { reason: Schema.Literals(["inactive_link", "conflict", "unavailable"]) },
) {
  override get message() {
    switch (this.reason) {
      case "inactive_link":
        return "This inbound link is no longer active.";
      case "conflict":
        return "Worktree access changed. Review the updated settings and try again.";
      case "unavailable":
        return "Worktree reading settings are unavailable.";
    }
  }
}

// Forwarding matches this exact schema, so a lookalike would run on this environment instead.
const threadInput = { threadId: ThreadId, environmentId: OrchestratorMcpEnvironmentTarget };
const checkoutInput = { ...threadInput, checkoutId };

const OmissionReason = Schema.Literals([
  "protected_path",
  "ignored",
  "unsafe_path",
  "unsafe_type",
  "binary",
  "size_limit",
  "entry_limit",
  "changed_during_read",
]);
export type WorkspaceInspectionOmission = typeof OmissionReason.Type;
const omissions = {
  redactedCount: count,
  omissions: Schema.Array(Schema.Struct({ reason: OmissionReason, count })),
};
const statusCounts = { staged: count, unstaged: count, untracked: count };
const checkoutFields = {
  checkoutId,
  threadIds: Schema.Array(ThreadId),
  branch: Schema.NullOr(Schema.String),
  head: Schema.NullOr(Schema.String),
};

export const WorkStatusInput = Schema.Struct({ ...threadInput, ...pageInput });
export type WorkStatusInput = typeof WorkStatusInput.Type;
export const WorkStatusResult = Schema.Struct({
  threadId: ThreadId,
  state: Schema.Literals(["available", "unavailable"]),
  checkouts: Schema.Array(
    Schema.Union([
      Schema.Struct({
        ...checkoutFields,
        status: Schema.Literal("available"),
        ahead: Schema.NullOr(count),
        behind: Schema.NullOr(count),
        ...statusCounts,
        ...omissions,
      }),
      Schema.Struct({ ...checkoutFields, status: Schema.Literals(["detached", "unavailable"]) }),
    ]),
  ),
  excluded: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      reason: Schema.Literals([
        "missing_thread",
        "missing_worktree",
        "cross_project",
        "unattributed",
        "protected_checkout",
      ]),
    }),
  ),
  unattributedWorktreeCount: count,
  nextOffset: Schema.NullOr(pageOffset),
  truncated: Schema.Boolean,
});
export type WorkStatusResult = typeof WorkStatusResult.Type;

export const WorkDiffInput = Schema.Struct({
  ...checkoutInput,
  ...pageInput,
  mode: Schema.Literals(["committed", "staged", "unstaged", "all"]),
  base: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  log: Schema.optionalKey(Schema.Boolean),
  logOffset: Schema.optionalKey(pageOffset),
});
export type WorkDiffInput = typeof WorkDiffInput.Type;

export const WorkDiffResult = Schema.Struct({
  head: Schema.String,
  base: Schema.NullOr(Schema.String),
  patches: Schema.Array(
    Schema.Struct({
      path,
      mode: Schema.Literals(["committed", "staged", "unstaged", "untracked"]),
      patch: Schema.String,
      truncated: Schema.Boolean,
    }),
  ),
  commits: Schema.Array(Schema.Struct({ id: Schema.String, paths: Schema.Array(path) })),
  nextOffset: Schema.NullOr(pageOffset),
  nextLogOffset: Schema.NullOr(pageOffset),
  ...omissions,
});
export type WorkDiffResult = typeof WorkDiffResult.Type;

export const WorkReadInput = Schema.Struct({ ...checkoutInput, ...pageInput, path });
export type WorkReadInput = typeof WorkReadInput.Type;

const readFields = { path, nextOffset: Schema.NullOr(pageOffset), ...omissions };
export const WorkReadResult = Schema.Union([
  Schema.Struct({
    ...readFields,
    kind: Schema.Literal("directory"),
    entries: Schema.Array(
      Schema.Struct({ name: path, kind: Schema.Literals(["directory", "file", "symlink"]) }),
    ),
  }),
  Schema.Struct({
    ...readFields,
    kind: Schema.Literal("file"),
    lines: Schema.Array(Schema.String),
  }),
  Schema.Struct({ ...readFields, kind: Schema.Literals(["symlink", "omitted"]) }),
]);
export type WorkReadResult = typeof WorkReadResult.Type;

const snapshotInput = {
  threadId: ThreadId.check(Schema.isMaxLength(MAX_THREAD_TOOL_ID_LENGTH)),
  checkoutId: Schema.optionalKey(checkoutId),
  worktreePath: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
  includeWorkingTree: Schema.optionalKey(Schema.Boolean),
};
export const WorkspaceSnapshotInput = Schema.Struct(snapshotInput);
export type WorkspaceSnapshotInput = typeof WorkspaceSnapshotInput.Type;

export const WorkFetchInput = Schema.Struct({
  ...snapshotInput,
  // environmentId is reserved for tools that execute on the peer.
  sourceEnvironmentId: EnvironmentId,
  projectId: Schema.optionalKey(ProjectId),
  branch: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
});
export type WorkFetchInput = typeof WorkFetchInput.Type;

const commit = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const summary = {
  baseCommit: commit,
  snapshotHead: commit,
  stagedRestored: count,
  workingTreeRestored: count,
  redactedCount: count,
  omissions: Schema.Array(
    Schema.Struct({
      // Protected or unsafe names have the same disclosure limits as Phase 1.
      path: Schema.NullOr(path),
      reason: Schema.Union([OmissionReason, Schema.Literals(["submodule", "lfs_pointer"])]),
    }),
  ).check(Schema.isMaxLength(20_000)),
};

export const WorkspaceSnapshotManifest = Schema.Struct({
  ...summary,
  version: Schema.Literal(WORKSPACE_FETCH_VERSION),
  repository: checkoutId,
  stagedCommit: commit,
  workingCommit: commit,
  bundleBytes: count.check(Schema.isBetween({ minimum: 1, maximum: MAX_WORKSPACE_BUNDLE_BYTES })),
  bundleSha256: checkoutId,
});
export type WorkspaceSnapshotManifest = typeof WorkspaceSnapshotManifest.Type;

export const WorkFetchResult = Schema.Struct({
  ...summary,
  worktreePath: Schema.String,
  branch: Schema.String,
  localCopy: Schema.Literal(true),
});
export type WorkFetchResult = typeof WorkFetchResult.Type;
