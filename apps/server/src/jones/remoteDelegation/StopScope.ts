import {
  CommandId,
  NodeId,
  type ProviderSessionId,
  type ProviderThreadId,
  type ProviderTurnId,
  RunAttemptId,
  RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ProviderRuntimeEvidenceCapture } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RunAttempt,
  OrchestrationV2StoredEvent,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import type { PendingOrchestrationEffectV2 } from "../../orchestration-v2/EffectOutbox.ts";
import { processLossCancellation } from "../orchestration/SteerRecovery.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import * as Schema from "effect/Schema";
import type { StopReason } from "./StopDebt.ts";

export class TaskStopProofError extends Schema.TaggedError<TaskStopProofError>()(
  "TaskStopProofError",
  {},
) {}

export interface TaskStopReceipt {
  readonly threadId: ThreadId;
  readonly commandId: CommandId;
}

export type TaskStopScope =
  | {
      readonly kind: "linked";
      readonly originalRunId: RunId;
      readonly verify: (
        projection: Pick<
          OrchestrationV2ThreadProjection,
          "thread" | "runs" | "messages" | "attempts"
        >,
      ) => Effect.Effect<boolean | { readonly startAttemptId: RunAttemptId }, TaskStopProofError>;
    }
  | {
      readonly kind: "local";
      readonly taskId: NodeId;
      readonly parentThreadId: ThreadId;
      readonly rootStop: TaskStopReceipt;
    };

export const TASK_OWNED_STOP_RECEIPT = "thread.task-owned.stop";

export const ScopedTaskStop = Context.Reference<TaskStopScope | undefined>(
  "jones/remoteDelegation/ScopedTaskStop",
  { defaultValue: () => undefined },
);

export const isTaskStopEffect = (type: string) =>
  type === "provider-turn.interrupt-owned" || type === "delegated-tasks.stop-owned";

export const capturedTurnEnded = (
  turn: OrchestrationV2ProviderTurn | undefined,
  attempt: OrchestrationV2RunAttempt | undefined,
) =>
  turn !== undefined &&
  turn.status !== "pending" &&
  turn.status !== "running" &&
  attempt !== undefined &&
  turn.providerThreadId === attempt.providerThreadId &&
  turn.runAttemptId === attempt.id &&
  attempt.providerSettlement != null &&
  attempt.providerSettlement.runAttemptId === attempt.id &&
  attempt.providerSettlement.providerTurnId === turn.id;

export const taskOwnedBackgroundStop = (
  receipt: TaskStopReceipt,
  target: {
    readonly providerThreadId: ProviderThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerTurnId: ProviderTurnId;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    readonly backgroundTaskId: string;
  },
): PendingOrchestrationEffectV2 => ({
  commandId: receipt.commandId,
  threadId: receipt.threadId,
  id: `effect:${receipt.commandId}:owned-background:${target.providerThreadId}:${encodeURIComponent(target.backgroundTaskId)}`,
  request: { type: "provider-turn.interrupt-owned", ...target },
});

const StartAwaitingStop = Schema.Struct({ runId: RunId, attemptId: RunAttemptId });
type StartAwaitingStop = typeof StartAwaitingStop.Type;
const encodePreStarts = Schema.encodeSync(Schema.fromJsonString(Schema.Array(StartAwaitingStop)));
const encodeRunIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(RunId)));
const encodeTaskIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(NodeId)));
const encodeAttemptIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(RunAttemptId)));

export interface TaskStopCommit {
  readonly preStart?: ReadonlyArray<StartAwaitingStop>;
  readonly attemptIds?: ReadonlyArray<RunAttemptId>;
  readonly backgroundAttemptIds?: ReadonlyArray<RunAttemptId>;
  readonly runIds: ReadonlyArray<RunId>;
  readonly remoteTaskIds?: ReadonlyArray<NodeId>;
  readonly rootCommandId: CommandId;
  readonly unconfirmed: boolean;
}

export type TaskStopProof =
  | "confirmed"
  | Extract<
      StopReason,
      | "missing_stop_row"
      | "unsettled_effects"
      | "lost_stop_effect"
      | "pending_background_shells"
      | "cursor_roster_unclosed"
      | "live_turn_pending"
      | "missing_terminal_settlement"
      | "unstopped_remote_subtask"
    >;

export const makeTaskStopStore = (sql: SqlClient.SqlClient) => {
  const present = makeJonesTablePresence(sql);
  const available = present("jones_task_owned_stops");
  const evidenceAvailable = present("jones_task_stop_provider_evidence");
  const unofferedAvailable = present("jones_task_stop_unoffered_prompts");
  // Local proof is narrower than promptDropped, which can also follow an
  // attempted send. Never use it to settle a background task or descendant.
  const unoffered = sql`
    attempt.status = 'interrupted' AND turn.status = 'interrupted'
    AND json_extract(attempt.payload_json, '$.providerSettlement') IS NULL
    AND json_extract(turn.payload_json, '$.promptDropped') = 1
    AND (attempt.provider_turn_id IS NULL OR attempt.provider_turn_id = turn.provider_turn_id)
    AND EXISTS (
      SELECT 1 FROM jones_task_stop_unoffered_prompts AS proof
      WHERE proof.provider_turn_id = turn.provider_turn_id
        AND proof.thread_id = attempt.thread_id AND proof.run_id = attempt.run_id
        AND proof.attempt_id = attempt.attempt_id AND proof.provider_thread_id = attempt.provider_thread_id
    )`;
  const scope = (threadId: ThreadId) => sql`
    FROM jones_task_owned_stops AS stop
    JOIN orchestration_command_receipts AS receipt ON receipt.command_id = stop.command_id
      AND receipt.aggregate_kind = 'thread' AND receipt.aggregate_id = stop.thread_id
      AND receipt.command_type = ${TASK_OWNED_STOP_RECEIPT}
      AND receipt.status = 'accepted' AND receipt.error IS NULL
    JOIN json_each(stop.run_ids_json) AS run
    WHERE stop.thread_id = ${threadId}`;
  /** The one proof that a Stop finished, or the first condition that leaves it open. */
  const proof = Effect.fnUntraced(function* (threadId: ThreadId, commandId: CommandId) {
    if (!(yield* available) || !(yield* evidenceAvailable)) return "missing_stop_row" as const;
    const localProof = (yield* unofferedAvailable) ? unoffered : sql`0`;
    // Process loss cancels a pending interrupt without decrementing the Stop's
    // counter. Only the sole remaining obligation can be this exact root
    // interrupt. A shell, another effect or an unconfirmed target still blocks.
    const recoveredInterrupt = sql`owned.unsettled_effects = 1 AND EXISTS (
        SELECT 1 FROM orchestration_v2_effect_outbox AS effect
        JOIN json_each(owned.attempt_ids_json) AS captured
        JOIN orchestration_v2_projection_run_attempts AS attempt
          ON attempt.thread_id = owned.thread_id AND attempt.attempt_id = captured.value
        JOIN orchestration_v2_projection_provider_turns AS turn
          ON turn.thread_id = attempt.thread_id AND turn.run_attempt_id = attempt.attempt_id
          AND turn.provider_thread_id = attempt.provider_thread_id
        WHERE effect.command_id = owned.command_id AND effect.thread_id = owned.thread_id
          AND effect.effect_type = 'provider-turn.interrupt-owned'
          AND effect.status = 'cancelled' AND effect.last_error = ${processLossCancellation}
          AND json_type(effect.payload_json, '$.backgroundTaskId') IS NULL
          AND json_extract(effect.payload_json, '$.runId') = attempt.run_id
          AND json_extract(effect.payload_json, '$.attemptId') = attempt.attempt_id
          AND json_extract(effect.payload_json, '$.providerThreadId') = turn.provider_thread_id
          AND json_extract(effect.payload_json, '$.providerTurnId') = turn.provider_turn_id
          AND (${localProof})
      )`;
    // Each branch is one open condition. Only a root row with none of them is confirmed.
    const rows = yield* sql<{ readonly proof: TaskStopProof }>`SELECT CASE
          WHEN EXISTS (
            SELECT 1 FROM jones_task_owned_stops AS owned
            WHERE owned.root_command_id = root.command_id AND owned.unsettled_effects > 0
              AND NOT (${recoveredInterrupt})
          ) THEN CASE WHEN EXISTS (
            SELECT 1 FROM jones_task_owned_stops AS owned
            JOIN orchestration_v2_effect_outbox AS effect ON effect.command_id = owned.command_id
              AND effect.thread_id = owned.thread_id
            WHERE owned.root_command_id = root.command_id AND owned.unsettled_effects > 0
              AND effect.effect_type IN ('provider-turn.interrupt-owned', 'delegated-tasks.stop-owned')
              AND effect.status IN ('pending', 'running')
          ) THEN 'unsettled_effects' ELSE 'lost_stop_effect' END
          WHEN EXISTS (
            SELECT 1
            FROM jones_task_owned_stops AS owned
            JOIN orchestration_v2_projection_provider_threads AS provider ON provider.thread_id = owned.thread_id
            JOIN json_each(json_array(
              json_extract(provider.payload_json, '$.pendingBackgroundTasks'),
              json_extract(provider.payload_json, '$.unconfirmedBackgroundTasks')
            )) AS roster
            JOIN json_each(roster.value) AS shell
            JOIN json_each(owned.background_attempt_ids_json) AS captured
            JOIN orchestration_v2_projection_run_attempts AS attempt ON attempt.attempt_id = captured.value
            WHERE owned.root_command_id = root.command_id
              AND (
                json_extract(shell.value, '$.attemptId') = attempt.attempt_id
                OR (json_extract(shell.value, '$.attemptId') IS NULL
                  AND json_extract(provider.payload_json, '$.driver') = 'cursor'
                  AND (json_extract(shell.value, '$.runId') = attempt.run_id
                    OR (json_extract(shell.value, '$.runId') IS NULL
                      AND attempt.provider_thread_id = provider.provider_thread_id)))
              )
          ) THEN 'pending_background_shells'
          WHEN EXISTS (
            SELECT 1
            FROM jones_task_owned_stops AS owned
            JOIN json_each(owned.background_attempt_ids_json) AS captured
            JOIN orchestration_v2_projection_provider_turns AS turn
              ON turn.thread_id = owned.thread_id AND turn.run_attempt_id = captured.value
            JOIN orchestration_v2_projection_provider_threads AS provider
              ON provider.provider_thread_id = turn.provider_thread_id
            WHERE owned.root_command_id = root.command_id
              AND json_extract(provider.payload_json, '$.driver') = 'cursor'
              AND NOT EXISTS (
                SELECT 1 FROM jones_task_stop_provider_evidence AS evidence
                WHERE evidence.attempt_id = captured.value
                  AND evidence.provider_thread_id = turn.provider_thread_id
                  AND evidence.shell_roster_closed = 1
              )
          ) THEN 'cursor_roster_unclosed'
          WHEN EXISTS (
            SELECT 1
            FROM jones_task_owned_stops AS owned
            JOIN json_each(owned.attempt_ids_json) AS captured
            WHERE owned.root_command_id = root.command_id AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_run_attempts AS attempt
              JOIN orchestration_v2_projection_provider_turns AS turn
                ON turn.thread_id = attempt.thread_id
                AND turn.provider_thread_id = attempt.provider_thread_id
                AND turn.run_attempt_id = attempt.attempt_id
              WHERE attempt.thread_id = owned.thread_id AND attempt.attempt_id = captured.value
                AND turn.status IN ('completed', 'interrupted', 'failed', 'cancelled')
                AND ((json_extract(attempt.payload_json, '$.providerSettlement.runAttemptId') = attempt.attempt_id
                      AND json_extract(attempt.payload_json, '$.providerSettlement.providerTurnId') = turn.provider_turn_id)
                     OR (${localProof})
                     OR (attempt.status = 'superseded'
                      AND attempt.provider_turn_id = turn.provider_turn_id
                      AND EXISTS (
                        SELECT 1 FROM jones_task_stop_provider_evidence AS evidence
                        WHERE evidence.attempt_id = attempt.attempt_id
                          AND evidence.provider_thread_id = attempt.provider_thread_id
                          AND evidence.historical_terminal_id = turn.provider_turn_id)))
            )
          ) THEN CASE WHEN EXISTS (
            SELECT 1 FROM jones_task_owned_stops AS owned
            JOIN json_each(owned.attempt_ids_json) AS captured
            JOIN orchestration_v2_projection_run_attempts AS attempt
              ON attempt.thread_id = owned.thread_id AND attempt.attempt_id = captured.value
            LEFT JOIN orchestration_v2_projection_provider_turns AS turn
              ON turn.thread_id = attempt.thread_id AND turn.run_attempt_id = attempt.attempt_id
            WHERE owned.root_command_id = root.command_id
              AND (attempt.status IN ('pending', 'running') OR turn.status IN ('pending', 'running'))
          ) THEN 'live_turn_pending' ELSE 'missing_terminal_settlement' END
          WHEN EXISTS (
            SELECT 1
            FROM jones_task_owned_stops AS owned
            JOIN json_each(owned.remote_task_ids_json) AS captured
            WHERE owned.root_command_id = root.command_id AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_subagents AS task
              WHERE task.thread_id = owned.thread_id AND task.subagent_id = captured.value
                AND task.origin = 'app_owned'
                AND json_type(task.payload_json, '$.result') = 'text'
                AND (
                  json_extract(task.payload_json, '$.remoteChild.stoppedThere') = 1
                  OR (json_extract(task.payload_json, '$.remoteChild') IS NULL AND EXISTS (
                    SELECT 1 FROM jones_remote_delegation_intents AS intent
                    WHERE intent.task_id = task.subagent_id
                      AND json_extract(intent.envelope_json, '$.request.parentThreadId') = task.thread_id
                      AND (intent.status IN ('stopped', 'denied')
                        OR (intent.status = 'pending' AND intent.launch_started = 0))
                  ))
                )
            )
          ) THEN 'unstopped_remote_subtask'
          ELSE 'confirmed' END AS proof
        FROM jones_task_owned_stops AS root
        WHERE root.command_id = ${commandId} AND root.thread_id = ${threadId}
          AND root.root_command_id = root.command_id`;
    return rows.length === 1 ? rows[0]!.proof : "missing_stop_row";
  });
  return {
    recordUnoffered: Effect.fnUntraced(function* (
      threadId: ThreadId,
      runId: RunId,
      attemptId: RunAttemptId,
      turnId: ProviderTurnId,
    ) {
      if (!(yield* unofferedAvailable)) return;
      yield* sql`INSERT INTO jones_task_stop_unoffered_prompts
          (provider_turn_id, thread_id, run_id, attempt_id, provider_thread_id)
        SELECT turn.provider_turn_id, attempt.thread_id, attempt.run_id, attempt.attempt_id, attempt.provider_thread_id
        FROM orchestration_v2_projection_run_attempts AS attempt
        JOIN orchestration_v2_projection_provider_turns AS turn
          ON turn.thread_id = attempt.thread_id
          AND turn.run_attempt_id = attempt.attempt_id AND turn.provider_thread_id = attempt.provider_thread_id
        WHERE attempt.thread_id = ${threadId} AND attempt.run_id = ${runId}
          AND attempt.attempt_id = ${attemptId} AND turn.provider_turn_id = ${turnId}
          AND (attempt.provider_turn_id IS NULL OR attempt.provider_turn_id = turn.provider_turn_id)
          AND attempt.status = 'interrupted' AND turn.status = 'interrupted'
          AND json_extract(attempt.payload_json, '$.providerSettlement') IS NULL
          AND json_extract(turn.payload_json, '$.promptDropped') = 1
          AND EXISTS (
            SELECT 1 FROM jones_task_owned_stops AS stop JOIN json_each(stop.attempt_ids_json) AS captured
            WHERE stop.thread_id = attempt.thread_id AND captured.value = attempt.attempt_id
          )
        ON CONFLICT (provider_turn_id) DO NOTHING`;
    }),
    wasNeverOffered: Effect.fn("TaskStop.wasNeverOffered")(
      function* (
        threadId: ThreadId,
        turn: OrchestrationV2ProviderTurn,
        attempt: OrchestrationV2RunAttempt,
      ) {
        if (
          !turn.promptDropped ||
          turn.status !== "interrupted" ||
          attempt.status !== "interrupted" ||
          (attempt.providerTurnId !== null && attempt.providerTurnId !== turn.id) ||
          turn.runAttemptId !== attempt.id ||
          turn.providerThreadId !== attempt.providerThreadId ||
          !(yield* unofferedAvailable)
        )
          return false;
        const proof = yield* sql`SELECT 1 FROM orchestration_v2_projection_run_attempts AS attempt
        JOIN orchestration_v2_projection_provider_turns AS turn
          ON turn.thread_id = attempt.thread_id
          AND turn.run_attempt_id = attempt.attempt_id AND turn.provider_thread_id = attempt.provider_thread_id
        WHERE attempt.thread_id = ${threadId} AND attempt.run_id = ${attempt.runId}
          AND attempt.attempt_id = ${attempt.id} AND turn.provider_turn_id = ${turn.id}
          AND attempt.provider_thread_id = ${turn.providerThreadId} AND ${unoffered}`;
        return proof.length > 0;
      },
      Effect.orElseSucceed(() => false),
    ),
    recordHistoricalTerminal: Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
      source: Extract<ProviderAdapterEvent, { type: "provider_turn.updated" }>,
    ) {
      if (
        event.type !== "provider-turn.updated" ||
        (source.evidenceKind !== "provider_result" && source.evidenceKind !== "attributed_abort") ||
        !(yield* evidenceAvailable)
      )
        return;
      const turn = event.payload;
      const shellRosterClosed =
        source.driver === "cursor" && source.backgroundShellRosterQuiescent === true;
      yield* sql`INSERT INTO jones_task_stop_provider_evidence
        (attempt_id, provider_thread_id, historical_terminal_id, shell_roster_closed)
        VALUES (${turn.runAttemptId}, ${turn.providerThreadId}, ${turn.id}, ${Number(shellRosterClosed)})
        ON CONFLICT (attempt_id, provider_thread_id)
        DO UPDATE SET historical_terminal_id = excluded.historical_terminal_id,
          shell_roster_closed = max(shell_roster_closed, excluded.shell_roster_closed)`;
    }),
    recordClosedShellRoster: Effect.fnUntraced(function* (
      attemptId: RunAttemptId | undefined,
      storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
      sessionEvidence?: ProviderRuntimeEvidenceCapture,
    ) {
      if (attemptId === undefined) return;
      const roster = storedEvents.find(
        ({ event }) => event.type === "provider-thread.updated",
      )?.event;
      if (roster?.type !== "provider-thread.updated" || roster.payload.driver !== "cursor") return;
      if (
        sessionEvidence !== undefined &&
        (roster.threadId !== sessionEvidence.threadId ||
          roster.payload.id !== sessionEvidence.providerThreadId ||
          roster.payload.providerSessionId !== sessionEvidence.providerSessionId ||
          roster.payload.pendingBackgroundTasks?.some((shell) => shell.attemptId === attemptId) ||
          roster.payload.unconfirmedBackgroundTasks?.some((shell) => shell.attemptId === attemptId))
      )
        return;
      if (!(yield* evidenceAvailable)) return;
      yield* sql`INSERT INTO jones_task_stop_provider_evidence
        (attempt_id, provider_thread_id, shell_roster_closed)
        SELECT attempt_id, provider_thread_id, 1
        FROM orchestration_v2_projection_run_attempts
        WHERE attempt_id = ${attemptId}
          AND provider_thread_id = ${roster.payload.id} AND thread_id = ${roster.threadId}
        ON CONFLICT (attempt_id, provider_thread_id) DO UPDATE SET shell_roster_closed = 1`;
    }),
    captureLateShellStops: Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
      if (event.type !== "provider-thread.updated" || event.payload.driver !== "cursor") return [];
      const { id, providerSessionId, pendingBackgroundTasks } = event.payload;
      if (
        providerSessionId === null ||
        !pendingBackgroundTasks?.length ||
        !(yield* evidenceAvailable)
      )
        return [];
      const following: PendingOrchestrationEffectV2[] = [];
      for (const shell of pendingBackgroundTasks) {
        if (shell.attemptId === undefined || shell.runId === undefined) continue;
        const owners = yield* sql<{
          readonly command_id: CommandId;
          readonly run_id: RunId;
          readonly attempt_id: RunAttemptId;
          readonly provider_turn_id: ProviderTurnId;
        }>`
          SELECT stop.command_id, attempt.run_id, attempt.attempt_id, turn.provider_turn_id
          FROM jones_task_owned_stops AS stop
          JOIN orchestration_command_receipts AS receipt ON receipt.command_id = stop.command_id
            AND receipt.aggregate_kind = 'thread' AND receipt.aggregate_id = stop.thread_id
            AND receipt.command_type = ${TASK_OWNED_STOP_RECEIPT}
            AND receipt.status = 'accepted' AND receipt.error IS NULL
          JOIN json_each(stop.background_attempt_ids_json) AS captured
          JOIN orchestration_v2_projection_run_attempts AS attempt
            ON attempt.attempt_id = captured.value AND attempt.thread_id = stop.thread_id
          JOIN orchestration_v2_projection_provider_turns AS turn
            ON turn.provider_turn_id = attempt.provider_turn_id AND turn.run_attempt_id = attempt.attempt_id
            AND turn.thread_id = attempt.thread_id AND turn.provider_thread_id = attempt.provider_thread_id
          WHERE stop.thread_id = ${event.threadId} AND attempt.provider_thread_id = ${id}
            AND attempt.attempt_id = ${shell.attemptId} AND attempt.run_id = ${shell.runId}`;
        for (const owner of owners) {
          const effect = taskOwnedBackgroundStop(
            { commandId: owner.command_id, threadId: event.threadId },
            {
              providerThreadId: id,
              providerSessionId,
              providerTurnId: owner.provider_turn_id,
              runId: owner.run_id,
              attemptId: owner.attempt_id,
              backgroundTaskId: shell.taskId,
            },
          );
          if (following.some((entry) => entry.id === effect.id)) continue;
          const reserved =
            yield* sql`UPDATE jones_task_owned_stops SET unsettled_effects = unsettled_effects + 1
            WHERE command_id = ${owner.command_id} AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_effect_outbox WHERE effect_id = ${effect.id}
            ) RETURNING command_id`;
          if (reserved.length > 0) following.push(effect);
        }
      }
      return following;
    }),
    record: Effect.fnUntraced(function* (
      input: TaskStopCommit & { commandId: CommandId; threadId: ThreadId; effectCount: number },
    ) {
      // The command writer reads claims before cancelling the start rows, in the same
      // transaction. A claimed start without a turn ID may already have reached the provider.
      const claimed = input.preStart?.length
        ? yield* sql<{ readonly attempt_id: RunAttemptId }>`
            SELECT DISTINCT json_extract(captured.value, '$.attemptId') AS attempt_id
            FROM json_each(${encodePreStarts(input.preStart)}) AS captured
            JOIN orchestration_v2_projection_run_attempts AS attempt
              ON attempt.thread_id = ${input.threadId}
              AND attempt.attempt_id = json_extract(captured.value, '$.attemptId')
            JOIN orchestration_v2_effect_outbox AS effect
              ON effect.thread_id = ${input.threadId}
              AND COALESCE(json_extract(effect.payload_json, '$.runId'),
                json_extract(effect.payload_json, '$.request.runId')) = json_extract(captured.value, '$.runId')
            WHERE effect.effect_type IN ('provider-turn.start', 'provider-turn.restart')
              AND effect.attempt_count > 0
              AND (
                (effect.effect_type = 'provider-turn.start' AND attempt.attempt_ordinal = 1)
                OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_run_attempts AS previous
                  WHERE previous.run_id = attempt.run_id
                    AND previous.attempt_ordinal = attempt.attempt_ordinal - 1
                    AND previous.attempt_id = json_extract(effect.payload_json, '$.interruptedAttemptId')
                )
              )`
        : [];
      const attempts = new Set(input.attemptIds);
      for (const row of claimed) attempts.add(row.attempt_id);
      yield* sql`INSERT INTO jones_task_owned_stops
        (command_id, thread_id, root_command_id, run_ids_json, remote_task_ids_json,
          unsettled_effects, attempt_ids_json, background_attempt_ids_json)
        VALUES (${input.commandId}, ${input.threadId}, ${input.rootCommandId},
          ${encodeRunIds(input.runIds)}, ${encodeTaskIds(input.remoteTaskIds ?? [])},
          ${input.effectCount + Number(input.unconfirmed)}, ${encodeAttemptIds([...attempts])},
          ${encodeAttemptIds(input.backgroundAttemptIds ?? [])})`;
    }),
    hasRun: Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId | null) {
      if (runId === null || !(yield* available)) return false;
      const rows = yield* sql`SELECT 1 ${scope(threadId)} AND run.value = ${runId} LIMIT 1`;
      return rows.length > 0;
    }),
    readRunsAfter: Effect.fnUntraced(function* (threadId: ThreadId, afterReceiptRowId: number) {
      if (!(yield* available)) return [];
      return yield* sql<{ readonly run_id: RunId }>`SELECT DISTINCT run.value AS run_id
        ${scope(threadId)} AND receipt.rowid > ${afterReceiptRowId}`;
    }),
    // This runs inside the outbox settlement transaction after its conditional lease update.
    confirmEffect: (commandId: CommandId) =>
      sql`UPDATE jones_task_owned_stops SET unsettled_effects = unsettled_effects - 1
        WHERE command_id = ${commandId} AND unsettled_effects > 0`,
    proof,
    confirmed: (threadId: ThreadId, commandId: CommandId) =>
      proof(threadId, commandId).pipe(Effect.map((state) => state === "confirmed")),
  };
};

/** An automatic failover owns its exact accepter and the user message that started the next run. */
export function stopFailoverEdges(sql: SqlClient.SqlClient, threadId?: Statement.Fragment) {
  return sql`
      SELECT step.thread_id AS threadId, step.origin_run_id AS originRunId, run.run_id AS runId
      FROM jones_codex_failover_steps AS step
      JOIN orchestration_command_receipts AS accepted ON accepted.command_id = step.continue_command_id
        AND accepted.aggregate_kind = 'thread' AND accepted.aggregate_id = step.thread_id
        AND accepted.command_type = 'message.dispatch' AND accepted.status = 'accepted' AND accepted.error IS NULL
      JOIN orchestration_v2_projection_messages AS message ON message.thread_id = step.thread_id
        AND message.message_id = step.continue_message_id AND message.role = 'user'
      JOIN orchestration_v2_projection_runs AS run ON run.thread_id = message.thread_id AND run.run_id = message.run_id
        AND (json_extract(run.payload_json, '$.userMessageId') = message.message_id
          OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_run_attempts AS initial
            WHERE initial.thread_id = run.thread_id AND initial.run_id = run.run_id
              AND json_extract(initial.payload_json, '$.attemptOrdinal') = 1
              AND json_extract(initial.payload_json, '$.rootNodeId') = json_extract(message.payload_json, '$.nodeId')
          ))
      WHERE step.status IN ('switched', 'continued')
        ${threadId === undefined ? sql`` : sql`AND step.thread_id = ${threadId}`}
  `;
}

export const readStopFailoverContinuations = Effect.fn(
  "RemoteDelegation.readStopFailoverContinuations",
)(function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
  if (!(yield* makeJonesTablePresence(sql)("jones_codex_failover_steps"))) return [];
  return yield* sql<{ readonly originRunId: RunId; readonly runId: RunId }>`
    SELECT originRunId, runId FROM (${stopFailoverEdges(sql, sql`${threadId}`)})
  `;
});

// The first local run predates the explicit task tag used by subsequent sends.
export function localTaskForRun(sql: SqlClient.SqlClient, run: Statement.Fragment) {
  return sql`COALESCE(json_extract(${run}.payload_json, '$.delegatedTaskId'), (
    SELECT json_extract(birth.payload_json, '$.forkedFrom.nodeId')
    FROM orchestration_events AS birth
    JOIN orchestration_command_receipts AS accepted ON accepted.command_id = birth.command_id
      AND accepted.aggregate_kind = 'thread' AND accepted.command_type = 'delegated_task.request'
      AND accepted.aggregate_id = json_extract(birth.payload_json, '$.lineage.parentThreadId')
      AND accepted.status = 'accepted' AND accepted.error IS NULL AND accepted.result_sequence >= birth.sequence
    JOIN orchestration_v2_projection_messages AS initial ON initial.thread_id = birth.stream_id
      AND initial.run_id = ${run}.run_id AND initial.role = 'user'
      AND initial.message_id =
        'message:delegated-task:' || substr(${run}.thread_id, length('thread:delegated-task:') + 1)
    WHERE birth.stream_id = ${run}.thread_id
      AND birth.aggregate_kind = 'thread' AND birth.application_event_version = 2
      AND birth.event_type = 'thread.created'
      AND json_extract(birth.payload_json, '$.lineage.relationshipToParent') = 'subagent'
      AND json_extract(birth.payload_json, '$.forkedFrom.type') = 'node'
      AND substr(${run}.thread_id, 1, length('thread:delegated-task:')) = 'thread:delegated-task:'
      AND json_extract(birth.payload_json, '$.forkedFrom.nodeId') =
        'node:delegated-task:' || substr(${run}.thread_id, length('thread:delegated-task:') + 1)
      AND json_extract(${run}.payload_json, '$.ordinal') = 1
  ))`;
}

/** Task node IDs encode the accepted command key. Decode percent escapes as UTF-8 bytes. */
export function taskAdmittedBefore(
  sql: SqlClient.SqlClient,
  task: Statement.Fragment,
  cutoff: Statement.Fragment,
) {
  return sql`(EXISTS (
    SELECT 1 FROM orchestration_events AS birth
    WHERE birth.stream_id = ${task}.thread_id AND birth.aggregate_kind = 'thread'
      AND birth.application_event_version = 2 AND birth.event_type = 'subagent.updated'
      AND birth.sequence <= ${cutoff} AND json_extract(birth.payload_json, '$.id') = ${task}.subagent_id
  ) OR EXISTS (
    WITH RECURSIVE parts(remaining, bytes) AS (
      SELECT substr(${task}.subagent_id, length('node:delegated-task:') + 1), ''
      WHERE substr(${task}.subagent_id, 1, length('node:delegated-task:')) = 'node:delegated-task:'
      UNION ALL
      SELECT substr(remaining, CASE WHEN substr(remaining, 1, 1) = '%' THEN 4 ELSE 2 END),
        bytes || CASE WHEN substr(remaining, 1, 1) = '%' THEN substr(remaining, 2, 2)
          ELSE hex(substr(remaining, 1, 1)) END
      FROM parts WHERE remaining <> ''
    )
    SELECT 1 FROM parts
    JOIN orchestration_command_receipts AS admitted
      ON admitted.command_id = CAST(unhex(parts.bytes) AS TEXT)
    WHERE parts.remaining = '' AND admitted.aggregate_kind = 'thread'
      AND admitted.status = 'accepted' AND admitted.error IS NULL
      AND admitted.result_sequence <= ${cutoff}
      AND ((admitted.aggregate_id = ${task}.thread_id
          AND admitted.command_type IN ('delegated_task.request', 'delegated_task.remote.request'))
        OR (admitted.aggregate_id = ${task}.child_thread_id AND admitted.command_type = 'message.dispatch'))
  ))`;
}

export function readLocalTaskStopRuns(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  taskId: NodeId,
) {
  return sql<{ readonly run_id: RunId }>`
    SELECT run.run_id FROM orchestration_v2_projection_runs AS run
    WHERE run.thread_id = ${threadId} AND ${localTaskForRun(sql, sql`run`)} = ${taskId}`;
}

function taskBirthCommandId(taskId: NodeId) {
  const prefix = "node:delegated-task:";
  if (!taskId.startsWith(prefix)) return null;
  try {
    const commandId = CommandId.make(decodeURIComponent(taskId.slice(prefix.length)));
    return derive.delegatedTaskNode({ commandId }) === taskId ? commandId : null;
  } catch {
    return null;
  }
}

/** A retained update proves presence. Exact birth receipts also prove presence after pruning. */
export function readTaskStopBirthOrder(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  root: TaskStopReceipt,
  tasks: ReadonlyArray<Pick<OrchestrationV2Subagent, "id" | "childThreadId">>,
) {
  const taskBindings = tasks.map((task) => ({
    taskId: task.id,
    commandId: taskBirthCommandId(task.id),
    childThreadId: task.childThreadId,
  }));
  return sql<{ readonly task_id: NodeId; readonly birth_order: "before" | "after" | "unknown" }>`
    WITH cutoff AS (
      SELECT result_sequence FROM orchestration_command_receipts
      WHERE command_id = ${root.commandId} AND aggregate_kind = 'thread'
        AND aggregate_id = ${root.threadId} AND command_type = ${TASK_OWNED_STOP_RECEIPT}
        AND status = 'accepted' AND error IS NULL
    ), seen_before AS (
      SELECT DISTINCT json_extract(birth.payload_json, '$.id') AS task_id
      FROM cutoff
      JOIN orchestration_events AS birth ON birth.stream_id = ${threadId}
        AND birth.aggregate_kind = 'thread' AND birth.application_event_version = 2
        AND birth.event_type = 'subagent.updated' AND birth.sequence <= cutoff.result_sequence
        AND json_extract(birth.payload_json, '$.origin') = 'app_owned'
    )
    SELECT json_extract(task.value, '$.taskId') AS task_id,
      CASE
        WHEN seen_before.task_id IS NOT NULL THEN 'before'
        WHEN admitted.result_sequence <= cutoff.result_sequence THEN 'before'
        WHEN admitted.result_sequence > cutoff.result_sequence THEN 'after'
        ELSE 'unknown'
      END AS birth_order
    FROM json_each(${JSON.stringify(taskBindings)}) AS task
    LEFT JOIN cutoff ON 1 = 1
    LEFT JOIN seen_before ON seen_before.task_id = json_extract(task.value, '$.taskId')
    LEFT JOIN orchestration_command_receipts AS admitted
      ON admitted.command_id = json_extract(task.value, '$.commandId')
      AND admitted.aggregate_kind = 'thread' AND admitted.status = 'accepted' AND admitted.error IS NULL
      AND (
        (admitted.aggregate_id = ${threadId}
          AND admitted.command_type IN ('delegated_task.request', 'delegated_task.remote.request'))
        OR (admitted.aggregate_id = json_extract(task.value, '$.childThreadId')
          AND admitted.command_type = 'message.dispatch')
      )`;
}
