import { ScheduledTaskError, type ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { DutyHolderJson } from "./DurableCodecs.ts";
import { physicalPath } from "./Filesystem.ts";
import { nativePid } from "./Reservation.ts";
import * as Receipts from "./Receipts.ts";

/** The scheduler owns the surrounding SQL write transaction. This check is
 * about a real explicit binding, never optional provenance or workspace health. */
export const assertScheduledTarget = Effect.fn("WorkspaceRetirement.assertScheduledTarget")(
  function* (
    sql: SqlClient.SqlClient,
    task: Pick<ScheduledTask, "id" | "workspaceStrategy" | "threadId">,
  ) {
    const paths =
      task.workspaceStrategy.type === "existing_worktree"
        ? [task.workspaceStrategy.worktreePath]
        : [];
    if (!paths.length && task.threadId === null) return;
    // Known absent capability is not a workspace health failure. Any presence
    // query error still fails this owning write transaction conservatively.
    if (!(yield* makeJonesTablePresence(sql)("jones_workspace_retirement_state"))) return;
    if (task.threadId !== null) {
      // A bound MCP task stores "root" even when its thread runs in a checkout.
      // Use the current projection in the writer transaction, never a cached shell.
      const retiring =
        yield* sql`SELECT 1 FROM jones_workspace_retirement_state WHERE state='retiring' LIMIT 1`;
      if (!retiring.length) return;
      const [thread] = yield* sql<{ path: string | null }>`
        SELECT CASE json_type(t.payload_json,'$.worktreePath')
          WHEN 'text' THEN json_extract(t.payload_json,'$.worktreePath')
          WHEN 'null' THEN p.workspace_root END AS path
        FROM orchestration_v2_projection_threads t
        LEFT JOIN projection_projects p ON p.project_id=t.project_id AND p.deleted_at IS NULL
        WHERE t.thread_id=${task.threadId} AND t.deleted_at IS NULL`;
      if (!thread?.path)
        return yield* new ScheduledTaskError({
          taskId: task.id,
          message: "Could not verify the scheduled task's checkout.",
          cause: new Receipts.RetirementError({ reason: "binding_changed", target: task.threadId }),
        });
      paths.push(thread.path);
    }
    yield* Receipts.assertWritable(sql, paths).pipe(
      Effect.mapError(
        (cause) =>
          new ScheduledTaskError({
            taskId: task.id,
            message:
              cause.reason === "retiring"
                ? "The scheduled task's checkout is retiring."
                : "Could not verify the scheduled task's checkout.",
            cause,
          }),
      ),
    );
  },
);

const encodeHolder = Schema.encodeEffect(DutyHolderJson);

// A timed gate can run and skip before markRunning. Its duty must outlive an
// edit or deletion of the schedule, including while the runner is draining.
export const makeScheduledGate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const store = yield* Receipts.Receipts.pipe(Effect.provide(Receipts.layer));
  const hasTable = makeJonesTablePresence(sql);
  const acquire = Effect.fn("WorkspaceRetirement.acquireScheduledGate")(
    function* (taskId: ScheduledTask["id"], folder: string) {
      if (!(yield* hasTable("jones_workspace_retirement_state"))) return null;
      const worktree = yield* Effect.tryPromise({
        try: () => physicalPath(folder),
        catch: (cause) =>
          new Receipts.RetirementError({ target: folder, reason: "binding_changed", cause }),
      });
      const id = yield* random.uuidV4();
      const kind = "scheduled-gate";
      const holder = yield* encodeHolder({ serverPid: nativePid, nonce: id, kind, owner: taskId });
      yield* store.claim({ id, worktree, kind, owner: taskId, holder });
      return { worktree, id };
    },
    (effect, taskId) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ScheduledTaskError({
              taskId,
              message: "Could not reserve the checkout for the gate script.",
              cause,
            }),
        ),
      ),
  );
  return <A, E>(
    taskId: ScheduledTask["id"],
    folder: string,
    run: (cwd: string) => Effect.Effect<A, E>,
  ) =>
    Effect.acquireUseRelease(
      acquire(taskId, folder),
      // Launch against the admitted path, never a second resolution of the alias.
      (claim) => run(claim?.worktree ?? folder),
      (claim) => (claim === null ? Effect.void : store.releaseClaim(claim.id).pipe(Effect.orDie)),
    );
});
