import {
  MessageId,
  NodeId,
  RunId,
  TurnItemId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  OrchestrationV2UserMessageInputIntent,
} from "@t3tools/contracts/orchestrationV2";
import { createOrchestrationV2TurnItemVisibility } from "@t3tools/shared/orchestrationV2Timeline";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  createThreadHistoryPageBudget,
  decodeThreadHistoryCursor,
  encodeThreadHistoryCursor,
  isThreadHistoryHumanUserMessage,
  isThreadHistoryUserTurn,
  THREAD_HISTORY_PAGE_POLICY,
  type ThreadHistoryPagePolicy,
  type ThreadHistoryPrefix,
} from "../../orchestration-v2/threadHistoryPaging.ts";

const encodeIdList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

type Metadata = {
  readonly turn_item_id: string;
  readonly ordinal: number;
  readonly run_id: string | null;
  readonly node_id: string | null;
  readonly type: OrchestrationV2TurnItem["type"];
  readonly input_intent: OrchestrationV2UserMessageInputIntent | null;
  readonly created_by: "user" | "agent" | "system" | null;
  readonly message_id: string | null;
};

type RunFacts = {
  readonly run_id: string;
  readonly status: OrchestrationV2Run["status"] | null;
  readonly has_request: number;
  readonly first_input_id: string | null;
};

const metadataItem = (threadId: ThreadId, row: Metadata) => ({
  id: TurnItemId.make(row.turn_item_id),
  threadId,
  ordinal: row.ordinal,
  runId: row.run_id === null ? null : RunId.make(row.run_id),
  nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
  type: row.type,
  ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
  ...(row.created_by === null ? {} : { createdBy: row.created_by }),
  ...(row.message_id === null ? {} : { messageId: MessageId.make(row.message_id) }),
});

/** Caller owns the transaction, thread/fork guard, and the original fallback. */
export const readLocalHistoryPage = Effect.fn("ProjectionStore.readLocalHistoryPage")(function* (
  threadId: ThreadId,
  cursor: string,
  snapshotSequence: number,
  policy: ThreadHistoryPagePolicy,
) {
  // oxlint-disable-next-line effecttsgo/effect-try-without-catch -- legacy Jones code keeps the default UnknownError mapping
  const parsed = yield* Effect.try(() => decodeThreadHistoryCursor(cursor)).pipe(Effect.option);
  if (Option.isNone(parsed)) return null;
  const decoded = parsed.value;
  // An inclusive cursor also returns its anchor row, which only the upstream pager reads.
  if (decoded.st !== String(threadId) || decoded.inclusive === true) return null;
  const sql = yield* SqlClient.SqlClient;
  const columns = sql`turn_item_id, ordinal, run_id, node_id, type,
      CASE WHEN type = 'user_message' THEN json_extract(payload_json, '$.inputIntent') END AS input_intent,
      CASE WHEN type = 'user_message' THEN json_extract(payload_json, '$.createdBy') END AS created_by,
      CASE WHEN type IN ('user_message', 'assistant_message') THEN json_extract(payload_json, '$.messageId') END AS message_id`;
  const anchors = yield* sql<Metadata>`SELECT ${columns}
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} AND turn_item_id = ${decoded.si}`;
  const anchor = anchors[0];
  if (anchor === undefined) return null;

  // Match the shared timeline policy for queued inputs and recovery-cancelled runs.
  const heldRun = sql`(run.status IS 'queued' OR
    (run.status IS 'cancelled' AND json_extract(run.payload_json, '$.startedAt') IS NULL))`;

  // Restrict correction work to runs/attempts that can hide rows. The separate
  // raw prefix count below stays covering-index-only, but is still O(N).
  const hidden = sql`WITH hidden AS (
      SELECT item.rowid AS item_rowid
      FROM orchestration_v2_projection_runs AS run
      CROSS JOIN orchestration_v2_projection_turn_items AS item ON item.run_id = run.run_id
      WHERE run.thread_id = ${threadId} AND run.status = 'rolled_back'
        AND item.thread_id = ${threadId}
        AND (item.ordinal, item.turn_item_id) < (${anchor.ordinal}, ${anchor.turn_item_id})
      UNION
      SELECT item.rowid
      FROM orchestration_v2_projection_runs AS run
      CROSS JOIN orchestration_v2_projection_turn_items AS item ON item.run_id = run.run_id
      WHERE run.thread_id = ${threadId} AND ${heldRun}
        AND item.thread_id = ${threadId} AND item.type = 'user_message'
        AND (item.ordinal, item.turn_item_id) < (${anchor.ordinal}, ${anchor.turn_item_id})
        AND json_extract(item.payload_json, '$.inputIntent') = 'queued_turn'
      UNION
      SELECT item.rowid
      FROM orchestration_v2_projection_run_attempts AS attempt
      CROSS JOIN orchestration_v2_projection_turn_items AS item ON item.run_id = attempt.run_id
      WHERE attempt.thread_id = ${threadId} AND attempt.status = 'superseded'
        AND item.thread_id = ${threadId} AND item.type = 'run_interrupt_result'
        AND (item.ordinal, item.turn_item_id) < (${anchor.ordinal}, ${anchor.turn_item_id})
        AND item.node_id = attempt.root_node_id
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items AS request
          WHERE request.run_id = item.run_id AND request.thread_id = ${threadId}
            AND request.type = 'run_interrupt_request'
        )
    )`;
  const hiddenAnchor = yield* sql<{ readonly hidden: number }>`
      SELECT 1 AS hidden WHERE EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS run
        WHERE run.thread_id = ${threadId} AND run.run_id = ${anchor.run_id}
          AND (run.status IS 'rolled_back' OR (${heldRun}
            AND ${anchor.type} = 'user_message' AND ${anchor.input_intent} = 'queued_turn'))
      ) OR (${anchor.type} = 'run_interrupt_result' AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_run_attempts
        WHERE thread_id = ${threadId} AND run_id = ${anchor.run_id}
          AND root_node_id = ${anchor.node_id} AND status = 'superseded'
      ) AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND run_id = ${anchor.run_id}
          AND type = 'run_interrupt_request'
      ))`;
  if (hiddenAnchor.length > 0) return null;

  const counts = yield* sql<{ readonly count: number }>`SELECT COUNT(*) AS count
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} AND (ordinal, turn_item_id) < (${anchor.ordinal}, ${anchor.turn_item_id})`;
  const correction = yield* sql<{
    readonly hidden_count: number;
    readonly has_users: number;
  }>`${hidden} SELECT (SELECT COUNT(*) FROM hidden) AS hidden_count, EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items AS item
        INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
      WHERE item.thread_id = ${threadId} AND item.type = 'user_message'
        AND (item.ordinal, item.turn_item_id) < (${anchor.ordinal}, ${anchor.turn_item_id})
        AND json_extract(item.payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
        AND json_extract(item.payload_json, '$.createdBy') = 'user'
        AND item.rowid NOT IN (SELECT item_rowid FROM hidden)
    ) AS has_users`;
  const anchorPosition = (counts[0]?.count ?? 0) - (correction[0]?.hidden_count ?? 0);
  const hasUserTurns = correction[0]?.has_users === 1;
  const budget = createThreadHistoryPageBudget(policy, hasUserTurns);
  const facts = new Map<string, RunFacts>();
  const readInputs = new Set<string>();
  const readInterrupts = new Set<string>();
  const superseded = new Map<string, ReadonlyArray<string>>();
  const selected: Array<{
    sourceThreadId: ThreadId;
    sourceItemId: TurnItemId;
    visibility: "local";
    item: ReturnType<typeof metadataItem>;
    position: number;
    canonicalPosition: number;
    synthetic?: OrchestrationV2TurnItem;
  }> = [];
  let boundary = anchor;
  let done = false;
  while (!done) {
    const rows = yield* sql<Metadata>`SELECT ${columns}
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}
          AND (ordinal, turn_item_id) < (${boundary.ordinal}, ${boundary.turn_item_id})
        ORDER BY ordinal DESC, turn_item_id DESC LIMIT ${THREAD_HISTORY_PAGE_POLICY.maxItems + 2}`;
    if (rows.length === 0) break;
    const runIds = [...new Set(rows.flatMap((row) => (row.run_id === null ? [] : [row.run_id])))];
    const inputRuns = new Set(
      rows.flatMap((row) =>
        row.type === "notification" && row.run_id !== null ? [row.run_id] : [],
      ),
    );
    const interruptRuns = new Set(
      rows.flatMap((row) =>
        row.type === "run_interrupt_result" && row.run_id !== null ? [row.run_id] : [],
      ),
    );
    const unseen = runIds.filter(
      (id) =>
        !facts.has(id) ||
        (inputRuns.has(id) && !readInputs.has(id)) ||
        (interruptRuns.has(id) && !readInterrupts.has(id)),
    );
    if (unseen.length > 0) {
      const runFacts = yield* sql<RunFacts>`SELECT wanted.value AS run_id,
          CASE WHEN run.status IS 'rolled_back' OR ${heldRun} THEN run.status END AS status,
          CASE WHEN wanted.value IN (SELECT value FROM json_each(${encodeIdList([...interruptRuns])}))
          THEN EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items AS request
            WHERE request.thread_id = ${threadId} AND request.run_id = wanted.value
              AND request.type = 'run_interrupt_request') ELSE 0 END AS has_request,
          CASE WHEN wanted.value IN (SELECT value FROM json_each(${encodeIdList([...inputRuns])}))
          THEN (SELECT first.turn_item_id FROM orchestration_v2_projection_turn_items AS first
            WHERE first.thread_id = ${threadId} AND first.run_id = wanted.value
              AND first.type IN ('user_message', 'notification')
              AND (run.status IS NULL OR run.status <> 'rolled_back')
              AND NOT (first.type = 'user_message'
                AND json_extract(first.payload_json, '$.inputIntent') = 'queued_turn'
                AND ${heldRun})
            ORDER BY first.ordinal ASC, first.turn_item_id ASC LIMIT 1) END AS first_input_id
          FROM json_each(${encodeIdList(unseen)}) AS wanted
          LEFT JOIN orchestration_v2_projection_runs AS run
            ON run.thread_id = ${threadId} AND run.run_id = wanted.value`;
      for (const fact of runFacts) {
        const previous = facts.get(fact.run_id);
        facts.set(fact.run_id, {
          ...fact,
          first_input_id: inputRuns.has(fact.run_id)
            ? fact.first_input_id
            : (previous?.first_input_id ?? null),
          has_request: interruptRuns.has(fact.run_id)
            ? fact.has_request
            : (previous?.has_request ?? 0),
        });
        if (inputRuns.has(fact.run_id)) readInputs.add(fact.run_id);
        if (interruptRuns.has(fact.run_id)) readInterrupts.add(fact.run_id);
      }
    }
    const unreadAttempts = [...interruptRuns].filter((id) => !superseded.has(id));
    if (unreadAttempts.length > 0) {
      const attempts = yield* sql<{ readonly run_id: string; readonly root_node_id: string }>`
          SELECT run_id, root_node_id FROM orchestration_v2_projection_run_attempts
          WHERE thread_id = ${threadId} AND run_id IN (SELECT value FROM json_each(${encodeIdList(unreadAttempts)}))
            AND status = 'superseded'`;
      for (const id of unreadAttempts) {
        superseded.set(
          id,
          attempts
            .filter((attempt) => attempt.run_id === id)
            .map((attempt) => attempt.root_node_id),
        );
      }
    }
    const isVisible = createOrchestrationV2TurnItemVisibility({
      runs: runIds.flatMap((id) => {
        const status = facts.get(id)?.status;
        return status == null ? [] : [{ id: RunId.make(id), status }];
      }),
      attempts: [...interruptRuns].flatMap((id) =>
        (superseded.get(id) ?? []).map((root) => ({
          runId: RunId.make(id),
          rootNodeId: NodeId.make(root),
          status: "superseded" as const,
        })),
      ),
      items: runIds
        .filter((id) => facts.get(id)?.has_request)
        .map((id) => ({
          type: "run_interrupt_request",
          runId: RunId.make(id),
          nodeId: null,
        })),
    });
    for (const row of rows) {
      const item = metadataItem(threadId, row);
      if (!isVisible(item)) continue;
      const userTurn = isThreadHistoryUserTurn(item);
      const turnStart =
        row.type === "notification"
          ? row.run_id !== null && facts.get(row.run_id)?.first_input_id === row.turn_item_id
          : row.type === "user_message" &&
            (row.input_intent === "turn_start" || row.input_intent === "queued_turn");
      if (!budget.accept({ userTurn, turnStart, encodedBytes: 0 })) {
        done = true;
        break;
      }
      const position = anchorPosition - selected.length - 1;
      selected.push({
        sourceThreadId: threadId,
        sourceItemId: item.id,
        visibility: "local",
        item,
        position,
        canonicalPosition: position,
      });
    }
    boundary = rows[rows.length - 1]!;
    if (rows.length < THREAD_HISTORY_PAGE_POLICY.maxItems + 2) done = true;
  }
  const acceptedUserTurns = budget.userTurns();
  selected.splice(budget.keep());
  selected.reverse();
  const oldest = selected[0];
  const hasMoreHistory = oldest !== undefined && oldest.canonicalPosition > 0;
  // What lies before the page decides whether a later pass can tell the client that older
  // history holds the message that started it, and which runs began before the page did.
  const prefix: {
    hasUserTurn: boolean;
    hasHumanUserMessage: boolean;
    startedRuns: Set<string>;
  } = { hasUserTurn: false, hasHumanUserMessage: false, startedRuns: new Set() };
  if (hasMoreHistory && oldest !== undefined) {
    const before = sql`item.thread_id = ${threadId}
      AND (item.ordinal, item.turn_item_id) < (${oldest.item.ordinal}, ${oldest.sourceItemId})
      AND item.rowid NOT IN (SELECT item_rowid FROM hidden)`;
    // Only notification turn starts depend on whether their run had an earlier input.
    const notificationRuns = [
      ...new Set(
        selected.flatMap((row) =>
          row.item.type === "notification" && row.item.runId !== null ? [row.item.runId] : [],
        ),
      ),
    ];
    const earlier = yield* sql<{
      readonly kind: "user_turn" | "human" | "run";
      readonly run_id: string | null;
    }>`${hidden}
      SELECT 'user_turn' AS kind, NULL AS run_id WHERE EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
        WHERE ${before} AND item.type = 'user_message'
          AND json_extract(item.payload_json, '$.createdBy') = 'user'
          AND json_extract(item.payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
      )
      UNION ALL
      SELECT 'human', NULL WHERE EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
        WHERE ${before} AND item.type = 'user_message'
          AND json_extract(item.payload_json, '$.createdBy') = 'user'
      )
      UNION ALL
      SELECT 'run', started.run_id FROM (
        SELECT DISTINCT item.run_id AS run_id
        FROM json_each(${encodeIdList(notificationRuns)}) AS wanted
        CROSS JOIN orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
          ON item.thread_id = ${threadId} AND item.run_id = wanted.value
        WHERE ${before} AND item.type IN ('user_message', 'notification')
      ) AS started`;
    for (const row of earlier) {
      if (row.kind === "user_turn") prefix.hasUserTurn = true;
      else if (row.kind === "human") prefix.hasHumanUserMessage = true;
      else if (row.run_id !== null) prefix.startedRuns.add(row.run_id);
    }
  }
  // A page with no user turn tells the client whether older history holds the message that
  // started it: a steer needs an earlier user turn, anything else any earlier human message.
  const hasEarlierUserMessage =
    hasMoreHistory &&
    acceptedUserTurns === 0 &&
    (selected.some((row) => isThreadHistoryHumanUserMessage(row.item))
      ? prefix.hasUserTurn
      : prefix.hasHumanUserMessage);
  return {
    hasUserTurns,
    prefix: prefix as ThreadHistoryPrefix,
    page: {
      items: selected.map((row, position) => ({ ...row, position })),
      nextCursor:
        hasMoreHistory && oldest
          ? encodeThreadHistoryCursor({
              snapshotSequence,
              sourceThreadId: threadId,
              sourceItemId: oldest.sourceItemId,
              position: oldest.canonicalPosition,
              ordinal: oldest.item.ordinal,
            })
          : null,
      hasMoreHistory,
      ...(hasEarlierUserMessage ? { hasEarlierUserMessage: true as const } : {}),
    },
  };
});

/** Only call for visible rows from the unforked local keyset path. */
export const readMissingInterruptRequests = Effect.fn(
  "ProjectionStore.readMissingInterruptRequests",
)(function* (
  threadId: ThreadId,
  pageItems: ReadonlyArray<Pick<OrchestrationV2ProjectedTurnItem, "item">>,
) {
  const runs = new Set<string>();
  for (const { item } of pageItems) {
    if (item.type === "run_interrupt_result" && item.runId != null) runs.add(item.runId);
  }
  for (const { item } of pageItems) {
    if (item.type === "run_interrupt_request" && item.runId != null) runs.delete(item.runId);
  }
  if (runs.size === 0) return [];
  const sql = yield* SqlClient.SqlClient;
  // A visible result rules out a rolled-back run. Requests have no other
  // visibility exclusions, including on cancelled runs or superseded attempts.
  const rows = yield* sql<Omit<Metadata, "input_intent" | "created_by" | "message_id">>`
        SELECT turn_item_id, ordinal, run_id, node_id, type
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND type = 'run_interrupt_request'
          AND run_id IN (SELECT value FROM json_each(${encodeIdList([...runs])}))
        ORDER BY ordinal, turn_item_id`;
  return rows.map((row) => ({
    sourceThreadId: threadId,
    sourceItemId: TurnItemId.make(row.turn_item_id),
    visibility: "local" as const,
    item: metadataItem(threadId, {
      ...row,
      input_intent: null,
      created_by: null,
      message_id: null,
    }),
  }));
});

/**
 * The prefix for re-bounding a direct page. The rows before the page come from the pager, and
 * the page's own rows before the first one that fits the byte budget join them.
 */
export function directSecondStagePrefix(
  prefix: ThreadHistoryPrefix,
  pageItems: ReadonlyArray<{
    readonly sourceItemId: string;
    readonly item: Parameters<typeof isThreadHistoryUserTurn>[0];
  }>,
  firstSourceItemId: string | undefined,
): ThreadHistoryPrefix {
  const firstIndex =
    firstSourceItemId === undefined
      ? 0
      : Math.max(
          0,
          pageItems.findIndex((row) => String(row.sourceItemId) === firstSourceItemId),
        );
  const before = pageItems.slice(0, firstIndex);
  const startedRuns = new Set(prefix.startedRuns);
  for (const { item } of before) {
    if (item.runId != null && (item.type === "user_message" || item.type === "notification")) {
      startedRuns.add(item.runId);
    }
  }
  return {
    hasUserTurn: prefix.hasUserTurn || before.some(({ item }) => isThreadHistoryUserTurn(item)),
    hasHumanUserMessage:
      prefix.hasHumanUserMessage === true ||
      before.some(({ item }) => isThreadHistoryHumanUserMessage(item)),
    startedRuns,
  };
}
