import { MAX_THREAD_TOOL_ID_LENGTH } from "./threadToolIds.ts";
import * as Schema from "effect/Schema";

import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "../baseSchemas.ts";

export const WORKTREE_PUBLISH_VERSION = "jones.worktree-publish/v1" as const;

export const WORKTREE_PUBLISH_PEER_BASE = "/api/peer-link/worktree-publish/v1";
export const WORKTREE_PUBLISH_PEER_REQUESTS_ROUTE = `${WORKTREE_PUBLISH_PEER_BASE}/requests`;
export const WORKTREE_PUBLISH_PEER_REQUEST_ROUTE = `${WORKTREE_PUBLISH_PEER_BASE}/requests/:requestId`;
export const WORKTREE_PUBLISH_PEER_CANCEL_ROUTE = `${WORKTREE_PUBLISH_PEER_BASE}/requests/:requestId/cancel`;
export const WORKTREE_PUBLISH_PEER_RELEASE_ROUTE = `${WORKTREE_PUBLISH_PEER_BASE}/takeovers/:requestId/release`;

export const WORKTREE_PUBLISH_OWNER_BASE = "/api/jones/worktree-publish";
export const WORKTREE_PUBLISH_OWNER_REQUESTS_ROUTE = `${WORKTREE_PUBLISH_OWNER_BASE}/requests`;
export const WORKTREE_PUBLISH_OWNER_REQUEST_ROUTE = `${WORKTREE_PUBLISH_OWNER_BASE}/requests/:requestId`;
export const WORKTREE_PUBLISH_OWNER_DECIDE_ROUTE = `${WORKTREE_PUBLISH_OWNER_BASE}/requests/:requestId/decide`;
export const WORKTREE_PUBLISH_OWNER_POLICY_ROUTE = `${WORKTREE_PUBLISH_OWNER_BASE}/policy`;
export const WORKTREE_PUBLISH_OWNER_RECLAIM_ROUTE = `${WORKTREE_PUBLISH_OWNER_BASE}/takeovers/:fenceId/reclaim`;

const MAX_WORKTREE_PUBLISH_UNTRACKED_PATHS = 100;
const MAX_WORKTREE_PUBLISH_REASON_CHARS = 500;
export const MAX_WORKTREE_PUBLISH_WAIT_MS = 25_000;

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const commitOid = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const safePath = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024));
const safeId = Schema.NonEmptyString.check(Schema.isMaxLength(128));
const shortText = Schema.String.check(Schema.isMaxLength(512));
const reasonText = Schema.String.check(Schema.isMaxLength(MAX_WORKTREE_PUBLISH_REASON_CHARS));
const isoTimestamp = Schema.NonEmptyString.check(Schema.isMaxLength(64));

export const WorktreePublishIntent = Schema.Literals(["snapshot", "takeover"]);
export type WorktreePublishIntent = typeof WorktreePublishIntent.Type;

export const WorktreePublishContent = Schema.Literals(["commits", "commits_and_wip"]);
export type WorktreePublishContent = typeof WorktreePublishContent.Type;

export const WorktreePublishPolicyMode = Schema.Literals([
  "deny",
  "ask_owner",
  "auto_clean",
  "auto_clean_and_wip",
]);
export type WorktreePublishPolicyMode = typeof WorktreePublishPolicyMode.Type;

export const WorktreePublishStatus = Schema.Literals([
  "pending",
  "executing",
  "published",
  "denied",
  "cancelled",
  "expired",
  "failed",
]);
export type WorktreePublishStatus = typeof WorktreePublishStatus.Type;

/**
 * Failure code of a request that ended without anyone knowing whether it was published. A code and
 * not a status, because older clients cannot read a status they do not know.
 */
export const WORKTREE_PUBLISH_OUTCOME_UNKNOWN = "publish_outcome_unknown";

export const WorktreePublishDecision = Schema.Literals([
  "push_branch",
  "push_wip_snapshot",
  "hand_over",
  "deny",
]);
export type WorktreePublishDecision = typeof WorktreePublishDecision.Type;

export const WorktreePublishOmissionReason = Schema.Literals([
  "protected_path",
  "ignored",
  "unsafe_path",
  "unsafe_type",
  "binary",
  "size_limit",
  "entry_limit",
  "changed_during_read",
  "submodule",
  "lfs_pointer",
  "git_filter",
  "secret_suspected",
]);
export type WorktreePublishOmissionReason = typeof WorktreePublishOmissionReason.Type;

export const WorktreePublishVisibility = Schema.Literals(["private", "public", "unknown"]);
export type WorktreePublishVisibility = typeof WorktreePublishVisibility.Type;

export const WorktreePublishOmissionCount = Schema.Struct({
  reason: WorktreePublishOmissionReason,
  count,
});
export type WorktreePublishOmissionCount = typeof WorktreePublishOmissionCount.Type;

export const WorktreePublishOmittedEntry = Schema.Struct({
  path: safePath,
  reason: WorktreePublishOmissionReason,
  detail: Schema.optionalKey(shortText),
});
export type WorktreePublishOmittedEntry = typeof WorktreePublishOmittedEntry.Type;

export const WorktreePublishFileEntry = Schema.Struct({
  path: safePath,
  status: Schema.Literals(["added", "modified", "deleted", "renamed", "untracked"]),
  sizeBytes: Schema.NullOr(count),
  suggested: Schema.optionalKey(Schema.Boolean),
});
export type WorktreePublishFileEntry = typeof WorktreePublishFileEntry.Type;

export const WorktreePublishSecretWarning = Schema.Struct({
  source: Schema.Literals(["commit", "staged", "working", "untracked"]),
  path: safePath,
  commitSha: Schema.NullOr(commitOid),
  rule: Schema.NonEmptyString.check(Schema.isMaxLength(64)),
});
export type WorktreePublishSecretWarning = typeof WorktreePublishSecretWarning.Type;

export const WorktreePublishActiveConsumer = Schema.Struct({
  kind: Schema.Literals(["active_run", "queued_run", "schedule", "pending_webhook"]),
  threadId: Schema.NullOr(ThreadId),
  label: shortText,
});
export type WorktreePublishActiveConsumer = typeof WorktreePublishActiveConsumer.Type;

export const WorktreeTakeoverFenceState = Schema.Literals([
  "preparing",
  "held",
  "release_requested",
  "reclaimed",
  "aborted",
]);
export type WorktreeTakeoverFenceState = typeof WorktreeTakeoverFenceState.Type;

export const WorktreeTakeoverFence = Schema.Struct({
  fenceId: safeId,
  requestId: safeId,
  projectId: ProjectId,
  projectTitle: shortText,
  branchRef: shortText,
  branch: shortText,
  checkoutId: sha256Hex,
  holderSessionId: AuthSessionId,
  holderLabel: shortText,
  state: WorktreeTakeoverFenceState,
  generation: count,
  handoffSha: Schema.NullOr(commitOid),
  releaseSha: Schema.NullOr(commitOid),
  residualLocalChanges: Schema.Boolean,
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
});
export type WorktreeTakeoverFence = typeof WorktreeTakeoverFence.Type;

export const WorktreePublishResult = Schema.Struct({
  repository: sha256Hex,
  remoteName: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  remoteDisplay: shortText,
  ref: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  branch: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  sha: commitOid,
  baseCommit: commitOid,
  stagedCommit: Schema.NullOr(commitOid),
  workingCommit: Schema.NullOr(commitOid),
  mode: Schema.Literals(["branch", "wip_snapshot"]),
  ownership: Schema.Literals(["origin", "transferred"]),
  omissionCounts: Schema.Array(WorktreePublishOmissionCount),
  includedUntrackedCount: count,
  publishedAt: isoTimestamp,
  fenceId: Schema.NullOr(safeId),
  fenceGeneration: Schema.NullOr(count),
  /**
   * Set when the remote may have received commits the review did not show: a branch that held them
   * was gone after the push, or that could not be compared.
   */
  mayHoldUnreviewedCommits: Schema.optionalKey(Schema.Boolean),
});
export type WorktreePublishResult = typeof WorktreePublishResult.Type;

/** Peer-safe view: discloses zero host paths, filenames, commit subjects, or counts before approval. */
export const WorktreePublishPeerStatus = Schema.Struct({
  requestId: safeId,
  status: WorktreePublishStatus,
  revision: count,
  expiresAt: isoTimestamp,
  result: Schema.NullOr(WorktreePublishResult),
  failureCode: Schema.NullOr(Schema.NonEmptyString.check(Schema.isMaxLength(128))),
});
export type WorktreePublishPeerStatus = typeof WorktreePublishPeerStatus.Type;

/** Owner-only preflight manifest; never returned on peer routes. */
export const WorktreePublishPreflight = Schema.Struct({
  inspectedAt: isoTimestamp,
  checkoutId: sha256Hex,
  projectId: ProjectId,
  projectTitle: shortText,
  branch: Schema.NullOr(shortText),
  headSha: Schema.NullOr(commitOid),
  remoteName: Schema.NullOr(Schema.NonEmptyString.check(Schema.isMaxLength(128))),
  remoteDisplay: Schema.NullOr(shortText),
  remoteVisibility: WorktreePublishVisibility,
  remoteTipSha: Schema.NullOr(commitOid),
  unpushedCount: count,
  unpushedSubjects: Schema.Array(shortText),
  isFastForward: Schema.Boolean,
  isDefaultBranch: Schema.Boolean,
  hasDirtyTracked: Schema.Boolean,
  stagedFiles: Schema.Array(WorktreePublishFileEntry),
  /** Every staged change a snapshot holds. A shorter list was cut. Older servers do not say. */
  stagedCount: Schema.optionalKey(count),
  unstagedFiles: Schema.Array(WorktreePublishFileEntry),
  unstagedCount: Schema.optionalKey(count),
  untrackedCandidates: Schema.Array(WorktreePublishFileEntry),
  omittedFiles: Schema.Array(WorktreePublishOmittedEntry),
  ignoredCount: count,
  secretWarnings: Schema.Array(WorktreePublishSecretWarning),
  blockers: Schema.Array(shortText),
  activeConsumers: Schema.Array(WorktreePublishActiveConsumer),
  existingFence: Schema.NullOr(WorktreeTakeoverFence),
  bindingDigest: sha256Hex,
});
export type WorktreePublishPreflight = typeof WorktreePublishPreflight.Type;

export const WorktreePublishOwnerItem = Schema.Struct({
  requestId: safeId,
  sessionId: AuthSessionId,
  requesterLabel: shortText,
  requesterEnvironmentId: Schema.NullOr(EnvironmentId),
  requesterThreadId: Schema.NullOr(ThreadId),
  threadId: ThreadId,
  projectId: ProjectId,
  checkoutId: sha256Hex,
  intent: WorktreePublishIntent,
  content: WorktreePublishContent,
  suggestedUntrackedPaths: Schema.Array(safePath),
  reason: reasonText,
  status: WorktreePublishStatus,
  revision: count,
  decision: Schema.NullOr(WorktreePublishDecision),
  decidedBy: Schema.NullOr(Schema.Literals(["owner", "policy"])),
  preflight: Schema.NullOr(WorktreePublishPreflight),
  bindingDigest: Schema.NullOr(sha256Hex),
  approvedUntrackedPaths: Schema.Array(safePath),
  result: Schema.NullOr(WorktreePublishResult),
  failureCode: Schema.NullOr(shortText),
  denyReason: Schema.NullOr(reasonText),
  staleCount: count,
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
  expiresAt: isoTimestamp,
  terminalAt: Schema.NullOr(isoTimestamp),
});
export type WorktreePublishOwnerItem = typeof WorktreePublishOwnerItem.Type;

export const WorktreePublishPeerSubmitInput = Schema.Struct({
  threadId: ThreadId.check(Schema.isMaxLength(MAX_THREAD_TOOL_ID_LENGTH)),
  checkoutId: Schema.optionalKey(sha256Hex),
  intent: WorktreePublishIntent,
  content: WorktreePublishContent,
  suggestedUntrackedPaths: Schema.optionalKey(
    Schema.Array(safePath).check(Schema.isMaxLength(MAX_WORKTREE_PUBLISH_UNTRACKED_PATHS)),
  ),
  reason: reasonText,
  requesterEnvironmentId: Schema.optionalKey(EnvironmentId),
  requesterThreadId: Schema.optionalKey(
    ThreadId.check(Schema.isMaxLength(MAX_THREAD_TOOL_ID_LENGTH)),
  ),
  clientRequestId: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
});
export type WorktreePublishPeerSubmitInput = typeof WorktreePublishPeerSubmitInput.Type;

export const WorktreePublishPeerReleaseInput = Schema.Struct({
  releaseSha: commitOid,
  expectedGeneration: Schema.optionalKey(count),
});
export type WorktreePublishPeerReleaseInput = typeof WorktreePublishPeerReleaseInput.Type;

export const WorktreePublishPeerReleaseResult = Schema.Struct({
  fenceId: safeId,
  state: WorktreeTakeoverFenceState,
  generation: count,
  releaseSha: Schema.NullOr(commitOid),
});
export type WorktreePublishPeerReleaseResult = typeof WorktreePublishPeerReleaseResult.Type;

export const WorktreePublishOwnerListResult = Schema.Struct({
  revision: count,
  pendingCount: count,
  items: Schema.Array(WorktreePublishOwnerItem),
  activeFences: Schema.Array(WorktreeTakeoverFence),
});
export type WorktreePublishOwnerListResult = typeof WorktreePublishOwnerListResult.Type;

export const WorktreePublishOwnerDecideInput = Schema.Struct({
  decision: WorktreePublishDecision,
  /** Names the review being approved. Without it an approval is answered as stale. */
  expectedBindingDigest: Schema.optionalKey(sha256Hex),
  /** Said by a card that can open every file and commit. Older cards cut long lists silently. */
  fullListAvailable: Schema.optionalKey(Schema.Boolean),
  approvedUntrackedPaths: Schema.optionalKey(
    Schema.Array(safePath).check(Schema.isMaxLength(MAX_WORKTREE_PUBLISH_UNTRACKED_PATHS)),
  ),
  denyReason: Schema.optionalKey(reasonText),
});
export type WorktreePublishOwnerDecideInput = typeof WorktreePublishOwnerDecideInput.Type;

export const WorktreePublishOwnerDecideResult = Schema.Struct({
  item: WorktreePublishOwnerItem,
  stale: Schema.Boolean,
});
export type WorktreePublishOwnerDecideResult = typeof WorktreePublishOwnerDecideResult.Type;

export const WorktreePublishLinkPolicy = Schema.Struct({
  sessionId: AuthSessionId,
  label: shortText,
  mode: WorktreePublishPolicyMode,
  excludedProjectIds: Schema.Array(ProjectId).check(Schema.isMaxLength(100)),
  revision: count,
  updatedAt: Schema.NullOr(isoTimestamp),
});
export type WorktreePublishLinkPolicy = typeof WorktreePublishLinkPolicy.Type;

export const WorktreePublishPolicySnapshot = Schema.Struct({
  autoPublishEnabled: Schema.Boolean,
  settingsRevision: count,
  policies: Schema.Array(WorktreePublishLinkPolicy),
  activeFences: Schema.Array(WorktreeTakeoverFence),
});
export type WorktreePublishPolicySnapshot = typeof WorktreePublishPolicySnapshot.Type;

export const WorktreePublishPolicyUpdateInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("environment"),
    autoPublishEnabled: Schema.Boolean,
    expectedRevision: count,
  }),
  Schema.Struct({
    kind: Schema.Literal("link"),
    sessionId: AuthSessionId,
    mode: WorktreePublishPolicyMode,
    excludedProjectIds: Schema.Array(ProjectId).check(Schema.isMaxLength(100)),
    expectedRevision: count,
  }),
]);
export type WorktreePublishPolicyUpdateInput = typeof WorktreePublishPolicyUpdateInput.Type;

export const WorktreePublishReclaimInput = Schema.Struct({
  expectedGeneration: Schema.optionalKey(count),
  fastForward: Schema.optionalKey(Schema.Boolean),
});
export type WorktreePublishReclaimInput = typeof WorktreePublishReclaimInput.Type;

export const WorktreePublishReclaimResult = Schema.Struct({
  fence: WorktreeTakeoverFence,
  fastForwarded: Schema.Boolean,
  localDiverged: Schema.Boolean,
  warning: Schema.NullOr(shortText),
});
export type WorktreePublishReclaimResult = typeof WorktreePublishReclaimResult.Type;

// MCP tool input/output schemas (requester side)
export const WorktreePublishRequestMcpInput = Schema.Struct({
  sourceEnvironmentId: EnvironmentId,
  threadId: ThreadId.check(Schema.isMaxLength(MAX_THREAD_TOOL_ID_LENGTH)),
  checkoutId: Schema.optionalKey(sha256Hex),
  intent: Schema.optionalKey(WorktreePublishIntent),
  content: Schema.optionalKey(WorktreePublishContent),
  suggestedUntrackedPaths: Schema.optionalKey(
    Schema.Array(safePath).check(Schema.isMaxLength(MAX_WORKTREE_PUBLISH_UNTRACKED_PATHS)),
  ),
  reason: reasonText,
  clientRequestId: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  waitMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_WORKTREE_PUBLISH_WAIT_MS })),
  ),
});
export type WorktreePublishRequestMcpInput = typeof WorktreePublishRequestMcpInput.Type;

export const WorktreePublishStatusMcpInput = Schema.Struct({
  sourceEnvironmentId: EnvironmentId,
  requestId: safeId,
  waitMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_WORKTREE_PUBLISH_WAIT_MS })),
  ),
});
export type WorktreePublishStatusMcpInput = typeof WorktreePublishStatusMcpInput.Type;

export const WorktreePublishCancelMcpInput = Schema.Struct({
  sourceEnvironmentId: EnvironmentId,
  requestId: safeId,
});
export type WorktreePublishCancelMcpInput = typeof WorktreePublishCancelMcpInput.Type;

export const WorktreeTakeoverReleaseMcpInput = Schema.Struct({
  sourceEnvironmentId: EnvironmentId,
  requestId: safeId,
  releaseSha: commitOid,
  expectedGeneration: Schema.optionalKey(count),
});
export type WorktreeTakeoverReleaseMcpInput = typeof WorktreeTakeoverReleaseMcpInput.Type;
