/**
 * How a waiting message got its account, stored by message so it survives edits and steering.
 * No choice means unknown (an older client or server): the message keeps the account it shows.
 * The row also marks a versioned edit, which a client that cannot name a version must not undo.
 */
import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type * as SqlClient from "effect/sql/SqlClient";

import type { RecordedLifecycleEvent } from "../../orchestration-v2/RecordedTypes.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";

/** Starts the id of the message failover continues a conversation with. */
export const CONTINUE_MESSAGE_PREFIX = "codex-failover:";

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

/**
 * Whether this command's message waits, or can still go back to waiting: a run whose start may be
 * refused and parked, or a steer nobody read yet.
 */
export const mayLeaveMessageWaiting = (events: ReadonlyArray<RecordedLifecycleEvent>) =>
  events.some(
    (event) =>
      event.type === "run.created" ||
      (event.type === "turn-item.updated" &&
        event.payload.type === "user_message" &&
        event.payload.status === "pending"),
  );

type Edit = Command<"queued-run.edit">;
type Message = OrchestrationV2ConversationMessage;

/** Whether this edit replaces the message's words, context or files, not only its model or options. */
export const changesContent = (
  edit: Pick<Edit, "text" | "attachments" | "context">,
  message: Pick<Message, "text" | "attachments" | "context">,
) =>
  edit.text !== message.text ||
  (edit.context !== undefined && !Equal.equals(edit.context, message.context)) ||
  (edit.attachments !== undefined &&
    (edit.attachments.length !== message.attachments.length ||
      edit.attachments.some((file, index) => file.id !== message.attachments[index]!.id)));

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
    const [row] = yield* sql<{ readonly choice: AccountChoice | null }>`
      SELECT choice FROM jones_message_account_choices
      WHERE message_id = ${messageId} AND thread_id = ${threadId}`;
    return row?.choice ?? undefined;
  });
  const recordContentEdit = Effect.fnUntraced(function* (threadId: ThreadId, messageId: MessageId) {
    if (!(yield* present)) return;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`INSERT INTO jones_message_account_choices
        (message_id, thread_id, text_edited_at, updated_at)
      VALUES (${messageId}, ${threadId}, ${now}, ${now})
      ON CONFLICT(message_id) DO UPDATE SET text_edited_at = excluded.text_edited_at,
        updated_at = excluded.updated_at WHERE thread_id = excluded.thread_id`;
  });
  /**
   * An edit based on an older version could undo a change or an account move it never saw. Without
   * a version, the client cannot show that it saw an earlier versioned edit, so that edit is kept.
   */
  const isOutdated = Effect.fnUntraced(function* (
    edit: Pick<Edit, "basedOnUpdatedAt" | "threadId">,
    message: Pick<Message, "id" | "updatedAt">,
  ) {
    if (edit.basedOnUpdatedAt !== undefined)
      return (
        DateTime.toEpochMillis(message.updatedAt) !== DateTime.toEpochMillis(edit.basedOnUpdatedAt)
      );
    if (!(yield* present)) return false;
    const rows = yield* sql`SELECT 1 FROM jones_message_account_choices
      WHERE message_id = ${message.id} AND thread_id = ${edit.threadId}
        AND text_edited_at IS NOT NULL`;
    return rows.length > 0;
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
  return { set, get, recordContentEdit, isOutdated, prune };
};
