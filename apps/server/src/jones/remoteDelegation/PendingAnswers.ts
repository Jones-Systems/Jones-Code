import {
  EnvironmentId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";

// Persist only the data needed to bind the already-started run. Recovery cannot resend the answer.
const Row = Schema.Struct({
  parentThreadId: ThreadId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  runId: RunId,
  requestId: RuntimeRequestId,
  message: Schema.String,
  queued: Schema.Literals([0, 1]),
  candidates: Schema.fromJsonString(Schema.Array(NodeId)),
});
const decodeRow = Schema.decodeUnknownEffect(Row);
const encodeCandidates = Schema.encodeSync(Row.fields.candidates);
export type PendingAnswer = typeof Row.Type;

export const makePendingAnswers = (sql: SqlClient.SqlClient) => {
  const present = makeJonesTablePresence(sql)("jones_pending_remote_answers");
  return {
    save: (answer: PendingAnswer) =>
      sql`INSERT INTO jones_pending_remote_answers
      (parent_thread_id, environment_id, remote_thread_id, remote_run_id, request_id, message, queued, candidate_ids)
      VALUES (${answer.parentThreadId}, ${answer.environmentId}, ${answer.threadId}, ${answer.runId},
        ${answer.requestId}, ${answer.message}, ${answer.queued}, ${encodeCandidates(answer.candidates)})
      ON CONFLICT DO NOTHING`,
    remove: (
      answer: Pick<PendingAnswer, "parentThreadId" | "environmentId" | "threadId" | "runId">,
    ) =>
      sql`DELETE FROM jones_pending_remote_answers WHERE parent_thread_id = ${answer.parentThreadId}
      AND environment_id = ${answer.environmentId} AND remote_thread_id = ${answer.threadId}
      AND remote_run_id = ${answer.runId}`,
    list: Effect.gen(function* () {
      if (!(yield* present)) return [];
      const rows =
        yield* sql`SELECT parent_thread_id AS parentThreadId, environment_id AS environmentId,
        remote_thread_id AS threadId, remote_run_id AS runId, request_id AS requestId, message, queued,
        candidate_ids AS candidates FROM jones_pending_remote_answers`;
      const answers: Array<PendingAnswer> = [];
      // One unreadable row must not hide the other answers. It stays stored for diagnosis.
      for (const row of rows)
        yield* decodeRow(row).pipe(
          Effect.map((answer) => answers.push(answer)),
          Effect.catch(() =>
            Effect.logWarning("Skipped an unreadable pending remote answer", {
              parentThreadId: row.parentThreadId,
              remoteRunId: row.runId,
            }),
          ),
        );
      return answers;
    }),
  };
};
