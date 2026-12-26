import * as Schema from "effect/Schema";

import {
  AuthSessionId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "../baseSchemas.ts";
import { ThreadTimelineAttachment } from "./threadTimelineMetadata.ts";

/**
 * A read-only replica of another environment's thread history, kept on a linked mirror host.
 * The source stays authoritative: a mirror answers reads only, and only while the source's
 * grant and lease hold.
 */
export const THREAD_HISTORY_MIRROR_VERSION = "jones.thread-history-mirror/v1";

export const HISTORY_MIRROR_SYNC_ROUTE = "/api/peer-link/thread-history-mirror/sync";
export const HISTORY_MIRROR_INVENTORY_ROUTE = "/api/peer-link/thread-history-mirror/inventory";
export const HISTORY_MIRROR_READER_TICKET_ROUTE =
  "/api/peer-link/thread-history-mirror/reader-ticket";
export const HISTORY_MIRROR_QUERY_ROUTE = "/api/peer-link/thread-history-mirror/query";

export const HISTORY_MIRROR_LIMITS = {
  /** Per-item text cap; longer text is stored truncated and flagged. */
  itemTextBytes: 64 * 1024,
  /** Per-thread text budget; the newest items and the first user prompt are kept. */
  threadTextBytes: 256 * 1024,
  /** Newest runs kept per thread. */
  runsPerThread: 50,
  /** Attachment metadata stubs kept per item. */
  attachmentsPerItem: 32,
  /** Threads per sync page. */
  threadsPerPage: 50,
  /** Entries per inventory page. */
  inventoryPerPage: 2000,
  /** Tombstones per delta page. */
  tombstonesPerPage: 500,
  /** Largest sync response body a mirror accepts. */
  syncResponseBytes: 32 * 1024 * 1024,
  /** Longest reader ticket lifetime. */
  ticketMaxSeconds: 7 * 24 * 60 * 60,
  defaultMaxBytes: 2 * 1024 * 1024 * 1024,
  defaultPollSeconds: 420,
  defaultRetentionDays: 7,
  /** Longest offline retention a grant may set. */
  maxRetentionDays: 90,
} as const;

export const HistorySource = Schema.Literals(["auto", "live", "mirror"]);
export type HistorySource = typeof HistorySource.Type;

export const HistorySyncState = Schema.Literals(["fresh", "stale", "offline_source", "partial"]);
export type HistorySyncState = typeof HistorySyncState.Type;

/** Where a thread read came from. Absent on live reads from servers that predate mirrors. */
export const HistoryProvenance = Schema.Struct({
  source: Schema.Literals(["live", "mirror"]),
  readOnly: Schema.Boolean,
  authoritativeEnvironmentId: EnvironmentId,
  mirrorEnvironmentId: Schema.optional(EnvironmentId),
  syncedAt: Schema.optional(IsoDateTime),
  threadSyncedAt: Schema.optional(IsoDateTime),
  stalenessSeconds: Schema.optional(NonNegativeInt),
  leaseExpiresAt: Schema.optional(IsoDateTime),
  syncState: Schema.optional(HistorySyncState),
  historyTrimmed: Schema.optional(Schema.Boolean),
  bodyEvicted: Schema.optional(Schema.Boolean),
  excludedProjectsApplied: Schema.optional(Schema.Boolean),
  warning: Schema.optional(Schema.String),
});
export type HistoryProvenance = typeof HistoryProvenance.Type;

// Peer-link wire protocol (source -> mirror, mirror -> third peer)

export const HistoryMirrorCursor = Schema.Struct({
  updatedAt: IsoDateTime,
  threadId: Schema.String,
});
export type HistoryMirrorCursor = typeof HistoryMirrorCursor.Type;

export const HistoryMirrorSyncRequest = Schema.Struct({
  mirrorEnvironmentId: EnvironmentId,
  mode: Schema.Literals(["snapshot", "delta"]),
  cursor: Schema.NullOr(HistoryMirrorCursor),
  /** Delta start; the source reads two seconds earlier to cover clock and commit skew. */
  since: Schema.NullOr(IsoDateTime),
  /** Targeted refetch after an inventory mismatch. */
  threadIds: Schema.optional(Schema.Array(ThreadId).check(Schema.isMaxLength(50))),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(50))),
  /**
   * The mirror can apply `threadDeltas`. A source that predates them ignores this and answers with
   * whole threads; one that knows them sends deltas in a delta round only.
   */
  acceptsThreadDeltas: Schema.optional(Schema.Boolean),
  /** End a page near this many bytes, so reading one answer never takes long. */
  pageBytes: Schema.optional(PositiveInt),
});
export type HistoryMirrorSyncRequest = typeof HistoryMirrorSyncRequest.Type;

export const HistoryMirrorRun = Schema.Struct({
  runId: RunId,
  ordinal: PositiveInt,
  status: Schema.String,
  providerInstanceId: Schema.String,
  model: Schema.String,
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
});
export type HistoryMirrorRun = typeof HistoryMirrorRun.Type;

export const HistoryMirrorItem = Schema.Struct({
  /** Index in the source thread's message list; trimmed threads keep their gaps. */
  position: NonNegativeInt,
  itemId: TurnItemId,
  messageId: MessageId,
  runId: Schema.NullOr(RunId),
  role: Schema.Literals(["user", "assistant"]),
  // Strings on the wire so newer actor kinds stay decodable; readers validate them.
  createdBy: Schema.NullOr(Schema.String),
  creationSource: Schema.NullOr(Schema.String),
  text: Schema.String,
  textTruncated: Schema.Boolean,
  attachments: Schema.Array(ThreadTimelineAttachment).check(Schema.isMaxLength(32)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type HistoryMirrorItem = typeof HistoryMirrorItem.Type;

export const HistoryMirrorThread = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  createdBy: Schema.String,
  creationSource: Schema.String,
  providerInstanceId: Schema.String,
  model: Schema.String,
  runtimeMode: Schema.String,
  interactionMode: Schema.String,
  parentThreadId: Schema.NullOr(ThreadId),
  relationshipToParent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
  archivedAt: Schema.NullOr(IsoDateTime),
  settledAt: Schema.NullOr(IsoDateTime),
  snoozedUntil: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  runCount: NonNegativeInt,
  itemCount: NonNegativeInt,
  runs: Schema.Array(HistoryMirrorRun),
  items: Schema.Array(HistoryMirrorItem),
  /** Older items were left out to fit the per-thread budget. */
  truncatedOlder: Schema.Boolean,
});
export type HistoryMirrorThread = typeof HistoryMirrorThread.Type;

/**
 * A changed thread without the messages the mirror should already hold: `items` has only those new
 * or changed since the round's `since`. `window` describes every item the source would have
 * exported, so a mirror that cannot reproduce it asks for the whole thread instead.
 */
export const HistoryMirrorThreadDelta = Schema.Struct({
  ...HistoryMirrorThread.fields,
  window: Schema.Struct({
    /** Inclusive `[first, last]` ranges of the exported positions; the mirror drops all others. */
    positions: Schema.Array(Schema.Tuple([NonNegativeInt, NonNegativeInt])),
    /** SHA-256 over every exported item, hex; see the server's `windowDigest.ts`. */
    digest: TrimmedNonEmptyString,
  }),
});
export type HistoryMirrorThreadDelta = typeof HistoryMirrorThreadDelta.Type;

export const HistoryMirrorProject = Schema.Struct({ projectId: ProjectId, title: Schema.String });
export type HistoryMirrorProject = typeof HistoryMirrorProject.Type;

/** Who may read this source's mirror offline, as the source last said. */
export const HistoryMirrorReaderPolicy = Schema.Struct({
  readerSessionId: AuthSessionId,
  grantRevision: NonNegativeInt,
  excludedProjectIds: Schema.Array(ProjectId),
  expiresAt: IsoDateTime,
});
export type HistoryMirrorReaderPolicy = typeof HistoryMirrorReaderPolicy.Type;

export const HistoryMirrorSyncResponse = Schema.Struct({
  version: Schema.Literal(THREAD_HISTORY_MIRROR_VERSION),
  sourceEnvironmentId: EnvironmentId,
  sourceEpoch: TrimmedNonEmptyString,
  grantRevision: NonNegativeInt,
  excludedProjectIds: Schema.Array(ProjectId),
  offlineRetentionDays: PositiveInt,
  generatedAt: IsoDateTime,
  projects: Schema.Array(HistoryMirrorProject),
  threads: Schema.Array(HistoryMirrorThread),
  deletedThreadIds: Schema.Array(ThreadId),
  nextCursor: Schema.NullOr(HistoryMirrorCursor),
  hasMore: Schema.Boolean,
  readerPolicies: Schema.Array(HistoryMirrorReaderPolicy),
  /** The HMAC key the source signs this mirror's reader tickets with (base64url). */
  mirrorKey: TrimmedNonEmptyString,
  /** Only when the request accepts them; a thread is in `threads` or here, never both. */
  threadDeltas: Schema.optional(Schema.Array(HistoryMirrorThreadDelta)),
  /** What the source spent on this page, in ms. */
  sourceTimings: Schema.optional(
    Schema.Struct({ selectMs: Schema.Finite, exportMs: Schema.Finite }),
  ),
});
export type HistoryMirrorSyncResponse = typeof HistoryMirrorSyncResponse.Type;

export const HistoryMirrorInventoryRequest = Schema.Struct({
  mirrorEnvironmentId: EnvironmentId,
  after: Schema.NullOr(Schema.String),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(2000))),
});
export type HistoryMirrorInventoryRequest = typeof HistoryMirrorInventoryRequest.Type;

export const HistoryMirrorInventoryEntry = Schema.Struct({
  threadId: ThreadId,
  updatedAt: IsoDateTime,
});
export type HistoryMirrorInventoryEntry = typeof HistoryMirrorInventoryEntry.Type;

export const HistoryMirrorInventoryResponse = Schema.Struct({
  sourceEpoch: TrimmedNonEmptyString,
  grantRevision: NonNegativeInt,
  entries: Schema.Array(HistoryMirrorInventoryEntry),
  /** SHA-256 over this page's `threadId\tupdatedAt\n` lines, hex. */
  digest: TrimmedNonEmptyString,
  nextAfter: Schema.NullOr(Schema.String),
  hasMore: Schema.Boolean,
});
export type HistoryMirrorInventoryResponse = typeof HistoryMirrorInventoryResponse.Type;

export const HistoryMirrorReaderTicketRequest = Schema.Struct({
  mirrorEnvironmentId: EnvironmentId,
});
export type HistoryMirrorReaderTicketRequest = typeof HistoryMirrorReaderTicketRequest.Type;

export const HistoryMirrorTicketClaims = Schema.Struct({
  v: Schema.Literal(1),
  sourceEnvironmentId: EnvironmentId,
  mirrorEnvironmentId: EnvironmentId,
  readerSessionId: AuthSessionId,
  grantRevision: NonNegativeInt,
  excludedProjectIds: Schema.Array(ProjectId),
  issuedAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type HistoryMirrorTicketClaims = typeof HistoryMirrorTicketClaims.Type;

export const HistoryMirrorReaderTicketResponse = Schema.Struct({
  ticket: TrimmedNonEmptyString,
  sourceEnvironmentId: EnvironmentId,
  mirrorEnvironmentId: EnvironmentId,
  expiresAt: IsoDateTime,
});
export type HistoryMirrorReaderTicketResponse = typeof HistoryMirrorReaderTicketResponse.Type;

export const HistoryMirrorListQuery = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  titleContains: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
  settled: Schema.optional(Schema.Boolean),
  snoozed: Schema.optional(Schema.Boolean),
  includeSubagents: Schema.optional(Schema.Boolean),
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
});
export type HistoryMirrorListQuery = typeof HistoryMirrorListQuery.Type;

export const HistoryMirrorSearchQuery = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(256)),
  projectId: Schema.optional(ProjectId),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(50))),
});
export type HistoryMirrorSearchQuery = typeof HistoryMirrorSearchQuery.Type;

export const HistoryMirrorReadQuery = Schema.Struct({
  threadId: ThreadId,
  view: Schema.optional(Schema.Literals(["messages", "activity"])),
  itemId: Schema.optional(TurnItemId),
  textOffset: Schema.optional(NonNegativeInt),
  afterPosition: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1))),
  beforePosition: Schema.optional(NonNegativeInt),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
  runLimit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(50))),
  maxCharsPerItem: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(20_000))),
});
export type HistoryMirrorReadQuery = typeof HistoryMirrorReadQuery.Type;

export const HistoryMirrorQueryRequest = Schema.Struct({
  sourceEnvironmentId: EnvironmentId,
  ticket: TrimmedNonEmptyString,
  operation: Schema.Union([
    Schema.Struct({ type: Schema.Literal("list"), input: HistoryMirrorListQuery }),
    Schema.Struct({ type: Schema.Literal("search"), input: HistoryMirrorSearchQuery }),
    Schema.Struct({ type: Schema.Literal("read"), input: HistoryMirrorReadQuery }),
  ]),
});
export type HistoryMirrorQueryRequest = typeof HistoryMirrorQueryRequest.Type;

/** Refusal body on every mirror route; `code` is stable for clients. */
export const HistoryMirrorRefusal = Schema.Struct({
  code: Schema.Literals([
    "unauthenticated",
    "not_peer_link",
    "links_disabled",
    "grant_disabled",
    "session_revoked",
    "invalid_request",
    "mirror_unavailable",
    "ticket_invalid",
    "lease_expired",
    "thread_not_found",
    "activity_unavailable",
    "conflict",
  ]),
  message: Schema.String,
});
export type HistoryMirrorRefusal = typeof HistoryMirrorRefusal.Type;

// Client RPC payloads

export const HistoryMirrorGrant = Schema.Struct({
  sessionId: AuthSessionId,
  label: Schema.String,
  allowMirrorSync: Schema.Boolean,
  allowOfflineMirrorRead: Schema.Boolean,
  excludedProjectIds: Schema.Array(ProjectId),
  offlineRetentionDays: PositiveInt,
  mirrorEnvironmentId: Schema.NullOr(EnvironmentId),
  revision: NonNegativeInt,
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type HistoryMirrorGrant = typeof HistoryMirrorGrant.Type;

export const SetHistoryMirrorGrantInput = Schema.Struct({
  sessionId: AuthSessionId,
  expectedRevision: NonNegativeInt,
  allowMirrorSync: Schema.Boolean,
  allowOfflineMirrorRead: Schema.Boolean,
  excludedProjectIds: Schema.Array(ProjectId).check(Schema.isMaxLength(500)),
  offlineRetentionDays: PositiveInt.check(
    Schema.isLessThanOrEqualTo(HISTORY_MIRROR_LIMITS.maxRetentionDays),
  ),
});
export type SetHistoryMirrorGrantInput = typeof SetHistoryMirrorGrantInput.Type;

export const HistoryMirrorSubscriptionState = Schema.Literals([
  "idle",
  "syncing",
  "fresh",
  "offline_source",
  "revoked",
  "unsupported",
  "error",
]);
export type HistoryMirrorSubscriptionState = typeof HistoryMirrorSubscriptionState.Type;

/** What one sync did and where its time went. Never holds titles, text or tokens. */
export const HistoryMirrorSyncReport = Schema.Struct({
  startedAt: IsoDateTime,
  /** Strings, so a newer server's outcomes, modes and steps stay readable. */
  outcome: Schema.String,
  mode: Schema.String,
  durationMs: Schema.Finite,
  /** Waiting for the source and the network; the server stays responsive meanwhile. */
  waitMs: Schema.Finite,
  /** Main-thread time by step, in ms. */
  steps: Schema.Record(Schema.String, Schema.Finite),
  /** The longest stretch in which the server could do nothing else, and what filled most of it. */
  longestBlockMs: Schema.Finite,
  longestBlockStep: Schema.NullOr(Schema.String),
  responses: NonNegativeInt,
  responseBytes: NonNegativeInt,
  threads: Schema.Struct({
    seen: NonNegativeInt,
    delta: NonNegativeInt,
    full: NonNegativeInt,
    /** No message, run or title differed from the copy. */
    unchanged: NonNegativeInt,
    refetched: NonNegativeInt,
  }),
  /** Why threads were asked for again in full, by reason. */
  refetchReasons: Schema.Record(Schema.String, NonNegativeInt),
  messagesReceived: NonNegativeInt,
  messagesWritten: NonNegativeInt,
  messagesDeleted: NonNegativeInt,
  /** The source's own share of the wait, when it reports one. */
  sourceSelectMs: Schema.optional(Schema.Finite),
  sourceExportMs: Schema.optional(Schema.Finite),
});
export type HistoryMirrorSyncReport = typeof HistoryMirrorSyncReport.Type;

export const HistoryMirrorSubscription = Schema.Struct({
  sourceEnvironmentId: EnvironmentId,
  enabled: Schema.Boolean,
  maxBytes: PositiveInt,
  pollIntervalSeconds: PositiveInt,
  lastSyncedAt: Schema.NullOr(IsoDateTime),
  lastAttemptAt: Schema.NullOr(IsoDateTime),
  lastError: Schema.NullOr(Schema.String),
  syncState: HistoryMirrorSubscriptionState,
  grantRevision: NonNegativeInt,
  leaseExpiresAt: Schema.NullOr(IsoDateTime),
  evictedThreadCount: NonNegativeInt,
  storedBytes: NonNegativeInt,
  threadCount: NonNegativeInt,
  /** Since the server started; absent before its first sync and from older servers. */
  lastSync: Schema.optional(HistoryMirrorSyncReport),
  slowestRecentSync: Schema.optional(HistoryMirrorSyncReport),
});
export type HistoryMirrorSubscription = typeof HistoryMirrorSubscription.Type;

export const SetHistoryMirrorSubscriptionInput = Schema.Struct({
  sourceEnvironmentId: EnvironmentId,
  enabled: Schema.Boolean,
  maxBytes: Schema.optional(
    PositiveInt.check(
      Schema.isGreaterThanOrEqualTo(16 * 1024 * 1024),
      Schema.isLessThanOrEqualTo(64 * 1024 * 1024 * 1024),
    ),
  ),
  pollIntervalSeconds: Schema.optional(
    PositiveInt.check(Schema.isGreaterThanOrEqualTo(60), Schema.isLessThanOrEqualTo(3600)),
  ),
});
export type SetHistoryMirrorSubscriptionInput = typeof SetHistoryMirrorSubscriptionInput.Type;

export const HistoryMirrorSourceInput = Schema.Struct({ sourceEnvironmentId: EnvironmentId });
export type HistoryMirrorSourceInput = typeof HistoryMirrorSourceInput.Type;

export const HistoryMirrorRoute = Schema.Struct({
  sourceEnvironmentId: EnvironmentId,
  mirrorEnvironmentId: EnvironmentId,
  enabled: Schema.Boolean,
  ticketExpiresAt: Schema.NullOr(IsoDateTime),
  updatedAt: IsoDateTime,
});
export type HistoryMirrorRoute = typeof HistoryMirrorRoute.Type;

export const SetHistoryMirrorRouteInput = Schema.Struct({
  sourceEnvironmentId: EnvironmentId,
  mirrorEnvironmentId: Schema.NullOr(EnvironmentId),
  enabled: Schema.optional(Schema.Boolean),
});
export type SetHistoryMirrorRouteInput = typeof SetHistoryMirrorRouteInput.Type;

export class HistoryMirrorError extends Schema.TaggedError<HistoryMirrorError>()(
  "HistoryMirrorError",
  {
    reason: Schema.Literals(["unavailable", "conflict", "inactive_link", "invalid_request"]),
    detail: Schema.optional(Schema.String),
  },
) {
  override get message() {
    if (this.detail !== undefined) return this.detail;
    switch (this.reason) {
      case "inactive_link":
        return "That linked environment session is no longer active.";
      case "conflict":
        return "The setting changed since it was read. Reload and try again.";
      case "invalid_request":
        return "The history mirror request is invalid.";
      case "unavailable":
        return "History mirror storage is unavailable.";
    }
  }
}
