/**
 * Restarts the goal Codex stopped at a usage limit, once Jones continues that exact run. An
 * ordinary Codex turn never reactivates a stopped goal, so the restart is tied to one goal at the
 * exact revision the limited turn's own Codex process reported, and to the account the automatic
 * move chose. It stays saved until that goal's state is known, and any change cancels it.
 */
import type { OrchestrationV2ProviderGoal } from "@t3tools/contracts/orchestrationV2";
import type { ProviderTurnId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";

import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";

const GoalRevision = Schema.Struct({
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  objective: Schema.String,
  tokenBudget: Schema.NullOr(Schema.Number),
  status: Schema.String,
});
export type CodexGoalRevision = typeof GoalRevision.Type;
type NativeGoal = NonNullable<CodexSchema.V2ThreadGoalGetResponse["goal"]>;

const revisions = new WeakMap<OrchestrationV2ProviderGoal, CodexGoalRevision>();
export const revisionOf = (goal: NativeGoal): CodexGoalRevision => ({
  createdAt: goal.createdAt,
  updatedAt: goal.updatedAt,
  objective: goal.objective,
  tokenBudget: goal.tokenBudget ?? null,
  status: goal.status,
});
/** Keeps Codex's own identity and revision beside the projected goal, which has neither. */
export const withRevision = <Goal extends OrchestrationV2ProviderGoal>(
  goal: Goal,
  native: NativeGoal,
): Goal => {
  revisions.set(goal, revisionOf(native));
  return goal;
};

/** The revision behind a projected goal. */
export const revisionBehind = (goal: OrchestrationV2ProviderGoal | null | undefined) =>
  goal == null ? undefined : revisions.get(goal);

const sameGoal = (left: CodexGoalRevision, right: CodexGoalRevision) =>
  left.createdAt === right.createdAt &&
  left.objective === right.objective &&
  left.tokenBudget === right.tokenBudget;
/** Whether Codex still has the goal exactly as the limit left it. */
export const isStillLimited = (saved: CodexGoalRevision, current: CodexGoalRevision) =>
  sameGoal(saved, current) &&
  saved.status === "usageLimited" &&
  current.status === "usageLimited" &&
  current.updatedAt === saved.updatedAt;

/** Goals a usage limit stopped during the turn that is ending, by native thread. */
export const makeLimitedGoals = () => {
  const stopped = new Map<string, OrchestrationV2ProviderGoal>();
  // The limit's own update can follow the failed turn. Only the first update from the same Codex
  // process is that one.
  const awaited = new Map<
    string,
    { readonly providerTurnId: ProviderTurnId; readonly producer: object }
  >();
  return {
    turnStarted: (nativeThreadId: string) => {
      stopped.delete(nativeThreadId);
      awaited.delete(nativeThreadId);
    },
    /** The failed turn whose limit this update reports, if it is still missing. */
    takeAwaited: (nativeThreadId: string, producer: object) => {
      const turn = awaited.get(nativeThreadId);
      awaited.delete(nativeThreadId);
      return turn?.producer === producer ? turn.providerTurnId : undefined;
    },
    observe: (
      nativeThreadId: string,
      previous: OrchestrationV2ProviderGoal | null | undefined,
      goal: OrchestrationV2ProviderGoal | null,
    ) => {
      awaited.delete(nativeThreadId);
      const limited = revisionBehind(stopped.get(nativeThreadId));
      const current = revisionBehind(goal);
      const active = revisionBehind(previous);
      if (
        goal?.status === "usage_limited" &&
        previous?.status === "active" &&
        active !== undefined &&
        current !== undefined &&
        sameGoal(active, current)
      )
        stopped.set(nativeThreadId, goal);
      // A later revision is somebody's change, not the limit.
      else if (limited === undefined || current === undefined || !isStillLimited(limited, current))
        stopped.delete(nativeThreadId);
    },
    /**
     * The goal this failed turn was working on. A goal that had already stopped is not. While it
     * still reads active, the limit's own revision is not known yet.
     */
    atFailure: (
      nativeThreadId: string,
      goal: OrchestrationV2ProviderGoal | null | undefined,
      turn: { readonly providerTurnId: ProviderTurnId; readonly producer: object },
    ) => {
      if (goal?.status === "active") awaited.set(nativeThreadId, turn);
      return revisionBehind(goal?.status === "active" ? goal : stopped.get(nativeThreadId));
    },
  };
};

export interface CodexGoalRestartTurn {
  readonly nativeThreadId: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly modelSelection: Pick<ModelSelection, "instanceId">;
  readonly restartContinuationOfRunId?: RunId | undefined;
}

const encodeRevision = Schema.encodeSync(Schema.fromJsonString(GoalRevision));
const decodeRevision = Schema.decodeUnknownEffect(Schema.fromJsonString(GoalRevision));

export type CodexGoalRestartStore = ReturnType<typeof makeStore>;
export const makeStore = (sql: SqlClient.SqlClient) => {
  const present = makeJonesTablePresence(sql)("jones_codex_goal_restarts");
  const stamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  /** Runs inside the transaction that records the usage-limit evidence. */
  const save = Effect.fnUntraced(function* (input: {
    readonly nativeThreadId: string;
    readonly threadId: ThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly runId: RunId;
    readonly goal: CodexGoalRevision;
  }) {
    if (!(yield* present)) return;
    yield* sql`INSERT INTO jones_codex_goal_restarts
      (native_thread_id, thread_id, provider_turn_id, run_id, goal_json, updated_at)
      VALUES (${input.nativeThreadId}, ${input.threadId}, ${input.providerTurnId}, ${input.runId},
        ${encodeRevision(input.goal)}, ${yield* stamp})
      ON CONFLICT(native_thread_id) DO UPDATE SET thread_id = excluded.thread_id,
        provider_turn_id = excluded.provider_turn_id, run_id = excluded.run_id,
        continue_run_id = NULL, continue_instance_id = NULL, goal_json = excluded.goal_json, updated_at = excluded.updated_at
      WHERE excluded.provider_turn_id <> jones_codex_goal_restarts.provider_turn_id
        AND json_extract(excluded.goal_json, '$.updatedAt') >= json_extract(jones_codex_goal_restarts.goal_json, '$.updatedAt')
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS incoming
          JOIN orchestration_v2_projection_runs AS prior ON prior.run_id = jones_codex_goal_restarts.run_id
          WHERE incoming.run_id = excluded.run_id AND incoming.thread_id = prior.thread_id
            AND incoming.ordinal > prior.ordinal
        )`;
  });

  /** Removes only the restart this run holds. A newer limit saves its own, and that one stays. */
  const settle = Effect.fnUntraced(function* (nativeThreadId: string, continueRunId: string) {
    if (!(yield* present)) return;
    yield* sql`DELETE FROM jones_codex_goal_restarts
      WHERE native_thread_id = ${nativeThreadId} AND continue_run_id = ${continueRunId}`;
  });

  const read = Effect.fnUntraced(function* (nativeThreadId: string) {
    if (!(yield* present)) return undefined;
    const [row] = yield* sql<{
      readonly thread_id: string;
      readonly provider_turn_id: string;
      readonly run_id: string;
      readonly continue_run_id: string | null;
      readonly continue_instance_id: string | null;
      readonly goal_json: string;
    }>`SELECT thread_id, provider_turn_id, run_id, continue_run_id, continue_instance_id, goal_json
      FROM jones_codex_goal_restarts WHERE native_thread_id = ${nativeThreadId}`;
    return row;
  });

  // Validation can yield to a newer limit or another claimant. Never transfer that row.
  const unchanged = (row: NonNullable<Effect.Success<ReturnType<typeof read>>>) => sql`
    thread_id = ${row.thread_id} AND provider_turn_id = ${row.provider_turn_id}
    AND run_id = ${row.run_id} AND goal_json = ${row.goal_json}
    AND continue_run_id IS ${row.continue_run_id}
    AND continue_instance_id IS ${row.continue_instance_id}`;

  /** The owner's Stop ends the restart with the run it stopped. */
  const stopped = (threadId: ThreadId, runId: string) =>
    sql`SELECT 1 FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} AND run_id = ${runId}
        AND type = 'run_interrupt_request' LIMIT 1`.pipe(Effect.map((rows) => rows.length > 0));

  /** Codex can report the limit after the failed turn, which gives the goal its exact revision. */
  const limitReported = Effect.fnUntraced(function* (
    nativeThreadId: string,
    providerTurnId: ProviderTurnId,
    goal: CodexGoalRevision,
  ) {
    const row = yield* read(nativeThreadId);
    if (row?.provider_turn_id !== providerTurnId || row.continue_run_id !== null) return;
    const saved = yield* decodeRevision(row.goal_json);
    if (saved.status !== "active" || goal.status !== "usageLimited" || !sameGoal(saved, goal))
      return;
    yield* sql`UPDATE jones_codex_goal_restarts SET goal_json = ${encodeRevision(goal)},
      updated_at = ${yield* stamp} WHERE native_thread_id = ${nativeThreadId} AND ${unchanged(row)}`;
  });

  /**
   * The goal this turn may restart. Only saved records prove it: Jones itself continued the run
   * whose recorded usage limit stopped the goal, on the account it chose. While that restart is
   * open, a later turn may finish it on the same account; a person picking another one may not.
   */
  const claim = Effect.fnUntraced(function* (turn: CodexGoalRestartTurn) {
    const row = yield* read(turn.nativeThreadId);
    if (row === undefined || row.thread_id !== turn.threadId) return undefined;
    if (row.continue_run_id !== null && (yield* stopped(turn.threadId, row.continue_run_id))) {
      yield* settle(turn.nativeThreadId, row.continue_run_id);
      return undefined;
    }
    const account = turn.modelSelection.instanceId;
    if (row.continue_run_id === null || row.continue_instance_id !== account) {
      const runs = [turn.runId, turn.restartContinuationOfRunId ?? turn.runId];
      // The limited run is continued first. Its continuation can then be moved on again.
      const source = row.continue_run_id ?? row.run_id;
      const continues = yield* sql`SELECT 1 FROM orchestration_v2_projection_runs AS run
        WHERE run.run_id IN ${sql.in(runs)} AND run.thread_id = ${turn.threadId}
          AND ((json_extract(run.payload_json, '$.usageLimitContinuationOfRunId') = ${source}
              AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs AS limited
                WHERE limited.run_id = ${source}
                  AND json_extract(limited.payload_json, '$.modelSelection.instanceId') = ${account}))
            OR EXISTS (SELECT 1 FROM jones_codex_failover_steps AS step
              WHERE step.continue_message_id = json_extract(run.payload_json, '$.userMessageId')
                AND step.thread_id = run.thread_id AND step.status <> 'abandoned'
                AND step.origin_run_id = ${source}
                AND step.target_instance_id = ${account})) LIMIT 1`;
      if (continues.length === 0) return undefined;
    }
    const [claimed] = yield* sql<{
      readonly goal_json: string;
    }>`UPDATE jones_codex_goal_restarts SET continue_run_id = ${turn.runId},
      continue_instance_id = ${account}, updated_at = ${yield* stamp}
      WHERE native_thread_id = ${turn.nativeThreadId} AND ${unchanged(row)}
      RETURNING goal_json`;
    return claimed === undefined ? undefined : yield* decodeRevision(claimed.goal_json);
  });

  // Without its saved state a goal stays stopped, and the caller says so; the turn must not fail.
  const quiet =
    <Args extends ReadonlyArray<unknown>, A, E>(
      operation: (...args: Args) => Effect.Effect<A, E>,
    ) =>
    (...args: Args) =>
      operation(...args).pipe(
        Effect.retry({ times: 3, schedule: Schedule.exponential("50 millis") }),
        Effect.catchCause((cause) =>
          Effect.logWarning("Codex goal restart state is unavailable", { cause }).pipe(
            Effect.as("unavailable" as const),
          ),
        ),
      );
  return {
    save,
    settle: quiet(settle),
    limitReported: quiet(limitReported),
    claim: quiet(claim),
  };
};

/**
 * Continue the failed turn once. If the goal cannot be verified yet, keep its
 * restart open and retry only the goal activation while this turn is running.
 */
export const restartLimitedGoal = Effect.fn("CodexGoalRestart.restartLimitedGoal")(function* <
  Context,
  StartError,
  ActivationError,
>(input: {
  readonly turn: CodexGoalRestartTurn;
  readonly goals: Pick<CodexGoalRestartStore, "claim" | "settle">;
  readonly scope: Scope.Scope;
  readonly startTurn: Effect.Effect<unknown, StartError>;
  readonly activate: (restart: {
    readonly start: Effect.Effect<unknown, StartError>;
    readonly admit: Effect.Effect<boolean>;
  }) => Effect.Effect<void, ActivationError>;
  readonly activating: () => boolean;
  readonly current: () => OrchestrationV2ProviderGoal | null | undefined;
  readonly read: Effect.Effect<NativeGoal | null | "unsupported" | "unknown">;
  readonly publish: (goal: NativeGoal | null, unchanged: boolean) => Effect.Effect<void>;
  readonly ownContext: Effect.Effect<Context | undefined>;
  readonly saysStopped: (context: Context, message: string) => Effect.Effect<void>;
}) {
  const { turn, goals, ownContext, saysStopped, scope, startTurn } = input;
  let started = false;
  let settled = false;
  // Nothing may run between the goal's read and its update, so the saved state comes first.
  const admit = Effect.gen(function* () {
    const saved = yield* goals.claim(turn);
    if (saved === "unavailable") {
      const context = yield* ownContext;
      if (context !== undefined)
        yield* saysStopped(
          context,
          "The usage limit stopped this goal, and Jones Code could not save its restart. It keeps trying while this turn runs. If the goal stays stopped, send /goal resume to continue it.",
        );
      return false;
    }
    if (saved === undefined) {
      settled = true;
      return false;
    }
    const known = input.current();
    const goal = yield* input.read;
    if (goal === "unsupported" || goal === "unknown") {
      settled = goal === "unsupported";
      return false;
    }
    // Codex can report a change while it answers the read. That report is the newer one.
    const reported = input.current();
    const latest = revisionBehind(reported);
    if (
      goal != null &&
      isStillLimited(saved, revisionOf(goal)) &&
      (reported === known || (latest !== undefined && isStillLimited(saved, latest)))
    ) {
      settled = true;
      return true;
    }
    yield* input.publish(goal, reported === known);
    const context = yield* ownContext;
    // Without a running turn to say so in, the restart stays open for the next one.
    if (context === undefined) return false;
    settled = true;
    if (input.current()?.status === "usage_limited")
      yield* saysStopped(
        context,
        "The usage limit stopped this goal. Jones Code could not confirm that it is unchanged since then, so it did not restart it. Send /goal resume to continue it.",
      );
    return false;
  });
  const attempt = (start: Effect.Effect<unknown, StartError>) =>
    input
      .activate({
        start: start.pipe(Effect.tap(() => Effect.sync(() => void (started = true)))),
        admit,
      })
      .pipe(
        // The turn runs whether or not the goal could be set active.
        Effect.catchIf(
          () => started,
          (cause) => {
            settled = false;
            return Effect.logWarning("Codex goal restart is still pending", { cause });
          },
        ),
        Effect.tap(() => (settled ? goals.settle(turn.nativeThreadId, turn.runId) : Effect.void)),
      );
  yield* attempt(startTurn);
  const pending = Effect.gen(function* () {
    return !settled && (yield* ownContext) !== undefined;
  });
  yield* pending.pipe(
    Effect.flatMap((open) => (open && !input.activating() ? attempt(Effect.void) : Effect.void)),
    Effect.andThen(pending),
    Effect.repeat({
      while: (open) => open,
      schedule: Schedule.spaced("5 seconds"),
    }),
    Effect.delay("1 second"),
    Effect.ignore,
    Effect.forkIn(scope),
  );
});
