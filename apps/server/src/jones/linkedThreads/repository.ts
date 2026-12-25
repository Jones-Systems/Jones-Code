import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  LinkedThreadHandoff,
  LinkedThreadLink,
  LinkedThreadsError,
  type ThreadEndpointRef,
} from "@t3tools/contracts/jones/linkedThreads";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export interface LinkRow {
  readonly link_id: string;
  readonly kind: "launch" | "continuation" | "peer";
  readonly from_environment_id: string;
  readonly from_thread_id: string;
  readonly to_environment_id: string;
  readonly to_thread_id: string;
  readonly basis: "launch" | "handoff" | "manual" | "recovered";
  readonly asserted_by: string;
  readonly launch_command_id: string | null;
  readonly from_title: string | null;
  readonly to_title: string | null;
  readonly remote_environment_label: string | null;
  readonly reverse_state: "local" | "recorded" | "unavailable" | "unknown";
  readonly acceptance: "offered" | "accepted" | null;
  readonly handoff_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly accepted_at: string | null;
  readonly removed_at: string | null;
  readonly mutation_revision: number;
}
export const storageFailure = () =>
  new LinkedThreadsError({ reason: "not_found", message: "Linked thread storage is unavailable." });

// Match the projection's family index, then narrow to direct children. A side chat has
// no navigation link to mirror or unlink, and survives closing its panel.
export const sideChats = Effect.fn("LinkedThreadsRepository.sideChats")(function* (
  parent: ThreadEndpointRef,
  rootThreadId: ThreadId,
  limit: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ thread_id: string; title: string; archived: number }>`
    SELECT thread_id, json_extract(payload_json, '$.title') AS title,
      json_extract(payload_json, '$.archivedAt') IS NOT NULL AS archived
    FROM orchestration_v2_projection_threads
    WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END = ${rootThreadId}
      AND deleted_at IS NULL
      AND json_extract(payload_json, '$.lineage.sideChat') = 1
      AND json_extract(payload_json, '$.lineage.parentThreadId') = ${parent.threadId}
    ORDER BY updated_at DESC, thread_id DESC
    LIMIT ${limit}`;
  return rows.map((row) => {
    const threadId = ThreadId.make(row.thread_id);
    const title = row.title.slice(0, 512);
    return {
      threadId,
      title,
      archived: row.archived === 1,
      link: formatThreadLink({ environmentId: parent.environmentId, threadId }, title),
    };
  });
}, Effect.mapError(storageFailure));

export const read = Effect.fn("LinkedThreadsRepository.read")(function* (linkId: string) {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql<LinkRow>`SELECT * FROM jones_thread_links WHERE link_id = ${linkId}`)[0];
}, Effect.mapError(storageFailure));
export const ownsLaunch = Effect.fn("LinkedThreadsRepository.ownsLaunch")(function* (
  caller: ThreadEndpointRef,
  threadId: ThreadEndpointRef["threadId"],
  commandId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const matches = yield* sql<
    Pick<LinkRow, "from_environment_id" | "from_thread_id" | "asserted_by">
  >`
    SELECT from_environment_id, from_thread_id, asserted_by FROM jones_thread_links
    WHERE to_environment_id = ${caller.environmentId} AND to_thread_id = ${threadId}
      AND kind = 'launch' AND basis = 'launch' AND launch_command_id = ${commandId} LIMIT 2`;
  const [origin] = matches;
  return (
    matches.length === 1 &&
    origin?.from_environment_id === caller.environmentId &&
    origin.from_thread_id === caller.threadId &&
    origin.asserted_by === `thread:${caller.threadId}`
  );
}, Effect.mapError(storageFailure));
// Each existence probe uses the upstream thread primary key. Claims have no visible row until creation.
export const touching = Effect.fn("LinkedThreadsRepository.touching")(function* (
  here: EnvironmentId,
  thread: ThreadEndpointRef,
  limit: number,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<LinkRow>`SELECT l.* FROM jones_thread_links l
    WHERE l.removed_at IS NULL
      AND ((l.from_environment_id = ${thread.environmentId} AND l.from_thread_id = ${thread.threadId})
        OR (l.to_environment_id = ${thread.environmentId} AND l.to_thread_id = ${thread.threadId}))
      AND (l.from_environment_id != ${here} OR EXISTS (SELECT 1 FROM orchestration_v2_projection_threads t WHERE t.thread_id = l.from_thread_id AND t.deleted_at IS NULL))
      AND (l.to_environment_id != ${here} OR EXISTS (SELECT 1 FROM orchestration_v2_projection_threads t WHERE t.thread_id = l.to_thread_id AND t.deleted_at IS NULL))
    ORDER BY l.created_at DESC, l.link_id LIMIT ${limit}`;
}, Effect.mapError(storageFailure));
export const outgoing = Effect.fn("LinkedThreadsRepository.outgoing")(function* (
  here: EnvironmentId,
  thread: ThreadEndpointRef,
  kind: "launch" | "continuation",
  limit: number,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<LinkRow>`SELECT l.* FROM jones_thread_links l
    WHERE l.removed_at IS NULL AND l.kind = ${kind}
      AND l.from_environment_id = ${thread.environmentId} AND l.from_thread_id = ${thread.threadId}
      AND (l.from_environment_id != ${here} OR EXISTS (SELECT 1 FROM orchestration_v2_projection_threads t WHERE t.thread_id = l.from_thread_id AND t.deleted_at IS NULL))
      AND (l.to_environment_id != ${here} OR EXISTS (SELECT 1 FROM orchestration_v2_projection_threads t WHERE t.thread_id = l.to_thread_id AND t.deleted_at IS NULL))
    ORDER BY l.created_at DESC, l.link_id LIMIT ${limit}`;
}, Effect.mapError(storageFailure));
export const insert = Effect.fn("LinkedThreadsRepository.insert")(function* (r: LinkRow) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT OR IGNORE INTO jones_thread_links ${sql.insert({ ...r })}`;
}, Effect.mapError(storageFailure));
const compiledDecodeSync1 = Schema.decodeSync(LinkedThreadLink);
const compiledDecodeSync2 = Schema.decodeSync(Schema.fromJsonString(LinkedThreadHandoff));
const encodeHandoff = Schema.encodeSync(Schema.fromJsonString(LinkedThreadHandoff));

export interface HandoffOffer {
  /** The calling thread's key namespace, so callers cannot meet each other's keys. */
  readonly owner: string;
  /** Where it goes. Each computer keeps its own keys. */
  readonly environmentId: EnvironmentId;
  /** The key it is sent with, so a new thread and a message to one cannot meet. */
  readonly requestKey: string;
  /** What the caller asked for. Titles and labels read here may change between retries. */
  readonly input: string;
  readonly handoff: LinkedThreadHandoff;
  readonly message: string;
}
/** Saves a key's first offer and reads it back; null when the key already named another one. */
export const offer = Effect.fn("LinkedThreadsRepository.offer")(function* (value: HandoffOffer) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT OR IGNORE INTO jones_thread_handoff_offers ${sql.insert({
    owner: value.owner,
    environment_id: value.environmentId,
    request_key: value.requestKey,
    input_json: value.input,
    message: value.message,
    handoff_json: encodeHandoff(value.handoff),
    created_at: value.handoff.offeredAt,
  })}`;
  const [row] = yield* sql<{ input_json: string; message: string; handoff_json: string }>`
    SELECT input_json, message, handoff_json FROM jones_thread_handoff_offers
    WHERE owner = ${value.owner} AND environment_id = ${value.environmentId}
      AND request_key = ${value.requestKey}`;
  if (row === undefined) return yield* storageFailure();
  if (row.input_json !== value.input) return null;
  const handoff = yield* Effect.try({
    try: () => compiledDecodeSync2(row.handoff_json),
    catch: storageFailure,
  });
  return { handoff, message: row.message };
}, Effect.mapError(storageFailure));

export const project = (r: LinkRow, here: EnvironmentId): LinkedThreadLink =>
  compiledDecodeSync1({
    linkId: r.link_id,
    kind: r.kind,
    from: { environmentId: r.from_environment_id, threadId: r.from_thread_id },
    to: { environmentId: r.to_environment_id, threadId: r.to_thread_id },
    basis: r.basis,
    assertedBy:
      r.asserted_by === "user"
        ? "user"
        : r.asserted_by === "system"
          ? "system"
          : r.asserted_by.startsWith("thread:")
            ? "agent"
            : r.asserted_by.startsWith("link:")
              ? "linked_environment"
              : "client",
    reverse: r.reverse_state,
    acceptance: r.acceptance,
    handoff: r.handoff_json === null ? null : compiledDecodeSync2(r.handoff_json),
    remote:
      r.from_environment_id === r.to_environment_id
        ? null
        : {
            environmentLabel: r.remote_environment_label,
            title: r.from_environment_id === here ? r.to_title : r.from_title,
          },
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    acceptedAt: r.accepted_at,
  });
