import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { readMobileDispatcherEnvelope } from "@t3tools/contracts/jones/dispatcher";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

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
 * Whether stored records leave any doubt that a run produced nothing. This is an allowlist: a
 * record kind added later counts as work until it is named here.
 */
const mayHaveActed = Effect.fn("DispatcherRecovery.mayHaveActed")(function* (
  run: OrchestrationV2Run,
) {
  const sql = yield* SqlClient.SqlClient;
  const { id: runId, threadId, userMessageId } = run;
  const since = DateTime.formatIso(run.requestedAt);
  const [recorded] = yield* sql<{ found: number }>`
    SELECT (
      EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items
        WHERE run_id = ${runId} AND type NOT IN ('user_message', 'error', 'system_notice')
          AND NOT (type = 'checkpoint'
            AND json_array_length(payload_json, '$.files') = 0))
      OR EXISTS (SELECT 1 FROM orchestration_v2_projection_messages
        WHERE run_id = ${runId} AND message_id <> ${userMessageId})
      OR EXISTS (SELECT 1 FROM orchestration_v2_projection_nodes
        WHERE thread_id = ${threadId} AND run_id = ${runId} AND kind <> 'root_turn')
      OR EXISTS (SELECT 1 FROM orchestration_v2_projection_plans WHERE run_id = ${runId})
      OR EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_turns AS turn
        JOIN orchestration_v2_projection_run_attempts AS attempt
          ON attempt.attempt_id = turn.run_attempt_id
        WHERE attempt.run_id = ${runId}
          AND json_extract(turn.payload_json, '$.tokenUsage.outputTokens') > 0)
      OR EXISTS (SELECT 1 FROM orchestration_v2_projection_threads AS thread
        CROSS JOIN orchestration_v2_projection_messages AS message
          ON message.thread_id = thread.thread_id AND message.created_at >= ${since}
        WHERE thread.thread_id <> ${threadId}
          AND json_extract(message.payload_json, '$.senderThreadId') = ${threadId})
    ) AS found
  `;
  if (recorded?.found !== 0) return true;
  if (!(yield* makeJonesTablePresence(sql)("jones_thread_links"))) return false;
  const launches = yield* sql`
    SELECT 1 FROM jones_thread_links
    WHERE from_thread_id = ${threadId} AND kind = 'launch' AND created_at >= ${since} LIMIT 1
  `;
  return launches.length > 0;
});

const dispositionOf = Effect.fn("DispatcherRecovery.dispositionOf")(function* (
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage | undefined,
  now: number,
  seen: Set<string>,
): Effect.fn.Return<RequestDisposition, SqlError.SqlError, SqlClient.SqlClient> {
  if (!message || !isOwnerRequest(message)) return { state: "skipped" };
  const key = requestKey(message);
  if (seen.has(key)) return { state: "skipped" };
  seen.add(key);
  // A queued run is still only a message, so there is no work to look for.
  if (run.status !== "queued" && (yield* mayHaveActed(run)))
    return { state: "held", reason: "may_have_acted" };
  if (isBoundToThread(run, message)) return { state: "held", reason: "unsupported" };
  return now - DateTime.toEpochMillis(run.completedAt ?? run.requestedAt) > REPLAY_MAX_AGE_MS
    ? { state: "held", reason: "expired" }
    : { state: "pending" };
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
    const seen = new Set<string>();
    const requests: Array<UnansweredRequest> = [];
    // Newest first, so a repeated request keeps its latest copy.
    for (const { runId } of rows) {
      const run = yield* projections.getRun(threadId, runId);
      if (!run) continue;
      const messages = yield* projections.getMessagesById(threadId, [run.userMessageId]);
      const disposition = yield* dispositionOf(run, messages.get(run.userMessageId), now, seen);
      // An agent's queued message keeps its place in the old thread's queue.
      if (run.status === "queued" && disposition.state === "skipped") continue;
      requests.push({
        run,
        failedAt: DateTime.formatIso(run.completedAt ?? run.requestedAt),
        disposition,
      });
    }
    return requests.toReversed();
  },
);
