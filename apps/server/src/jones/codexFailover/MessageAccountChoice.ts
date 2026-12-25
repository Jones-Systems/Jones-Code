/**
 * Whether a person picked the account of a waiting message, or the message only inherited its
 * thread's. Stored by message, so it survives edits, promotion to a steer and return to the queue.
 * No row means unknown (an older client or server); such a message keeps the account it shows.
 */
import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { RecordedLifecycleEvent } from "../../orchestration-v2/RecordedTypes.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";

type AccountChoice = "picked" | "inherited";
type Command<Type> = Extract<OrchestrationV2ServerCommand, { readonly type: Type }>;

/** What the sender said about the account. Undefined when it did not say. */
export const sentAccountChoice = (
  message: Pick<Command<"message.dispatch">, "modelSelection" | "modelSelectionExplicit">,
): AccountChoice | undefined => {
  if (message.modelSelection === undefined || message.modelSelectionExplicit === false)
    return "inherited";
  return message.modelSelectionExplicit === true ? "picked" : undefined;
};

/** Whether this command left its message waiting: in the queue, or as a steer nobody read yet. */
export const leavesMessageWaiting = (events: ReadonlyArray<RecordedLifecycleEvent>) =>
  events.some(
    (event) =>
      (event.type === "run.created" && event.payload.status === "queued") ||
      (event.type === "turn-item.updated" &&
        event.payload.type === "user_message" &&
        event.payload.status === "pending"),
  );

/** An edit based on an older version of its message could undo an account move it never saw. */
export const isOutdatedQueuedEdit = (
  edit: Pick<Command<"queued-run.edit">, "basedOnUpdatedAt">,
  message: Pick<OrchestrationV2ConversationMessage, "updatedAt">,
) =>
  edit.basedOnUpdatedAt !== undefined &&
  DateTime.isGreaterThan(message.updatedAt, edit.basedOnUpdatedAt);

export const make = (sql: SqlClient.SqlClient) => {
  const present = makeJonesTablePresence(sql)("jones_message_account_choices");
  const set = Effect.fnUntraced(function* (
    threadId: ThreadId,
    messageId: MessageId,
    choice: AccountChoice,
  ) {
    if (!(yield* present)) return;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`INSERT INTO jones_message_account_choices (message_id, thread_id, choice, updated_at)
      VALUES (${messageId}, ${threadId}, ${choice}, ${now})
      ON CONFLICT(message_id) DO UPDATE SET choice = excluded.choice,
        updated_at = excluded.updated_at WHERE thread_id = excluded.thread_id`;
  });
  const get = Effect.fnUntraced(function* (threadId: ThreadId, messageId: MessageId) {
    if (!(yield* present)) return undefined;
    const [row] = yield* sql<{ readonly choice: AccountChoice }>`
      SELECT choice FROM jones_message_account_choices
      WHERE message_id = ${messageId} AND thread_id = ${threadId}`;
    return row?.choice;
  });
  /** Forgets old choices, except of messages that still wait in the queue or as an unread steer. */
  const prune = Effect.gen(function* () {
    if (!(yield* present)) return;
    const before = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: 30 }));
    yield* sql`DELETE FROM jones_message_account_choices AS choice WHERE choice.updated_at < ${before}
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs AS run
        WHERE run.thread_id = choice.thread_id AND run.status = 'queued'
          AND json_extract(run.payload_json, '$.userMessageId') = choice.message_id)
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items AS item
        WHERE item.thread_id = choice.thread_id AND item.type = 'user_message'
          AND item.status = 'pending'
          AND json_extract(item.payload_json, '$.messageId') = choice.message_id)`;
  });
  return { set, get, prune };
};
