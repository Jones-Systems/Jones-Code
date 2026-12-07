import {
  ExternalRequestDecision,
  ExternalRequestRiskSignal,
  ExternalRequestRoute,
  JonesFeedbackPayloadV1,
  ThreadId,
  type ExternalRequest,
  type ExternalRequestDispatchState,
  type ExternalRequestLinkSummary,
  type ExternalRequestListInput,
  type ExternalRequestStatus,
  type ExternalRequestSummary,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export interface Link extends ExternalRequestLinkSummary {
  readonly tokenHash: string;
  readonly signingSecret: string;
}

type RequestFields = Omit<
  ExternalRequest,
  "bindingDigest" | "liveTarget" | "category" | "noteExcerpt"
>;
export type StoredRequest = RequestFields & { readonly deliveryId: string };

interface LinkRow {
  readonly link_id: string;
  readonly label: string;
  readonly project_key: string | null;
  readonly token_hash: string;
  readonly signing_secret: string;
  readonly route_json: string;
  readonly allowed_origins_json: string;
  readonly enabled: number;
  readonly created_at: string;
  readonly revoked_at: string | null;
}
interface RequestRow {
  readonly request_id: string;
  readonly link_id: string;
  readonly link_label: string;
  readonly payload_json: string;
  readonly relay_delivery_id: string;
  readonly canonical_content_digest: string;
  readonly risk: ExternalRequestSummary["risk"];
  readonly risk_signals_json: string;
  readonly classifier_version: string;
  readonly proposed_route_json: string;
  readonly status: ExternalRequestStatus;
  readonly revision: number;
  readonly dispatch_state: ExternalRequestDispatchState;
  readonly decision_json: string | null;
  readonly dispatch_thread_id: string | null;
  readonly dispatch_command_id: string | null;
  readonly dispatch_message_id: string | null;
  readonly received_at: string;
  readonly expires_at: string;
  readonly updated_at: string;
}
type SummaryRow = Pick<
  RequestRow,
  | "request_id"
  | "link_id"
  | "link_label"
  | "risk"
  | "proposed_route_json"
  | "status"
  | "revision"
  | "dispatch_state"
  | "received_at"
  | "expires_at"
  | "updated_at"
> & { readonly category: string; readonly note_excerpt: string };

const payloadJson = Schema.fromJsonString(JonesFeedbackPayloadV1);
const routeJson = Schema.fromJsonString(ExternalRequestRoute);
const originsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const signalsJson = Schema.fromJsonString(Schema.Array(ExternalRequestRiskSignal));
const decisionJson = Schema.fromJsonString(ExternalRequestDecision);
const decodePayload = Schema.decodeEffect(payloadJson);
const decodeRoute = Schema.decodeEffect(routeJson);
const decodeOrigins = Schema.decodeEffect(originsJson);
const decodeSignals = Schema.decodeEffect(signalsJson);
const decodeDecision = Schema.decodeEffect(decisionJson);
const encodePayload = Schema.encodeEffect(payloadJson);
const encodeRoute = Schema.encodeEffect(routeJson);
const encodeOrigins = Schema.encodeEffect(originsJson);
const encodeSignals = Schema.encodeEffect(signalsJson);
const encodeDecision = Schema.encodeEffect(decisionJson);

const linkSummary = Effect.fnUntraced(function* (
  row: Omit<LinkRow, "token_hash" | "signing_secret">,
) {
  return {
    linkId: row.link_id,
    label: row.label,
    ...(row.project_key === null ? {} : { projectKey: row.project_key }),
    route: yield* decodeRoute(row.route_json),
    allowedOrigins: yield* decodeOrigins(row.allowed_origins_json),
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  } satisfies ExternalRequestLinkSummary;
});

const summaryFields = Effect.fnUntraced(function* (
  row: Omit<SummaryRow, "category" | "note_excerpt">,
) {
  return {
    requestId: row.request_id,
    linkId: row.link_id,
    linkLabel: row.link_label,
    risk: row.risk,
    proposedRoute: yield* decodeRoute(row.proposed_route_json),
    status: row.status,
    revision: row.revision,
    dispatchState: row.dispatch_state,
    receivedAt: row.received_at,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
  } satisfies Omit<ExternalRequestSummary, "category" | "noteExcerpt">;
});

const decodeRequest = Effect.fnUntraced(function* (row: RequestRow) {
  return {
    ...(yield* summaryFields(row)),
    payload: yield* decodePayload(row.payload_json),
    deliveryId: row.relay_delivery_id,
    canonicalContentDigest: row.canonical_content_digest,
    classifierVersion: row.classifier_version,
    riskSignals: yield* decodeSignals(row.risk_signals_json),
    decision: row.decision_json === null ? null : yield* decodeDecision(row.decision_json),
    dispatchThreadId:
      row.dispatch_thread_id === null ? null : ThreadId.make(row.dispatch_thread_id),
    dispatchCommandId: row.dispatch_command_id,
    dispatchMessageId: row.dispatch_message_id,
  } satisfies StoredRequest;
});

export const getLink = Effect.fnUntraced(function* (linkId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] =
    yield* sql<LinkRow>`SELECT * FROM jones_external_request_links WHERE link_id = ${linkId}`;
  return row === undefined
    ? undefined
    : ({
        ...(yield* linkSummary(row)),
        tokenHash: row.token_hash,
        signingSecret: row.signing_secret,
      } satisfies Link);
});

export const listLinks = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<Omit<LinkRow, "token_hash" | "signing_secret">>`
    SELECT link_id, label, project_key, route_json, allowed_origins_json, enabled, created_at, revoked_at
    FROM jones_external_request_links ORDER BY created_at DESC, link_id DESC
  `;
  return yield* Effect.forEach(rows, linkSummary);
});

export const createLink = Effect.fnUntraced(function* (link: Link) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO jones_external_request_links
      (link_id, label, project_key, token_hash, signing_secret, route_json, allowed_origins_json, enabled, created_at)
    VALUES (${link.linkId}, ${link.label}, ${link.projectKey ?? null}, ${link.tokenHash},
      ${link.signingSecret}, ${yield* encodeRoute(link.route)}, ${yield* encodeOrigins(link.allowedOrigins)}, 1, ${link.createdAt})
  `;
});

export const revokeLink = Effect.fnUntraced(function* (linkId: string, now: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<Omit<LinkRow, "token_hash" | "signing_secret">>`
    UPDATE jones_external_request_links SET enabled = 0, revoked_at = COALESCE(revoked_at, ${now}),
      token_hash = '', signing_secret = '' WHERE link_id = ${linkId}
    RETURNING link_id, label, project_key, route_json, allowed_origins_json, enabled, created_at, revoked_at
  `;
  return row === undefined ? undefined : yield* linkSummary(row);
});

export const getRequest = Effect.fnUntraced(function* (requestId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<RequestRow>`
    SELECT r.*, l.label AS link_label FROM jones_external_requests r
    JOIN jones_external_request_links l USING (link_id) WHERE r.request_id = ${requestId}
  `;
  return row === undefined ? undefined : yield* decodeRequest(row);
});

export const listRequests = Effect.fnUntraced(function* (
  input: ExternalRequestListInput,
  limit: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const statuses = input.statuses ?? ["pending"];
  if (statuses.length === 0) return [];
  const cursor =
    input.before === undefined
      ? sql`1 = 1`
      : sql`(r.received_at, r.request_id) < (${input.before.receivedAt}, ${input.before.requestId})`;
  const rows = yield* sql<SummaryRow>`
    SELECT r.request_id, r.link_id, l.label AS link_label, r.risk, r.proposed_route_json, r.status,
      r.revision, r.dispatch_state, r.received_at, r.expires_at, r.updated_at,
      json_extract(r.payload_json, '$.category') AS category,
      substr(json_extract(r.payload_json, '$.note'), 1, 200) AS note_excerpt
    FROM jones_external_requests r JOIN jones_external_request_links l USING (link_id)
    WHERE r.status IN ${sql.in(statuses)} AND ${cursor}
    ORDER BY r.received_at DESC, r.request_id DESC LIMIT ${limit}
  `;
  return yield* Effect.forEach(rows, (row) =>
    Effect.map(summaryFields(row), (fields): ExternalRequestSummary => ({
      ...fields,
      category: row.category,
      noteExcerpt: row.note_excerpt,
    })),
  );
});

export const expire = Effect.fnUntraced(function* (now: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    UPDATE jones_external_requests SET status = 'expired', revision = revision + 1, updated_at = ${now}
    WHERE status = 'pending' AND expires_at <= ${now} RETURNING request_id
  `;
  return rows.length > 0;
});

export const findSubmission = Effect.fnUntraced(function* (linkId: string, submissionId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly deliveryId: string; readonly digest: string }>`
    SELECT relay_delivery_id AS deliveryId, canonical_content_digest AS digest
    FROM jones_external_requests WHERE link_id = ${linkId} AND submission_id = ${submissionId}
  `;
  return row;
});

export const countAdmission = Effect.fnUntraced(function* (
  linkId: string,
  since: string,
  now: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly recent: number; readonly pending: number }>`
    SELECT
      (SELECT COUNT(*) FROM jones_external_requests WHERE link_id = ${linkId} AND received_at > ${since}) AS recent,
      (SELECT COUNT(*) FROM jones_external_requests WHERE link_id = ${linkId} AND status = 'pending' AND expires_at > ${now}) AS pending
  `;
  return row!;
});

export const insertRequest = Effect.fnUntraced(function* (
  input: Pick<
    StoredRequest,
    | "requestId"
    | "linkId"
    | "payload"
    | "deliveryId"
    | "canonicalContentDigest"
    | "risk"
    | "riskSignals"
    | "classifierVersion"
    | "proposedRoute"
    | "receivedAt"
    | "expiresAt"
  >,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO jones_external_requests (request_id, link_id, submission_id, relay_delivery_id,
      payload_json, canonical_content_digest, risk, risk_signals_json, classifier_version,
      proposed_route_json, status, revision, dispatch_state, received_at, expires_at, updated_at)
    VALUES (${input.requestId}, ${input.linkId}, ${input.payload.submissionId}, ${input.deliveryId},
      ${yield* encodePayload(input.payload)}, ${input.canonicalContentDigest}, ${input.risk},
      ${yield* encodeSignals(input.riskSignals)}, ${input.classifierVersion}, ${yield* encodeRoute(input.proposedRoute)},
      'pending', 1, 'none', ${input.receivedAt}, ${input.expiresAt}, ${input.receivedAt})
  `;
});

export const setRoute = Effect.fnUntraced(function* (
  request: StoredRequest,
  route: ExternalRequestRoute,
  now: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE jones_external_requests
    SET proposed_route_json = ${yield* encodeRoute(route)}, revision = revision + 1, updated_at = ${now}
    WHERE request_id = ${request.requestId} AND status = 'pending' AND revision = ${request.revision}`;
});

export const decide = Effect.fnUntraced(function* (
  request: Pick<StoredRequest, "requestId" | "revision">,
  decision: ExternalRequestDecision,
  identities: { readonly commandId: string; readonly messageId: string },
) {
  const sql = yield* SqlClient.SqlClient;
  const approved = decision.decision === "approve";
  yield* sql`UPDATE jones_external_requests SET status = ${approved ? "approved" : "denied"},
    decision_json = ${yield* encodeDecision(decision)}, dispatch_state = ${approved ? "pending" : "none"},
    dispatch_thread_id = ${decision.target?.threadId ?? null},
    dispatch_command_id = ${approved ? identities.commandId : null},
    dispatch_message_id = ${approved ? identities.messageId : null},
    revision = revision + 1, updated_at = ${decision.decidedAt}
    WHERE request_id = ${request.requestId} AND status = 'pending' AND revision = ${request.revision}`;
});

export const pendingDispatchIds = Effect.fnUntraced(function* (limit: number) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly request_id: string }>`
    SELECT request_id FROM jones_external_requests WHERE dispatch_state = 'pending'
    ORDER BY updated_at, request_id LIMIT ${limit}
  `;
  return rows.map((row) => row.request_id);
});

export const finishDispatch = Effect.fnUntraced(function* (
  requestId: string,
  state: "dispatched" | "failed" | "pending",
  now: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE jones_external_requests SET dispatch_state = ${state},
    updated_at = ${now}, revision = revision + ${state === "pending" ? 0 : 1}
    WHERE request_id = ${requestId} AND dispatch_state = 'pending'`;
});
