import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { readMobileDispatcherEnvelope } from "@t3tools/contracts/jones/dispatcher";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { REPLAY_MAX_AGE_MS } from "./rotationPolicy.ts";

/** Older failures on one thread stay in its history but are not carried forward. */
const MAX_REQUESTS = 20;

export type HeldReason = "may_have_acted" | "expired" | "unsupported" | "delivery_failed";
export type RequestDisposition =
  | { readonly state: "pending" }
  /** Nothing to deliver: not from the owner, or sent again later with the same words. */
  | { readonly state: "skipped" }
  | { readonly state: "held"; readonly reason: HeldReason };
export interface UnansweredRequest {
  readonly run: OrchestrationV2Run;
  readonly failedAt: string;
  readonly disposition: RequestDisposition;
}

const encodeLocalCandidates = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        runId: Schema.String,
        userMessageId: Schema.String,
      }),
    ),
  ),
);

/** The owner typed it, or spoke it: voice arrives through MCP without a sending thread. */
const isOwnerRequest = (message: OrchestrationV2ConversationMessage) =>
  message.scheduledTaskId === undefined &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  message.idleCompaction === undefined &&
  (message.createdBy === "user" || message.creationSource === "mcp");

/** These answer or continue something that exists only on the failed thread. */
const isBoundToThread = (run: OrchestrationV2Run, message: OrchestrationV2ConversationMessage) =>
  run.outputSchema !== undefined ||
  run.sourcePlanRef !== undefined ||
  run.workspacePreparation !== undefined ||
  message.askingProviderThreadId !== undefined ||
  message.context?.checkoutRecovery !== undefined ||
  message.context?.checkoutRecreation !== undefined ||
  message.context?.ownerAnswer !== undefined ||
  message.context?.guest !== undefined;

/** Two failed sends of the same words are one request. Only the latest is carried. */
function requestKey(message: OrchestrationV2ConversationMessage): string {
  let text = message.text;
  for (
    let envelope = readMobileDispatcherEnvelope(text);
    envelope;
    envelope = readMobileDispatcherEnvelope(text)
  )
    text = envelope.body;
  return JSON.stringify([text.trim(), message.attachments.map(({ id }) => id)]);
}

/**
 * Local per-run allowlist checks across all candidate failed runs in one query. This is an
 * allowlist: a record kind added later counts as work until it is named here, and any missing
 * row or non-zero result counts as work (`may_have_acted`).
 */
const readLocalRunEvidence = Effect.fn("DispatcherRecovery.readLocalRunEvidence")(function* (
  threadId: ThreadId,
  runs: ReadonlyArray<OrchestrationV2Run>,
) {
  if (runs.length === 0) return new Map<RunId, boolean>();
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly runId: RunId; readonly found: number }>`
    SELECT
      json_extract(candidate.value, '$.runId') AS runId,
      (
        EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE run_id = json_extract(candidate.value, '$.runId')
            AND type NOT IN ('user_message', 'error', 'system_notice')
            AND NOT (type = 'checkpoint'
              AND json_array_length(payload_json, '$.files') = 0))
        OR EXISTS (SELECT 1 FROM orchestration_v2_projection_messages
          WHERE run_id = json_extract(candidate.value, '$.runId')
            AND message_id <> json_extract(candidate.value, '$.userMessageId'))
        OR EXISTS (SELECT 1 FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId}
            AND run_id = json_extract(candidate.value, '$.runId')
            AND kind <> 'root_turn')
        OR EXISTS (SELECT 1 FROM orchestration_v2_projection_plans
          WHERE run_id = json_extract(candidate.value, '$.runId'))
        OR EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_turns AS turn
          JOIN orchestration_v2_projection_run_attempts AS attempt
            ON attempt.attempt_id = turn.run_attempt_id
          WHERE attempt.run_id = json_extract(candidate.value, '$.runId')
            AND json_extract(turn.payload_json, '$.tokenUsage.outputTokens') > 0)
      ) AS found
    FROM json_each(${encodeLocalCandidates(
      runs.map((run) => ({ runId: run.id, userMessageId: run.userMessageId })),
    )}) AS candidate
  `;
  return new Map(rows.map((row) => [row.runId, row.found !== 0]));
});

/**
 * Hoists cross-thread `senderThreadId` and `jones_thread_links` launch checks into one query
 * each using the earliest `since` across candidate failed runs. Checking `latestAt >= runSince`
 * preserves exact per-run allowlist semantics without scanning other threads once per run.
 */
const readCrossThreadEvidence = Effect.fn("DispatcherRecovery.readCrossThreadEvidence")(function* (
  threadId: ThreadId,
  earliestSince: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [sent] = yield* sql<{ readonly latestSentAt: string | null }>`
    SELECT MAX(message.created_at) AS latestSentAt
    FROM orchestration_v2_projection_threads AS thread
    CROSS JOIN orchestration_v2_projection_messages AS message
      ON message.thread_id = thread.thread_id AND message.created_at >= ${earliestSince}
    WHERE thread.thread_id <> ${threadId}
      AND json_extract(message.payload_json, '$.senderThreadId') = ${threadId}
  `;
  if (sent === undefined) return { uncertain: true as const };
  let latestLaunchAt: string | null = null;
  if (yield* makeJonesTablePresence(sql)("jones_thread_links")) {
    const [launched] = yield* sql<{ readonly latestLaunchAt: string | null }>`
      SELECT MAX(created_at) AS latestLaunchAt
      FROM jones_thread_links
      WHERE from_thread_id = ${threadId} AND kind = 'launch' AND created_at >= ${earliestSince}
    `;
    if (launched === undefined) return { uncertain: true as const };
    latestLaunchAt = launched.latestLaunchAt;
  }
  return { uncertain: false as const, latestSentAt: sent.latestSentAt, latestLaunchAt };
});

/**
 * Every request since the thread last completed a run that failed, or that is on hold behind a
 * failure, oldest first. An owner can bind a replaced thread again, so requests that an earlier
 * recovery settled are left out. The caller holds the transaction that acts on the answer.
 */
export const readUnansweredRequests = Effect.fn("DispatcherRecovery.readUnansweredRequests")(
  function* (
    projections: Pick<ProjectionStoreV2["Service"], "getRun" | "getMessagesById">,
    threadId: ThreadId,
    now: number,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ runId: RunId }>`
      SELECT run_id AS runId FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND status IN ('failed', 'queued')
        AND ordinal > COALESCE((SELECT MAX(ordinal) FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND status = 'completed'), 0)
        AND run_id NOT IN (SELECT run_id FROM jones_dispatcher_recoveries
          WHERE thread_id = ${threadId})
      ORDER BY ordinal DESC LIMIT ${MAX_REQUESTS}
    `;
    if (rows.length === 0) return [];
    const runs: Array<OrchestrationV2Run> = [];
    for (const { runId } of rows) {
      const run = yield* projections.getRun(threadId, runId);
      if (run) runs.push(run);
    }
    if (runs.length === 0) return [];
    const messages = yield* projections.getMessagesById(
      threadId,
      runs.map((run) => run.userMessageId),
    );

    // Newest first, so a repeated request keeps its latest copy.
    const seen = new Set<string>();
    const entries = runs.map((run) => {
      const message = messages.get(run.userMessageId);
      if (!message || !isOwnerRequest(message)) {
        return { run, message, skipped: true as const };
      }
      const key = requestKey(message);
      if (seen.has(key)) {
        return { run, message, skipped: true as const };
      }
      seen.add(key);
      return { run, message, skipped: false as const };
    });

    const failedRuns = entries
      .filter((entry) => !entry.skipped && entry.run.status !== "queued")
      .map((entry) => entry.run);
    const localEvidence = yield* readLocalRunEvidence(threadId, failedRuns);
    const needCrossThread = failedRuns.filter((run) => localEvidence.get(run.id) === false);
    let earliestSince: string | undefined;
    for (const run of needCrossThread) {
      const since = DateTime.formatIso(run.requestedAt);
      if (earliestSince === undefined || since < earliestSince) earliestSince = since;
    }
    const crossThreadEvidence =
      earliestSince === undefined
        ? undefined
        : yield* readCrossThreadEvidence(threadId, earliestSince);

    const mayHaveActed = (run: OrchestrationV2Run): boolean => {
      // Strict allowlist: any missing or uncertain check holds as `may_have_acted`.
      if (localEvidence.get(run.id) !== false) return true;
      if (crossThreadEvidence === undefined || crossThreadEvidence.uncertain) return true;
      const since = DateTime.formatIso(run.requestedAt);
      return (
        (crossThreadEvidence.latestSentAt !== null && crossThreadEvidence.latestSentAt >= since) ||
        (crossThreadEvidence.latestLaunchAt !== null && crossThreadEvidence.latestLaunchAt >= since)
      );
    };

    const requests: Array<UnansweredRequest> = [];
    for (const entry of entries) {
      const disposition: RequestDisposition = entry.skipped
        ? { state: "skipped" }
        : // A queued run is still only a message, so there is no work to look for.
          entry.run.status !== "queued" && mayHaveActed(entry.run)
          ? { state: "held", reason: "may_have_acted" }
          : isBoundToThread(entry.run, entry.message)
            ? { state: "held", reason: "unsupported" }
            : now - DateTime.toEpochMillis(entry.run.completedAt ?? entry.run.requestedAt) >
                REPLAY_MAX_AGE_MS
              ? { state: "held", reason: "expired" }
              : { state: "pending" };
      // An agent's queued message keeps its place in the old thread's queue.
      if (entry.run.status === "queued" && disposition.state === "skipped") continue;
      requests.push({
        run: entry.run,
        failedAt: DateTime.formatIso(entry.run.completedAt ?? entry.run.requestedAt),
        disposition,
      });
    }
    return requests.toReversed();
  },
);
