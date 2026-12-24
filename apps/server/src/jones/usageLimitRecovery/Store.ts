import {
  type CommandId,
  type IsoDateTime,
  type NodeId,
  type ProjectId,
  type ProviderSessionId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunAttemptId,
  type RunId,
  type ThreadId,
  RunId as RunIdSchema,
} from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  makeJonesTablePresence,
  type JonesTablePresence,
} from "../persistence/JonesTablePresence.ts";

type RecoveryTime = IsoDateTime | DateTime.Utc;
const encodeRunIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(RunIdSchema)));

interface Origin {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
}

interface Decision extends Origin {
  readonly generation: number;
  readonly at: RecoveryTime;
}

interface RecordFailure extends Origin {
  readonly rootNodeId: NodeId;
  readonly evidenceId: string;
  readonly providerInstanceId?: ProviderInstanceId | null;
  readonly providerSessionId?: ProviderSessionId | null;
  readonly providerThreadId?: ProviderThreadId | null;
  readonly providerTurnId?: ProviderTurnId | null;
  readonly nativeThreadId?: string | null;
  readonly driverKind?: ProviderDriverKind | null;
  readonly model?: string | null;
  readonly projectId?: ProjectId;
  readonly worktreePath?: string | null;
  readonly branch?: string | null;
  readonly failureCode?: string | null;
  readonly observedAt: RecoveryTime;
  readonly resetAt: RecoveryTime | null;
  readonly resetProvenance?: string | null;
  readonly initialReason?: string;
  readonly stoppedAt?: RecoveryTime | null;
}

type OpenState = "held" | "waiting_reset" | "admitted" | "continuing";
type ClosedState = "resolved" | "cancelled" | "superseded";

interface RecoveryRow extends Origin {
  readonly rootNodeId: NodeId;
  readonly evidenceId: string;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly providerSessionId: ProviderSessionId | null;
  readonly providerThreadId: ProviderThreadId | null;
  readonly providerTurnId: ProviderTurnId | null;
  readonly nativeThreadId: string | null;
  readonly driverKind: ProviderDriverKind | null;
  readonly model: string | null;
  readonly projectId: ProjectId | null;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly failureCode: string | null;
  readonly observedAt: IsoDateTime;
  readonly resetAt: IsoDateTime | null;
  readonly resetProvenance: string | null;
  readonly resetEvidenceId: string | null;
  readonly resetObservedAt: IsoDateTime;
  readonly state: OpenState | ClosedState;
  readonly reason: string | null;
  readonly generation: number;
  readonly nextEligibleAt: IsoDateTime | null;
  readonly successorRunId: RunId | null;
  readonly commandId: CommandId | null;
  readonly admittedAt: IsoDateTime | null;
  readonly admittedGeneration: number | null;
  readonly successorAttemptId: RunAttemptId | null;
  readonly successorEvidenceId: string | null;
  readonly dispositionEvidenceId: string | null;
  readonly stoppedAt: IsoDateTime | null;
  readonly updatedAt: IsoDateTime;
}

function utcText(value: RecoveryTime): IsoDateTime | null {
  if (typeof value !== "string") return DateTime.formatIso(value);
  if (!/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? DateTime.formatIso(DateTime.makeUnsafe(millis)) : null;
}

export function makeUsageLimitRecoveryStore(
  sql: SqlClient.SqlClient,
  tables: JonesTablePresence = makeJonesTablePresence(sql),
) {
  const available = tables("jones_usage_limit_recoveries");
  const open = sql`state IN ('held', 'waiting_reset', 'admitted', 'continuing')`;
  const unadmitted = sql`successor_run_id IS NULL AND state IN ('held', 'waiting_reset')`;
  const originExists = sql`EXISTS (
    SELECT 1 FROM orchestration_v2_projection_run_attempts AS source
    JOIN orchestration_v2_projection_runs AS run ON run.run_id = source.run_id
      AND run.thread_id = source.thread_id
    WHERE source.attempt_id = recovery.attempt_id AND source.run_id = recovery.run_id
      AND source.thread_id = recovery.thread_id AND source.root_node_id = recovery.root_node_id
  )`;
  const select = sql`
    SELECT thread_id AS "threadId", run_id AS "runId", attempt_id AS "attemptId",
      root_node_id AS "rootNodeId", evidence_id AS "evidenceId",
      provider_instance_id AS "providerInstanceId", provider_session_id AS "providerSessionId",
      provider_thread_id AS "providerThreadId", provider_turn_id AS "providerTurnId",
      native_thread_id AS "nativeThreadId", driver_kind AS "driverKind", model,
      project_id AS "projectId", worktree_path AS "worktreePath", branch,
      failure_code AS "failureCode", observed_at AS "observedAt", reset_at AS "resetAt",
      reset_provenance AS "resetProvenance", reset_evidence_id AS "resetEvidenceId",
      reset_observed_at AS "resetObservedAt", state, reason, generation,
      next_eligible_at AS "nextEligibleAt", successor_run_id AS "successorRunId",
      command_id AS "commandId", admitted_at AS "admittedAt", admitted_generation AS "admittedGeneration",
      successor_attempt_id AS "successorAttemptId", successor_evidence_id AS "successorEvidenceId",
      disposition_evidence_id AS "dispositionEvidenceId", stopped_at AS "stoppedAt",
      updated_at AS "updatedAt"
    FROM jones_usage_limit_recoveries AS recovery`;
  const matches = (input: Decision) => sql`
    thread_id = ${input.threadId} AND run_id = ${input.runId}
      AND attempt_id = ${input.attemptId} AND generation = ${input.generation}`;

  // Uses the caller's SqlClient transaction so failure, receipt and recovery can commit together.
  const recordFailure = Effect.fn("UsageLimitRecoveryStore.recordFailure")(function* (
    input: RecordFailure,
  ) {
    const observedAt = utcText(input.observedAt);
    if (observedAt === null || !(yield* available)) return false;
    const resetAt = input.resetAt === null ? null : utcText(input.resetAt);
    const stoppedAt = input.stoppedAt == null ? null : utcText(input.stoppedAt);
    const resetReason =
      resetAt === null
        ? "unknown_reset"
        : resetAt <= observedAt
          ? "stale_reset"
          : (input.initialReason ?? "awaiting_metadata");
    const rows = yield* sql`
      INSERT INTO jones_usage_limit_recoveries (
        thread_id, run_id, attempt_id, root_node_id, evidence_id, provider_instance_id,
        provider_session_id, provider_thread_id, provider_turn_id, native_thread_id, driver_kind,
        model, project_id, worktree_path, branch, failure_code, observed_at, reset_at, reset_provenance, reset_evidence_id,
        reset_observed_at, state, reason,
        generation, stopped_at, updated_at
      )
      SELECT source.thread_id, source.run_id, source.attempt_id, source.root_node_id,
        ${input.evidenceId}, ${input.providerInstanceId ?? null}, ${input.providerSessionId ?? null},
        ${input.providerThreadId ?? null}, ${input.providerTurnId ?? null}, ${input.nativeThreadId ?? null},
        ${input.driverKind ?? null}, ${input.model ?? null}, ${input.projectId ?? null},
        ${input.worktreePath ?? null}, ${input.branch ?? null}, ${input.failureCode ?? null},
        ${observedAt}, ${resetAt}, ${input.resetProvenance ?? null},
        ${input.resetAt === null ? null : input.evidenceId}, ${observedAt}, 'held',
        ${stoppedAt === null ? resetReason : "stopped"}, 1, ${stoppedAt}, ${observedAt}
      FROM orchestration_v2_projection_run_attempts AS source
      JOIN orchestration_v2_projection_runs AS run ON run.run_id = source.run_id
        AND run.thread_id = source.thread_id
      WHERE source.attempt_id = ${input.attemptId} AND source.run_id = ${input.runId}
        AND source.thread_id = ${input.threadId} AND source.root_node_id = ${input.rootNodeId}
      ON CONFLICT (thread_id, run_id, attempt_id) DO NOTHING
      RETURNING attempt_id`;
    return rows.length > 0;
  });

  const getOpenForThread = Effect.fn("UsageLimitRecoveryStore.getOpenForThread")(function* (
    threadId: ThreadId,
  ) {
    if (!(yield* available)) return null;
    const rows = yield* sql<RecoveryRow>`
      ${select} WHERE recovery.thread_id = ${threadId} AND ${open} AND ${originExists}
      ORDER BY observed_at DESC, run_id, attempt_id LIMIT 1`;
    return rows[0] ?? null;
  });

  /** A later failure opens its own row beside an older one, so a thread can have several. */
  const listOpenForThread = Effect.fn("UsageLimitRecoveryStore.listOpenForThread")(function* (
    threadId: ThreadId,
  ) {
    if (!(yield* available)) return [];
    return yield* sql<RecoveryRow>`
      ${select} WHERE recovery.thread_id = ${threadId} AND ${open} AND ${originExists}
      ORDER BY observed_at DESC, run_id, attempt_id`;
  });

  const listOpenThreads = Effect.fn("UsageLimitRecoveryStore.listOpenThreads")(function* () {
    if (!(yield* available)) return [];
    const rows = yield* sql<{ readonly threadId: ThreadId }>`
      SELECT DISTINCT thread_id AS "threadId" FROM jones_usage_limit_recoveries
      WHERE ${open} ORDER BY thread_id`;
    return rows.map((row) => row.threadId);
  });

  const getForRun = Effect.fn("UsageLimitRecoveryStore.getForRun")(function* (
    threadId: ThreadId,
    runId: RunId,
    attemptId?: RunAttemptId,
  ) {
    if (!(yield* available)) return null;
    const rows = yield* sql<RecoveryRow>`
      ${select} WHERE recovery.thread_id = ${threadId} AND recovery.run_id = ${runId}
        ${attemptId === undefined ? sql`` : sql`AND recovery.attempt_id = ${attemptId}`}
        AND ${originExists}
      ORDER BY observed_at DESC, attempt_id LIMIT 1`;
    return rows[0] ?? null;
  });

  const getForSuccessor = Effect.fn("UsageLimitRecoveryStore.getForSuccessor")(function* (
    threadId: ThreadId,
    successorRunId: RunId,
  ) {
    if (!(yield* available)) return null;
    const rows = yield* sql<RecoveryRow>`
      ${select} WHERE recovery.thread_id = ${threadId} AND recovery.successor_run_id = ${successorRunId}
        AND ${originExists}`;
    return rows[0] ?? null;
  });

  const listUnadmitted = Effect.fn("UsageLimitRecoveryStore.listUnadmitted")(function* () {
    if (!(yield* available)) return [];
    return yield* sql<RecoveryRow>`
      ${select} WHERE ${unadmitted} AND ${originExists}
      ORDER BY next_eligible_at, observed_at, thread_id, run_id, attempt_id`;
  });

  const listAdmitted = Effect.fn("UsageLimitRecoveryStore.listAdmitted")(function* () {
    if (!(yield* available)) return [];
    return yield* sql<RecoveryRow>`
      ${select} WHERE successor_run_id IS NOT NULL AND ${open} AND ${originExists}
      ORDER BY thread_id, observed_at DESC, run_id, attempt_id`;
  });

  const observeReset = Effect.fn("UsageLimitRecoveryStore.observeReset")(function* (
    input: Decision & {
      readonly observedAt: RecoveryTime;
      readonly evidenceId: string;
      readonly resetAt: RecoveryTime | null;
      readonly resetProvenance: string;
    },
  ) {
    const at = utcText(input.at);
    const observedAt = utcText(input.observedAt);
    const resetAt = input.resetAt === null ? null : utcText(input.resetAt);
    if (at === null || observedAt === null || observedAt > at || !(yield* available)) return false;
    const changed = sql`(reset_at IS NOT ${resetAt} OR reset_provenance IS NOT ${input.resetProvenance})`;
    const rows = yield* sql`
      UPDATE jones_usage_limit_recoveries SET reset_at = ${resetAt},
        reset_provenance = ${input.resetProvenance}, reset_evidence_id = ${input.evidenceId},
        reset_observed_at = ${observedAt},
        state = CASE WHEN ${changed} THEN 'held' ELSE state END,
        next_eligible_at = CASE WHEN ${changed} THEN NULL ELSE next_eligible_at END,
        reason = CASE
          WHEN NOT ${changed} THEN reason
          WHEN state = 'held' AND reason NOT IN ('awaiting_metadata', 'unknown_reset', 'stale_reset') THEN reason
          WHEN ${resetAt} IS NULL THEN 'unknown_reset'
          WHEN ${resetAt} <= observed_at THEN 'stale_reset'
          ELSE 'awaiting_metadata'
        END,
        generation = generation + ${changed}, updated_at = ${at}
      WHERE ${matches(input)} AND ${unadmitted} AND reset_observed_at < ${observedAt}
      RETURNING attempt_id`;
    return rows.length > 0;
  });

  const hold = Effect.fn("UsageLimitRecoveryStore.hold")(function* (
    input: Decision & { readonly reason: string },
  ) {
    const at = utcText(input.at);
    if (at === null || input.reason === "stopped" || !(yield* available)) return false;
    const rows = yield* sql`
      UPDATE jones_usage_limit_recoveries SET state = 'held', reason = ${input.reason},
        next_eligible_at = NULL, generation = generation + 1, updated_at = ${at}
      WHERE ${matches(input)} AND ${open} AND reason IS NOT 'stopped'
        AND (state <> 'held' OR reason IS NOT ${input.reason})
      RETURNING attempt_id`;
    return rows.length > 0;
  });

  const arm = Effect.fn("UsageLimitRecoveryStore.arm")(function* (
    input: Decision & {
      readonly nextEligibleAt: RecoveryTime;
      readonly explicit?: boolean;
      /** The server's retry time for a continuation the provider refused without a later reset. */
      readonly refusedRetry?: boolean;
    },
  ) {
    const at = utcText(input.at);
    const nextEligibleAt = utcText(input.nextEligibleAt);
    if (at === null || nextEligibleAt === null || !(yield* available)) return false;
    const due =
      input.refusedRetry === true
        ? sql`${nextEligibleAt} > observed_at`
        : sql`reset_at > observed_at AND reset_at <= ${nextEligibleAt}`;
    const rows = yield* sql`
      UPDATE jones_usage_limit_recoveries SET state = 'waiting_reset', reason = NULL,
        next_eligible_at = ${nextEligibleAt}, generation = generation + 1, updated_at = ${at},
        stopped_at = NULL
      WHERE ${matches(input)} AND ${unadmitted} AND (reason IS NOT 'stopped' OR ${input.explicit === true ? 1 : 0} = 1)
        AND ${due}
        AND (state <> 'waiting_reset' OR next_eligible_at IS NOT ${nextEligibleAt})
      RETURNING attempt_id`;
    return rows.length > 0;
  });

  // Call inside the command transaction that commits this exact successor and its start intent.
  const admit = Effect.fn("UsageLimitRecoveryStore.admit")(function* (
    input: Decision & {
      readonly successorRunId: RunId;
      readonly commandId: CommandId;
      readonly allowEarlyAdmission?: boolean;
      readonly allowStoppedManual?: boolean;
    },
  ) {
    const at = utcText(input.at);
    if (at === null || input.successorRunId === input.runId || !(yield* available)) return false;
    const stoppedManual = sql`(reason = 'stopped' AND ${input.allowStoppedManual === true ? 1 : 0} = 1)`;
    const rows = yield* sql`
      UPDATE jones_usage_limit_recoveries SET state = 'admitted', reason = NULL,
        next_eligible_at = NULL, successor_run_id = ${input.successorRunId},
        command_id = ${input.commandId}, admitted_at = ${at}, admitted_generation = generation,
        stopped_at = NULL, updated_at = ${at}
      WHERE ${matches(input)} AND ${unadmitted}
        AND (reason IS NOT 'stopped' OR ${stoppedManual})
        AND (${input.allowEarlyAdmission === true ? 1 : 0} = 1 OR next_eligible_at <= ${at} OR ${stoppedManual})
        AND NOT EXISTS (
          SELECT 1 FROM jones_usage_limit_recoveries WHERE successor_run_id = ${input.successorRunId}
        )
        AND NOT EXISTS (
          SELECT 1 FROM jones_usage_limit_recoveries WHERE command_id = ${input.commandId}
        )
      RETURNING attempt_id`;
    return rows.length > 0;
  });

  const stopThread = Effect.fn("UsageLimitRecoveryStore.stopThread")(function* (
    threadId: ThreadId,
    time: RecoveryTime,
    scope?: ReadonlyArray<RunId>,
  ) {
    const at = utcText(time);
    if (at === null || !(yield* available)) return false;
    const scopedIds = scope === undefined ? undefined : encodeRunIds(scope);
    const rows = yield* sql`
      UPDATE jones_usage_limit_recoveries SET state = 'held', reason = 'stopped',
        next_eligible_at = NULL, generation = generation + 1, stopped_at = ${at}, updated_at = ${at}
      WHERE thread_id = ${threadId} AND ${open} AND reason IS NOT 'stopped'
        ${
          scopedIds === undefined
            ? sql``
            : sql`AND (
          run_id IN (SELECT value FROM json_each(${scopedIds})) OR
          successor_run_id IN (SELECT value FROM json_each(${scopedIds}))
        )`
        }
      RETURNING attempt_id`;
    return rows.length > 0;
  });

  const observeSuccessor = Effect.fn("UsageLimitRecoveryStore.observeSuccessor")(function* (
    input: Decision & {
      readonly successorRunId: RunId;
      readonly successorAttemptId: RunAttemptId;
      readonly evidenceId: string;
    },
  ) {
    const at = utcText(input.at);
    if (at === null || !(yield* available)) return false;
    const rows = yield* sql`
      UPDATE jones_usage_limit_recoveries SET state = 'continuing', reason = NULL,
        successor_attempt_id = ${input.successorAttemptId}, successor_evidence_id = ${input.evidenceId},
        updated_at = ${at}
      WHERE ${matches(input)} AND state IN ('admitted', 'held') AND reason IS NOT 'stopped'
        AND successor_run_id = ${input.successorRunId}
        AND (successor_attempt_id IS NULL OR successor_attempt_id = ${input.successorAttemptId})
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_run_attempts AS successor
          WHERE successor.attempt_id = ${input.successorAttemptId} AND successor.run_id = ${input.successorRunId}
            AND successor.thread_id = ${input.threadId}
        )
      RETURNING attempt_id`;
    return rows.length > 0;
  });

  const resolve = Effect.fn("UsageLimitRecoveryStore.resolve")(function* (
    input: Decision & { readonly evidenceId: string } & (
        | { readonly state: "resolved"; readonly successorRunId: RunId }
        | { readonly state: "cancelled" | "superseded"; readonly reason: string }
      ),
  ) {
    const at = utcText(input.at);
    if (at === null || !(yield* available)) return false;
    const finish = input.state === "resolved";
    const rows = yield* sql`
      UPDATE jones_usage_limit_recoveries SET state = ${input.state},
        reason = ${finish ? null : input.reason}, disposition_evidence_id = ${input.evidenceId},
        next_eligible_at = NULL, updated_at = ${at}
      WHERE ${matches(input)} AND ${open}
        ${finish ? sql`AND state = 'continuing' AND successor_run_id = ${input.successorRunId}` : sql``}
      RETURNING attempt_id`;
    return rows.length > 0;
  });

  return {
    recordFailure,
    getOpenForThread,
    listOpenForThread,
    listOpenThreads,
    getForRun,
    getForSuccessor,
    listUnadmitted,
    listAdmitted,
    observeReset,
    hold,
    arm,
    admit,
    stopThread,
    observeSuccessor,
    resolve,
  };
}
