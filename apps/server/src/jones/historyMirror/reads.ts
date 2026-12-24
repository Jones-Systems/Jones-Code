import {
  type EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  HistoryMirrorListQuery,
  HistoryMirrorReadQuery,
  HistoryMirrorSearchQuery,
  HistoryProvenance,
  HistorySyncState,
} from "@t3tools/contracts/jones/historyMirror";
import {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadStatus,
  type OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import type { ItemRow, Replica, RunRow, ThreadRow } from "./replica.ts";

const isActor = Schema.is(OrchestrationV2Actor);
const isSource = Schema.is(OrchestrationV2CreationSource);
const isRunStatus = Schema.is(OrchestrationV2RunStatus);
const isRuntimeMode = Schema.is(RuntimeMode);
const isInteraction = Schema.is(ProviderInteractionMode);
const isProviderInstance = Schema.is(ProviderInstanceId);

const DEFAULT_LIST_LIMIT = 10;
const DEFAULT_READ_LIMIT = 10;
const DEFAULT_RUN_LIMIT = 10;
const DEFAULT_ITEM_MAX_CHARS = 500;
const MIRROR_NOTE =
  "Read-only mirror copy. Some items may be cut off: pass itemId with textOffset=nextTextOffset to read more.";
const MIRROR_WARNING =
  "Read-only mirror: the source environment was unreachable, so this is the last synced copy. Writes, waits and sends still need the source.";

export interface MirrorContext {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly mirrorEnvironmentId: EnvironmentId;
  readonly syncedAt: string | null;
  readonly leaseExpiresAt: string | null;
  readonly pollIntervalSeconds: number;
  readonly subscriptionState: string;
  readonly partial: boolean;
  readonly excluded: ReadonlyArray<string>;
  /** Exclusions added on top of the source's own (ticket and reader policy). */
  readonly extraExclusions: boolean;
  readonly nowMs: number;
}

export const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

function provenance(
  context: MirrorContext,
  thread?: {
    readonly synced_at: string;
    readonly truncated_older: number;
    readonly body_evicted: number;
  },
): HistoryProvenance {
  const synced = context.syncedAt === null ? null : Date.parse(context.syncedAt);
  const staleness =
    synced === null || Number.isNaN(synced)
      ? undefined
      : Math.max(0, Math.floor((context.nowMs - synced) / 1000));
  const syncState: HistorySyncState = context.partial
    ? "partial"
    : context.subscriptionState === "offline_source"
      ? "offline_source"
      : staleness !== undefined && staleness <= context.pollIntervalSeconds * 2
        ? "fresh"
        : "stale";
  return {
    source: "mirror",
    readOnly: true,
    authoritativeEnvironmentId: context.sourceEnvironmentId,
    mirrorEnvironmentId: context.mirrorEnvironmentId,
    ...(context.syncedAt === null ? {} : { syncedAt: context.syncedAt }),
    ...(thread === undefined ? {} : { threadSyncedAt: thread.synced_at }),
    ...(staleness === undefined ? {} : { stalenessSeconds: staleness }),
    ...(context.leaseExpiresAt === null ? {} : { leaseExpiresAt: context.leaseExpiresAt }),
    syncState,
    ...(thread === undefined
      ? {}
      : { historyTrimmed: thread.truncated_older === 1, bodyEvicted: thread.body_evicted === 1 }),
    excludedProjectsApplied: context.excluded.length > 0 || context.extraExclusions,
    warning: MIRROR_WARNING,
  };
}

const threadStatus = (runs: ReadonlyArray<RunRow>): OrchestratorMcpThreadStatus => {
  const status = runs[0]?.status;
  return status !== undefined && isRunStatus(status) ? status : "idle";
};

const isoAt = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const common = (row: ThreadRow, runs: ReadonlyArray<RunRow>, nowIso: string) => ({
  threadId: ThreadId.make(row.thread_id),
  projectId: ProjectId.make(row.project_id),
  title: row.title,
  createdBy: isActor(row.created_by) ? row.created_by : "user",
  creationSource: isSource(row.creation_source) ? row.creation_source : "server",
  status: threadStatus(runs),
  latestRunId: runs[0] === undefined ? null : RunId.make(runs[0].run_id),
  providerInstanceId: isProviderInstance(row.provider_instance_id)
    ? row.provider_instance_id
    : ProviderInstanceId.make("unknown"),
  model: row.model,
  runtimeMode: isRuntimeMode(row.runtime_mode) ? row.runtime_mode : "approval-required",
  interactionMode: isInteraction(row.interaction_mode) ? row.interaction_mode : "default",
  linkedPullRequest: null,
  settled: row.settled_at !== null,
  settledAt: row.settled_at,
  snoozed: row.snoozed_until !== null && row.snoozed_until > nowIso,
  snoozedUntil: row.snoozed_until,
  parentThreadId: row.parent_thread_id === null ? null : ThreadId.make(row.parent_thread_id),
  relationshipToParent:
    row.relationship_to_parent === "fork" || row.relationship_to_parent === "subagent"
      ? row.relationship_to_parent
      : null,
  itemCount: row.item_count,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export function listFromReplica(
  replica: Replica,
  context: MirrorContext,
  input: HistoryMirrorListQuery,
): OrchestratorMcpThreadListResult {
  const nowIso = isoAt(context.nowMs);
  const cursor = input.cursor ?? 0;
  // At least one row, so a returned cursor always advances: with no rows, `nextCursor` would
  // repeat `cursor` and a caller following it would never finish.
  const limit = Math.max(1, input.limit ?? DEFAULT_LIST_LIMIT);
  const { rows, total } = replica.listThreads({
    excluded: context.excluded,
    projectId: input.projectId,
    titleContains: input.titleContains,
    settled: input.settled,
    snoozed: input.snoozed,
    includeSubagents: input.includeSubagents,
    now: nowIso,
    cursor,
    limit,
  });
  return {
    projectId: input.projectId ?? null,
    currentThreadId: null,
    threads: rows.map((row) => common(row, replica.latestRuns(row.thread_id, 1), nowIso)),
    nextCursor: cursor + rows.length < total ? cursor + rows.length : null,
    total,
    historyProvenance: provenance(context),
  };
}

export function searchFromReplica(
  replica: Replica,
  context: MirrorContext,
  input: HistoryMirrorSearchQuery,
) {
  const limit = input.limit ?? 10;
  const seen = new Set<string>();
  const matches = [];
  for (const row of replica.search({
    query: input.query,
    excluded: context.excluded,
    projectId: input.projectId,
    limit,
  })) {
    if (seen.has(row.thread_id)) continue;
    seen.add(row.thread_id);
    matches.push({
      threadId: ThreadId.make(row.thread_id),
      projectId: ProjectId.make(row.project_id),
      title: row.title,
      source: row.kind === "title" ? ("title" as const) : (row.kind as "user" | "assistant"),
      snippet: row.snippet.slice(0, 240),
      messageCreatedAt: row.message_created_at,
    });
    if (matches.length >= limit) break;
  }
  return { currentThreadId: null, matches, historyProvenance: provenance(context) };
}

const timelineItem = (
  row: ItemRow,
  maxChars: number,
  textOffset: number,
): OrchestratorMcpThreadTimelineItem => {
  const full = row.text;
  const slice = full === null ? null : full.slice(textOffset, textOffset + maxChars);
  const cut = full !== null && textOffset + maxChars < full.length;
  const attachments = JSON.parse(
    row.attachments_json,
  ) as OrchestratorMcpThreadTimelineItem["attachments"];
  return {
    ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
    position: row.position,
    visibility: "local",
    sourceThreadId: ThreadId.make(row.thread_id),
    itemId: TurnItemId.make(row.item_id),
    runId: row.run_id === null ? null : RunId.make(row.run_id),
    messageId: MessageId.make(row.message_id),
    createdBy: isActor(row.created_by) ? row.created_by : null,
    creationSource: isSource(row.creation_source) ? row.creation_source : null,
    type: row.role === "user" ? "user_message" : "assistant_message",
    status: "completed",
    title: null,
    text: slice,
    textTruncated:
      cut || (row.text_truncated === 1 && textOffset + maxChars >= (full?.length ?? 0)),
    ...(cut ? { nextTextOffset: textOffset + maxChars } : { nextTextOffset: null }),
    updatedAt: row.updated_at,
  };
};

/** A mirrored messages-view read. Never acknowledges task results: nothing here can. */
export function readFromReplica(
  replica: Replica,
  context: MirrorContext,
  input: HistoryMirrorReadQuery,
): OrchestratorMcpThreadReadResult | OrchestratorMcpFailure {
  if (input.view === "activity")
    return failure(
      "invalid_request",
      "A mirrored read has the messages view only; activity items are not mirrored. Retry with view 'messages' or historySource 'live'.",
    );
  const row = replica.thread(input.threadId, context.excluded);
  if (row === null)
    return failure("thread_not_found", "That thread is not in the read-only mirror.");
  const nowIso = isoAt(context.nowMs);
  const runs = replica.latestRuns(row.thread_id, input.runLimit ?? DEFAULT_RUN_LIMIT);
  const limit = input.limit ?? DEFAULT_READ_LIMIT;
  const maxChars = Math.min(input.maxCharsPerItem ?? DEFAULT_ITEM_MAX_CHARS, 20_000);
  let rows: Array<ItemRow>;
  let hasMore = false;
  let hasEarlier = false;
  if (input.itemId !== undefined) {
    rows = replica.items(row.thread_id, { kind: "item", itemId: input.itemId });
    if (rows.length === 0)
      return failure("invalid_request", "That item is not in the read-only mirror.");
  } else if (input.afterPosition !== undefined && input.beforePosition === undefined) {
    rows = replica.items(row.thread_id, { kind: "after", after: input.afterPosition, limit });
    hasMore = rows.length > limit;
    rows = rows.slice(0, limit);
    hasEarlier = rows[0] !== undefined && rows[0].position > 0;
  } else {
    const before = input.beforePosition ?? Number.MAX_SAFE_INTEGER;
    rows = replica.items(row.thread_id, { kind: "newest", before, limit });
    hasEarlier = rows.length > limit;
    rows = rows.slice(-limit);
  }
  const items = rows.map((item) =>
    timelineItem(item, maxChars, input.itemId === undefined ? 0 : (input.textOffset ?? 0)),
  );
  const common_ = common(row, runs, nowIso);
  const { itemCount, ...detail } = common_;
  return {
    thread: {
      ...detail,
      activeRunId: null,
      titleRegeneration: null,
      branch: null,
      worktreePath: null,
      runCount: row.run_count,
      itemCount,
      pendingRequestCount: 0,
      archived: row.archived_at !== null,
    },
    recentRuns: runs.flatMap((run) => {
      const status = run.status;
      return isRunStatus(status)
        ? [
            {
              runId: RunId.make(run.run_id),
              ordinal: run.ordinal,
              status,
              providerInstanceId: isProviderInstance(run.provider_instance_id)
                ? run.provider_instance_id
                : ProviderInstanceId.make("unknown"),
              model: run.model,
              requestedAt: run.requested_at,
              startedAt: run.started_at,
              completedAt: run.completed_at,
            },
          ]
        : [];
    }),
    items,
    nextPosition: items.at(-1)?.position ?? null,
    hasMore,
    earlierPosition: hasEarlier ? (items[0]?.position ?? null) : null,
    ...(items.some((item) => item.textTruncated) ? { note: MIRROR_NOTE } : {}),
    historyProvenance: provenance(context, row),
  };
}
