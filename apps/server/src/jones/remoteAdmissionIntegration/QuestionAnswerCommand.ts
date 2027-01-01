import { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import type { RecordedStoredLifecycleEvent } from "../../orchestration-v2/RecordedTypes.ts";
import * as Schema from "effect/Schema";
import {
  CommandId,
  RunId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";

const prefix = "command:linked-question-answer:";

export interface QuestionAnswerBinding {
  readonly admissionId: string;
  readonly bindingDigest: string;
  readonly threadId: ThreadId;
  readonly requestId: string;
}

export const LinkedQuestionAnswerCommand = Context.Reference<QuestionAnswerBinding | undefined>(
  "t3/jones/remoteAdmissionIntegration/LinkedQuestionAnswerCommand",
  { defaultValue: () => undefined },
);

export const isQuestionAnswerCommandId = (id: CommandId) => id.startsWith(prefix);
export const questionAnswerCommandId = (binding: QuestionAnswerBinding) =>
  CommandId.make(`${prefix}${binding.admissionId}:${binding.bindingDigest}`);

export interface LiveAnswerResponse {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
}

export const LiveAnswerDeliverySource = Context.Reference<LiveAnswerResponse | undefined>(
  "t3/jones/remoteAdmissionIntegration/LiveAnswerDeliverySource",
  { defaultValue: () => undefined },
);

export const answerDeliveryFailureCommandId = (original: CommandId) =>
  CommandId.make(`${original}:delivery-failed`);

export const linkedAnswerCommandOwner = Effect.fnUntraced(function* (input: {
  readonly commandId: CommandId;
  readonly commandType: string;
  readonly threadId: ThreadId;
}): Effect.fn.Return<
  { readonly requestId: string; readonly binding?: QuestionAnswerBinding } | undefined
> {
  if (input.commandType === "runtime-request.respond") {
    const binding = yield* LinkedQuestionAnswerCommand;
    if (
      binding !== undefined &&
      binding.threadId === input.threadId &&
      questionAnswerCommandId(binding) === input.commandId
    )
      return { requestId: binding.requestId, binding };
  }
  if (input.commandType === "runtime-request.delivery.fail") {
    const source = yield* LiveAnswerDeliverySource;
    if (
      source !== undefined &&
      source.threadId === input.threadId &&
      answerDeliveryFailureCommandId(source.commandId) === input.commandId
    )
      return { requestId: source.requestId };
  }
  return undefined;
});

const StartedAnswer = Schema.fromJsonString(
  Schema.Struct({
    runId: RunId,
    status: OrchestrationV2RunStatus,
    message: Schema.String,
  }),
);
const readStarted = Schema.decodeUnknownEffect(StartedAnswer);
const encodeStarted = Schema.encodeSync(StartedAnswer);

export const startedAnswer = (storedEvents: ReadonlyArray<RecordedStoredLifecycleEvent>) => {
  const events = storedEvents.map(({ event }) => event);
  const run = events.find((event) => event.type === "run.created")?.payload;
  const message = events
    .filter((event) => event.type === "message.updated")
    .find(({ payload }) => payload.id === run?.userMessageId)?.payload;
  if (run === undefined || message === undefined) return undefined;
  return { runId: run.id, status: run.status, message: message.text };
};

export const makeQuestionAnswerStore = (sql: SqlClient.SqlClient) => {
  const present = makeJonesTablePresence(sql)("jones_remote_admission_question_answers");
  const receipt = Effect.fn("RemoteAdmissionQuestionAnswers.receipt")(function* (
    binding: QuestionAnswerBinding,
  ) {
    if (!(yield* present)) return undefined;
    const [row] = yield* sql<{ result_sequence: number; started_json?: string | null }>`
        SELECT * FROM jones_remote_admission_question_answers
        WHERE admission_id = ${binding.admissionId} AND binding_digest = ${binding.bindingDigest}
          AND thread_id = ${binding.threadId} AND request_id = ${binding.requestId}`;
    return row;
  });
  return {
    // Written only for a newly accepted answer, in the command receipt's transaction.
    record: (
      binding: QuestionAnswerBinding,
      sequence: number,
      started?: typeof StartedAnswer.Type,
    ) =>
      sql`INSERT INTO jones_remote_admission_question_answers
        (admission_id, binding_digest, thread_id, request_id, result_sequence, started_json)
        VALUES (${binding.admissionId}, ${binding.bindingDigest}, ${binding.threadId},
          ${binding.requestId}, ${sequence}, ${started === undefined ? null : encodeStarted(started)})`.pipe(
        Effect.asVoid,
      ),
    sequence: (binding: QuestionAnswerBinding) =>
      receipt(binding).pipe(Effect.map((row) => row?.result_sequence)),
    response: Effect.fn("RemoteAdmissionQuestionAnswers.response")(function* (
      binding: QuestionAnswerBinding,
    ) {
      const row = yield* receipt(binding);
      if (row === undefined) return undefined;
      return {
        sequence: row.result_sequence,
        ...(row.started_json == null ? {} : { started: yield* readStarted(row.started_json) }),
      };
    }),
    prune: Effect.fn("RemoteAdmissionQuestionAnswers.prune")(function* (
      ids: ReadonlyArray<string>,
    ) {
      if (yield* present)
        yield* sql`DELETE FROM jones_remote_admission_question_answers WHERE admission_id IN ${sql.in(ids)}`;
    }),
  };
};
