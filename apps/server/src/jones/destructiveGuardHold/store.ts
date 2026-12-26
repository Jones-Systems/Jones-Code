import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DestructiveGuardHoldDecision,
  type DestructiveGuardHoldId,
  DestructiveGuardHoldItem,
  DestructiveGuardHoldOrigin,
  type DestructiveGuardHold,
  type DestructiveGuardHoldStatus,
} from "@t3tools/contracts/jones/destructiveGuardHold";
import { INGRESS_TRANSCRIPT_EXCERPT_MAX_LENGTH } from "@t3tools/contracts/jones/ingressProvenance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { JonesTablePresence } from "../persistence/JonesTablePresence.ts";

/** What never changes after a hold is proposed. Status, revision and decision live in columns. */
const HoldPayload = Schema.Struct({
  environmentId: EnvironmentId,
  origin: DestructiveGuardHoldOrigin,
  transcriptExcerpt: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(INGRESS_TRANSCRIPT_EXCERPT_MAX_LENGTH)),
  ),
  items: Schema.Array(DestructiveGuardHoldItem),
});
type HoldPayload = typeof HoldPayload.Type;
const PayloadJson = Schema.fromJsonString(HoldPayload);
const DecisionJson = Schema.fromJsonString(DestructiveGuardHoldDecision);
const decodePayload = Schema.decodeEffect(PayloadJson);
const encodePayload = Schema.encodeEffect(PayloadJson);
const decodeDecision = Schema.decodeEffect(DecisionJson);
const encodeDecision = Schema.encodeEffect(DecisionJson);

interface RawHold {
  holdId: string;
  revision: number;
  threadId: string;
  clientRequestId: string | null;
  requestDigest: string | null;
  status: DestructiveGuardHoldStatus;
  payloadJson: string;
  resolutionJson: string | null;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
  deliveredAt: string | null;
}

export interface StoredHold {
  readonly hold: DestructiveGuardHold;
  readonly clientRequestId: string | null;
  readonly requestDigest: string | null;
  readonly deliveredAt: string | null;
}

const COLUMNS = `hold_id AS holdId, revision, thread_id AS threadId,
  client_request_id AS clientRequestId, request_digest AS requestDigest, status,
  payload_json AS payloadJson, resolution_json AS resolutionJson, created_at AS createdAt,
  expires_at AS expiresAt, resolved_at AS resolvedAt, delivered_at AS deliveredAt`;

const toStored = Effect.fn("GuardHoldStore.toStored")(function* (row: RawHold) {
  const payload = yield* decodePayload(row.payloadJson);
  const decision =
    row.resolutionJson === null ? undefined : yield* decodeDecision(row.resolutionJson);
  return {
    hold: {
      holdId: row.holdId as DestructiveGuardHold["holdId"],
      revision: row.revision,
      environmentId: payload.environmentId,
      threadId: row.threadId as DestructiveGuardHold["threadId"],
      status: row.status,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      origin: payload.origin,
      ...(payload.transcriptExcerpt === undefined
        ? {}
        : { transcriptExcerpt: payload.transcriptExcerpt }),
      items: payload.items,
      ...(decision === undefined ? {} : { decision }),
    },
    clientRequestId: row.clientRequestId,
    requestDigest: row.requestDigest,
    deliveredAt: row.deliveredAt,
  } satisfies StoredHold;
});

export const insertHold = Effect.fn("GuardHoldStore.insertHold")(function* (input: {
  readonly holdId: string;
  readonly threadId: string;
  readonly clientRequestId: string | undefined;
  readonly requestDigest: string | undefined;
  readonly payload: HoldPayload;
  readonly createdAt: string;
  readonly expiresAt: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ holdId: string }>`
    INSERT INTO jones_guard_holds
      (hold_id, revision, thread_id, client_request_id, request_digest, status, payload_json,
       created_at, expires_at)
    VALUES (${input.holdId}, 1, ${input.threadId}, ${input.clientRequestId ?? null},
      ${input.requestDigest ?? null}, 'pending', ${yield* encodePayload(input.payload)},
      ${input.createdAt}, ${input.expiresAt})
    ON CONFLICT(thread_id, client_request_id) WHERE client_request_id IS NOT NULL DO NOTHING
    RETURNING hold_id AS holdId
  `;
  return rows.length === 1;
});

export const readHold = Effect.fn("GuardHoldStore.readHold")(function* (holdId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql.unsafe<RawHold>(
    `SELECT ${COLUMNS} FROM jones_guard_holds WHERE hold_id = ?`,
    [holdId],
  );
  return row === undefined ? undefined : yield* toStored(row);
});

export const findHoldByRequest = Effect.fn("GuardHoldStore.findHoldByRequest")(function* (
  threadId: string,
  clientRequestId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql.unsafe<RawHold>(
    `SELECT ${COLUMNS} FROM jones_guard_holds WHERE thread_id = ? AND client_request_id = ?`,
    [threadId, clientRequestId],
  );
  return row === undefined ? undefined : yield* toStored(row);
});

export const pendingIds = Effect.fn("GuardHoldStore.pendingIds")(function* (
  threadId: string,
  now: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ holdId: DestructiveGuardHoldId }>`
    SELECT hold_id AS holdId FROM jones_guard_holds
    WHERE thread_id = ${threadId} AND status = 'pending' AND expires_at > ${now}
    ORDER BY created_at, hold_id
  `;
  return rows.map(({ holdId }) => holdId);
});

// Server-only provenance on the in-process command. Manual UI settlement shares the wire shape.
export const agentSettlement = Symbol("agentSettlement");

// Use the accepting writer, not the service's reader pool. Hold creation advances no thread sequence.
export const blocksSettlement = Effect.fn("GuardHoldStore.blocksSettlement")(function* (
  tables: JonesTablePresence,
  threadId: string,
) {
  if (!(yield* tables("jones_guard_holds"))) return false;
  return (yield* pendingIds(threadId, DateTime.formatIso(yield* DateTime.now))).length > 0;
});

export const cancelHold = Effect.fn("GuardHoldStore.cancelHold")(function* (
  threadId: string,
  holdId: string,
  now: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ holdId: string }>`
    UPDATE jones_guard_holds
    SET status = 'cancelled', revision = revision + 1, resolved_at = ${now}
    WHERE thread_id = ${threadId} AND hold_id = ${holdId}
      AND status = 'pending' AND expires_at > ${now}
    RETURNING hold_id AS holdId
  `;
  return rows.length === 1;
});

export const hasSweepWork = Effect.fn("GuardHoldStore.hasSweepWork")(function* (now: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly due: number }>`
    SELECT 1 AS due
    FROM jones_guard_holds
    WHERE status = 'pending' AND expires_at <= ${now}
    UNION ALL
    SELECT 1 AS due
    FROM jones_guard_holds
    WHERE status <> 'pending' AND delivered_at IS NULL
    LIMIT 1
  `;
  return rows.length > 0;
});

export const listHolds = Effect.fn("GuardHoldStore.listHolds")(function* (input: {
  readonly statuses: ReadonlyArray<DestructiveGuardHoldStatus>;
  readonly threadId: string | undefined;
}) {
  const sql = yield* SqlClient.SqlClient;
  const statuses = input.statuses.length === 0 ? ["pending"] : input.statuses;
  const placeholders = statuses.map(() => "?").join(", ");
  const rows = yield* sql.unsafe<RawHold>(
    `SELECT ${COLUMNS} FROM jones_guard_holds
     WHERE status IN (${placeholders}) ${input.threadId === undefined ? "" : "AND thread_id = ?"}
     ORDER BY created_at ASC, hold_id ASC`,
    input.threadId === undefined ? statuses : [...statuses, input.threadId],
  );
  return yield* Effect.forEach(rows, toStored);
});

/**
 * The only way a hold leaves `pending` by an answer. It names the revision it read and the moment
 * it acted, so a stale, expired or already answered hold changes nothing and says so.
 */
export const resolveHold = Effect.fn("GuardHoldStore.resolveHold")(function* (input: {
  readonly holdId: string;
  readonly expectedRevision: number;
  readonly decision: DestructiveGuardHoldDecision;
  readonly now: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ holdId: string }>`
    UPDATE jones_guard_holds
    SET status = 'resolved', revision = revision + 1,
        resolution_json = ${yield* encodeDecision(input.decision)}, resolved_at = ${input.now}
    WHERE hold_id = ${input.holdId} AND revision = ${input.expectedRevision}
      AND status = 'pending' AND expires_at > ${input.now}
    RETURNING hold_id AS holdId
  `;
  return rows.length === 1;
});

/** Fail closed: a pending hold past its time ends expired, with nothing approved. */
export const expireDueHolds = Effect.fn("GuardHoldStore.expireDueHolds")(function* (now: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ holdId: string }>`
    UPDATE jones_guard_holds
    SET status = 'expired', revision = revision + 1, resolved_at = ${now}
    WHERE status = 'pending' AND expires_at <= ${now}
    RETURNING hold_id AS holdId
  `;
  return rows.map((row) => row.holdId);
});

export const markDelivered = Effect.fn("GuardHoldStore.markDelivered")(function* (
  holdId: string,
  at: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE jones_guard_holds SET delivered_at = ${at}
    WHERE hold_id = ${holdId} AND delivered_at IS NULL AND status <> 'pending'
  `;
});

export const listUndelivered = Effect.fn("GuardHoldStore.listUndelivered")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<RawHold>(
    `SELECT ${COLUMNS} FROM jones_guard_holds
     WHERE status <> 'pending' AND delivered_at IS NULL ORDER BY resolved_at ASC, hold_id ASC`,
    [],
  );
  return yield* Effect.forEach(rows, toStored);
});
