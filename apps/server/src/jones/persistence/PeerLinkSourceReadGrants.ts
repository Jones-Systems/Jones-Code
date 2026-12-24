import { AuthSessionId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  SourceReadGrant,
  type SetSourceReadGrantInput,
} from "@t3tools/contracts/jones/workspaceInspection";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { makeJonesTablePresence } from "./JonesTablePresence.ts";

const table = "jones_peer_link_source_read_grants";
const decodeGrant = Schema.decodeUnknownEffect(SourceReadGrant);
const projectsJson = Schema.fromJsonString(Schema.Array(ProjectId));
const decodeProjects = Schema.decodeUnknownEffect(projectsJson);
const encodeProjects = Schema.encodeEffect(projectsJson);

interface Row {
  readonly session_id: string;
  readonly label: string;
  readonly enabled: number;
  readonly revision: number;
  readonly excluded_project_ids: string;
  readonly updated_at: string | null;
}

export function makePeerLinkSourceReadGrants(sql: SqlClient.SqlClient) {
  const tableExists = makeJonesTablePresence(sql);
  const peer = (now: string) => sql`s.subject = 'mcp-client'
    AND s.method = 'bearer-access-token' AND s.revoked_at IS NULL AND s.expires_at > ${now}`;
  const columns = sql`g.session_id, COALESCE(s.client_label, 'Linked environment') AS label,
    g.enabled, g.revision, g.excluded_project_ids, g.updated_at`;
  const decode = Effect.fnUntraced(function* (row: Row) {
    return yield* decodeGrant({
      sessionId: row.session_id,
      label: row.label,
      enabled: row.enabled === 1,
      revision: row.revision,
      excludedProjectIds: yield* decodeProjects(row.excluded_project_ids),
      updatedAt: row.updated_at,
    });
  });

  // SessionStore calls this only for a signed peer claim. Corporate/ordinary
  // MCP client labels are caller-controlled and cannot identify a peer.
  const record = Effect.fn("PeerLinkSourceReadGrants.record")(function* (sessionId: AuthSessionId) {
    // Every authenticated peer request probes; only the first one per session writes.
    const known = yield* Effect.gen(function* () {
      if (!(yield* tableExists(table))) return null;
      return yield* sql`SELECT 1 FROM jones_peer_link_source_read_grants
        WHERE session_id = ${sessionId}`;
    }).pipe(NodeSqliteClient.readOnly);
    if (known === null || known.length !== 0) return;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`INSERT INTO jones_peer_link_source_read_grants (session_id)
      SELECT s.session_id FROM auth_sessions s WHERE s.session_id = ${sessionId} AND ${peer(now)}
      ON CONFLICT(session_id) DO NOTHING`;
  });
  const list = Effect.fn("PeerLinkSourceReadGrants.list")(function* () {
    if (!(yield* tableExists(table))) return [];
    const now = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* sql<Row>`SELECT ${columns}
      FROM jones_peer_link_source_read_grants g JOIN auth_sessions s ON s.session_id = g.session_id
      WHERE ${peer(now)} ORDER BY s.issued_at, s.session_id`;
    return yield* Effect.forEach(rows, decode);
  });
  const get = Effect.fn("PeerLinkSourceReadGrants.get")(function* (sessionId: AuthSessionId) {
    if (!(yield* tableExists(table))) return null;
    const now = DateTime.formatIso(yield* DateTime.now);
    const [row] = yield* sql<Row>`SELECT ${columns}
      FROM jones_peer_link_source_read_grants g JOIN auth_sessions s ON s.session_id = g.session_id
      WHERE g.session_id = ${sessionId} AND ${peer(now)}`;
    return row === undefined ? null : yield* decode(row);
  });
  const set = Effect.fn("PeerLinkSourceReadGrants.set")(function* (input: SetSourceReadGrantInput) {
    if (!(yield* tableExists(table))) return null;
    const now = DateTime.formatIso(yield* DateTime.now);
    const projects = yield* encodeProjects([...new Set(input.excludedProjectIds)]);
    const [row] = yield* sql`UPDATE jones_peer_link_source_read_grants
        SET enabled = ${input.enabled ? 1 : 0},
          excluded_project_ids = ${projects},
          updated_at = ${now}, revision = revision + 1
        WHERE session_id = ${input.sessionId} AND revision = ${input.expectedRevision}
          AND EXISTS (SELECT 1 FROM auth_sessions s
            WHERE s.session_id = ${input.sessionId} AND ${peer(now)})
        RETURNING session_id`;
    const current = yield* get(input.sessionId);
    return row === undefined && current !== null ? ("conflict" as const) : current;
  }, sql.withTransaction);
  return { get, list, record, set };
}
