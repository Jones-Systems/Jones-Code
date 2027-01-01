import { CommandId, MessageId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { readOwedResultMessages } from "./OwedResultDelivery.ts";
import { type QueueHold, RESTART_CONTINUATION_MESSAGE_PREFIX } from "./QueueHold.ts";
import { makeQueueHoldStore } from "./QueueHoldStore.ts";

/** One held queued run and the markers of the message it would deliver. */
export interface HeldQueuedRunRow {
  readonly run_id: string;
  readonly thread_id: string;
  readonly requested_at: string;
  readonly message_id: string | null;
  readonly message_role: string | null;
  readonly created_by: string | null;
  readonly creation_source: string | null;
  readonly has_notification: number | null;
  readonly has_delegated_completion: number | null;
  readonly has_sender_thread: number | null;
  readonly has_scheduled_task: number | null;
  readonly has_idle_compaction: number | null;
  readonly has_checkout_recovery: number | null;
}

/** The server gives the message that answers a deferred question this id prefix. */
const DEFERRED_ANSWER_MESSAGE_PREFIX = "async-answer:";

/**
 * Unclassifiable rows count as human; only positive machine markers make a message automatic.
 * Older owner answers look the same as agent-relayed ones, so every deferred answer is kept.
 */
export function isHumanTypedHeldMessage(row: HeldQueuedRunRow): boolean {
  if (row.message_id === null) return true;
  const automatic =
    row.message_id.startsWith(RESTART_CONTINUATION_MESSAGE_PREFIX) ||
    row.has_notification === 1 ||
    row.has_delegated_completion === 1 ||
    row.has_sender_thread === 1 ||
    row.has_scheduled_task === 1 ||
    row.has_idle_compaction === 1 ||
    row.message_role !== "user" ||
    row.created_by !== "user" ||
    (row.creation_source !== "web" &&
      row.creation_source !== "mobile" &&
      !row.message_id.startsWith(DEFERRED_ANSWER_MESSAGE_PREFIX) &&
      row.has_checkout_recovery !== 1);
  return !automatic;
}

/** A held queued run with its recorded hold, when Jones recorded one. */
export interface HeldQueuedRun extends HeldQueuedRunRow {
  /** It delivers a result its thread is still owed, which cancelling it would drop. */
  readonly owesResult: boolean;
  readonly hold: QueueHold | undefined;
}

/** Held age starts at the recorded hold, or at the request for holds recorded without a time. */
export function heldSinceMs(run: HeldQueuedRun): number {
  return run.hold === undefined
    ? Date.parse(run.requested_at)
    : DateTime.toEpochMillis(run.hold.heldAt);
}

function heldLongEnough(run: HeldQueuedRun, nowMs: number, expiryMs: number): boolean {
  const since = heldSinceMs(run);
  return Number.isFinite(since) && nowMs - since >= expiryMs;
}

/** The sweep cancels a held run only when its message is automatic, held this long and owes no result. */
export function isExpiredAutomaticHold(
  run: HeldQueuedRun,
  nowMs: number,
  expiryMs: number,
): boolean {
  return heldLongEnough(run, nowMs, expiryMs) && !isHumanTypedHeldMessage(run) && !run.owesResult;
}

// The partial recovery index on (status, thread_id) bounds this to queued runs; each message is
// read by its primary key. Recorded holds come from the Jones table by run ID.
export const readHeldQueuedRuns = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  runIds?: ReadonlyArray<RunId>,
) {
  const rows = yield* sql<HeldQueuedRunRow>`
    SELECT
      run.run_id AS run_id,
      run.thread_id AS thread_id,
      run.requested_at AS requested_at,
      message.message_id AS message_id,
      message.role AS message_role,
      json_extract(message.payload_json, '$.createdBy') AS created_by,
      json_extract(message.payload_json, '$.creationSource') AS creation_source,
      json_type(message.payload_json, '$.notification') IS NOT NULL AS has_notification,
      json_type(message.payload_json, '$.delegatedCompletion') IS NOT NULL
        AS has_delegated_completion,
      json_type(message.payload_json, '$.senderThreadId') IS NOT NULL AS has_sender_thread,
      json_type(message.payload_json, '$.scheduledTaskId') IS NOT NULL AS has_scheduled_task,
      json_type(message.payload_json, '$.idleCompaction') IS NOT NULL AS has_idle_compaction,
      json_type(message.payload_json, '$.context.checkoutRecovery') IS NOT NULL
        AS has_checkout_recovery
    FROM orchestration_v2_projection_runs AS run
    LEFT JOIN orchestration_v2_projection_messages AS message
      ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
    WHERE run.status = 'queued'
      AND json_extract(run.payload_json, '$.queueHeld') = 1
      ${runIds === undefined ? sql`` : sql`AND run.run_id IN ${sql.in(runIds)}`}
  `;
  const tables = makeJonesTablePresence(sql);
  const holds = yield* makeQueueHoldStore(sql, tables).get(
    rows.map((row) => RunId.make(row.run_id)),
  );
  const owed = yield* readOwedResultMessages(
    sql,
    tables,
    rows.flatMap((row) => (row.message_id === null ? [] : [MessageId.make(row.message_id)])),
  );
  return rows.map((row): HeldQueuedRun => ({
    ...row,
    hold: holds.get(RunId.make(row.run_id)),
    owesResult: row.message_id !== null && owed.has(row.message_id),
  }));
});

const HELD_QUEUE_EXPIRY_COMMAND_PREFIX = "command:held-queue-expiry:";

export const heldQueueExpiryCommandId = (runId: string) =>
  CommandId.make(`${HELD_QUEUE_EXPIRY_COMMAND_PREFIX}${runId}`);

/**
 * What the sweep saw when it chose to cancel a run: the exact hold, or none for a hold recorded
 * before reasons, and the expiry it applied. The cancel commits only while this still holds.
 */
export interface HeldQueueExpiryPrecondition {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly hold: QueueHold | undefined;
  readonly expiryMs: number;
}

/** Provided by the sweep around its own `queued-run.cancel` dispatch. */
export const HeldQueueExpiryCancel = Context.Reference<HeldQueueExpiryPrecondition | undefined>(
  "jones/orchestration/HeldQueueExpiryCancel",
  { defaultValue: () => undefined },
);

/**
 * Checked again when an expiry cancel commits. An expiry command without a matching
 * precondition cannot prove its hold, so it is rejected rather than accepted as a plain cancel.
 */
export interface HeldQueueExpiryAcceptance {
  readonly runId: RunId;
  readonly precondition: HeldQueueExpiryPrecondition | undefined;
}

/** The run left the hold the sweep found, so the expiry no longer applies. Leaves no receipt. */
// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
export class HeldQueueExpiryStale extends Error {}

/** Reads the acceptance an expiry cancel owes; undefined for every other command. */
export const acceptanceFor = Effect.fnUntraced(function* (command: OrchestrationV2ServerCommand) {
  if (
    command.type !== "queued-run.cancel" ||
    !command.commandId.startsWith(HELD_QUEUE_EXPIRY_COMMAND_PREFIX)
  )
    return undefined;
  const precondition = yield* HeldQueueExpiryCancel;
  const matches =
    precondition !== undefined &&
    precondition.commandId === command.commandId &&
    precondition.threadId === command.threadId &&
    precondition.runId === command.runId;
  const acceptance: HeldQueueExpiryAcceptance = {
    runId: command.runId,
    precondition: matches ? precondition : undefined,
  };
  return acceptance;
});

const sameHold = (left: QueueHold | undefined, right: QueueHold | undefined) =>
  left === undefined || right === undefined
    ? left === right
    : left.reason === right.reason &&
      DateTime.toEpochMillis(left.heldAt) === DateTime.toEpochMillis(right.heldAt);

/**
 * Runs inside the transaction that would append the cancellation. A resume, a newer hold, an
 * unexpired hold, a person's message or a result still owed keeps the run; the sweep's earlier read
 * is not enough.
 */
export const acceptanceRejection = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  acceptance: HeldQueueExpiryAcceptance,
) {
  const { precondition } = acceptance;
  if (precondition === undefined)
    return new HeldQueueExpiryStale(
      `Expiry cancel of ${acceptance.runId} names no hold to match; the run stays queued.`,
    );
  const [current] = yield* readHeldQueuedRuns(sql, [precondition.runId]);
  if (current === undefined || current.thread_id !== precondition.threadId)
    return new HeldQueueExpiryStale(
      `Run ${precondition.runId} is no longer held; its expiry no longer applies.`,
    );
  if (!sameHold(current.hold, precondition.hold))
    return new HeldQueueExpiryStale(
      `Run ${precondition.runId} was held again after the expiry sweep read it.`,
    );
  if (isHumanTypedHeldMessage(current))
    return new HeldQueueExpiryStale(
      `Run ${precondition.runId} delivers a person's message, which never expires.`,
    );
  if (current.owesResult)
    return new HeldQueueExpiryStale(
      `Run ${precondition.runId} delivers a result its thread is still owed, which never expires.`,
    );
  if (!heldLongEnough(current, DateTime.toEpochMillis(yield* DateTime.now), precondition.expiryMs))
    return new HeldQueueExpiryStale(`Run ${precondition.runId} has not been held long enough.`);
  return undefined;
});

/** Finds the expiry rejection beneath the dispatch errors that wrap it. */
export function staleHeldQueueExpiry(error: unknown): HeldQueueExpiryStale | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth += 1) {
    if (current instanceof HeldQueueExpiryStale) return current;
    current = (current as { readonly cause?: unknown }).cause;
  }
  return undefined;
}
