import type {
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { V2CodexErrorInfo, V2TurnStatus } from "effect-codex-app-server/schema";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { classifyCodexFailoverFailure } from "../provider/codex/CodexFailoverFailure.ts";
import { codexFailoverContraryInfo } from "./CodexFailoverNativeEvidence.ts";
import * as GoalRestart from "./CodexGoalRestart.ts";

export interface CodexFailoverEvidenceInput {
  readonly providerTurnId: ProviderTurnId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  /** Terminal occurrence time in ISO 8601 format, supplied by the caller. */
  readonly occurredAt: string;
  readonly status: V2TurnStatus | "cancelled";
  readonly evidenceKind?: "provider_result" | "attributed_abort" | "local_failure" | undefined;
  readonly rawErrorInfo?: V2CodexErrorInfo | null | undefined;
  readonly capacityExhausted: boolean;
  /** The native goal this turn was working on, saved for restart if a usage limit ended the turn. */
  readonly goal?: {
    readonly nativeThreadId: string;
    readonly revision: GoalRestart.CodexGoalRevision;
  };
}

export class CodexFailoverEvidence extends Context.Service<
  CodexFailoverEvidence,
  {
    readonly record: (
      input: CodexFailoverEvidenceInput,
    ) => Effect.Effect<void | "goal_unavailable">;
    readonly goals?: Omit<GoalRestart.CodexGoalRestartStore, "save">;
  }
>()("t3/jones/codexFailover/CodexFailoverEvidence") {}

/** Record native evidence before terminal normalization discards HTTP status. */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tablePresent = makeJonesTablePresence(sql);
  const goalRestarts = GoalRestart.makeStore(sql);

  const record = Effect.fn("CodexFailoverEvidence.record")(
    function* (input: CodexFailoverEvidenceInput) {
      if (input.status !== "failed" || input.evidenceKind === "local_failure") return;
      const disposition =
        classifyCodexFailoverFailure(input.rawErrorInfo) ??
        (input.capacityExhausted && !codexFailoverContraryInfo(input.rawErrorInfo)
          ? "unavailable"
          : null);
      if (disposition === null) return;

      const persist = (goal: CodexFailoverEvidenceInput["goal"]) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              if (!(yield* tablePresent("jones_codex_failover_evidence"))) return;
              // Both lookups use upstream primary keys. The provider turn projection
              // may not exist yet when a native terminal beats event ingestion.
              const runs = yield* sql`SELECT 1 FROM orchestration_v2_projection_runs
                WHERE run_id = ${input.runId} AND thread_id = ${input.threadId}
                  AND provider_thread_id = ${input.providerThreadId}
                  AND provider_instance_id = ${input.providerInstanceId}`;
              if (runs.length === 0) return;
              const attempts = yield* sql`SELECT 1 FROM orchestration_v2_projection_run_attempts
                WHERE attempt_id = ${input.attemptId} AND run_id = ${input.runId}
                  AND thread_id = ${input.threadId}
                  AND provider_thread_id = ${input.providerThreadId}
                  AND provider_instance_id = ${input.providerInstanceId}`;
              if (attempts.length === 0) return;

              const inserted = yield* sql`INSERT INTO jones_codex_failover_evidence
                (provider_turn_id, thread_id, run_id, attempt_id, provider_thread_id,
                  provider_instance_id, disposition, occurred_at)
                VALUES (${input.providerTurnId}, ${input.threadId}, ${input.runId}, ${input.attemptId},
                  ${input.providerThreadId}, ${input.providerInstanceId}, ${disposition}, ${input.occurredAt})
                ON CONFLICT(provider_turn_id) DO NOTHING RETURNING provider_turn_id`;
              // Replayed evidence must neither replace an existing claim nor resurrect a settled goal.
              if (inserted.length === 0) return false;
              if (disposition === "usage_limit" && goal !== undefined)
                yield* goalRestarts.save({
                  nativeThreadId: goal.nativeThreadId,
                  threadId: input.threadId,
                  providerTurnId: input.providerTurnId,
                  runId: input.runId,
                  goal: goal.revision,
                });
              return true;
            }),
          )
          .pipe(Effect.retry({ times: 2, schedule: Schedule.spaced("100 millis") }));
      // Keep the normal write atomic. If restart storage stays broken, commit the evidence
      // alone before publishing the terminal, and warn the user in the affected turn.
      return yield* persist(input.goal).pipe(
        Effect.asVoid,
        Effect.catch((error) =>
          disposition === "usage_limit" && input.goal !== undefined
            ? persist(undefined).pipe(
                Effect.map((inserted) => (inserted ? ("goal_unavailable" as const) : undefined)),
              )
            : Effect.fail(error),
        ),
      );
    },
    (effect, input) =>
      effect.pipe(
        // Catch outside the transaction so failed writes roll back before terminal
        // processing resumes. Do not log native payloads or SQL error text.
        Effect.catchCause(() =>
          Effect.logWarning("Codex failover evidence was not recorded").pipe(
            Effect.annotateLogs({
              providerTurnId: input.providerTurnId.slice(0, 128),
              runId: input.runId.slice(0, 128),
              attemptId: input.attemptId.slice(0, 128),
            }),
          ),
        ),
      ),
  );

  return { record, goals: goalRestarts };
});

export const layer = Layer.effect(CodexFailoverEvidence, make);
