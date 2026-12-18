import { AuthSessionId, EnvironmentId, ProjectId } from "@t3tools/contracts";
import type {
  HistoryMirrorGrant,
  HistoryMirrorReaderPolicy,
  HistoryMirrorSubscriptionState,
  SetHistoryMirrorGrantInput,
  SetHistoryMirrorSubscriptionInput,
} from "@t3tools/contracts/jones/historyMirror";
import { HISTORY_MIRROR_LIMITS } from "@t3tools/contracts/jones/historyMirror";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";

const GRANTS = "jones_peer_link_history_mirror_grants";
const SUBSCRIPTIONS = "jones_history_mirror_subscriptions";
const ROUTES = "jones_history_mirror_routes";

const projectsJson = Schema.fromJsonString(Schema.Array(ProjectId));
const decodeProjects = Schema.decodeUnknownSync(projectsJson);
const encodeProjects = Schema.encodeSync(projectsJson);

const parseProjects = (json: string): ReadonlyArray<ProjectId> => {
  try {
    return decodeProjects(json);
  } catch {
    // A malformed exclusion list fails closed: the caller treats it as "exclude everything".
    return [ProjectId.make("*")];
  }
};

export interface GrantRow {
  readonly session_id: string;
  readonly label: string;
  readonly allow_mirror_sync: number | null;
  readonly allow_offline_mirror_read: number | null;
  readonly excluded_project_ids: string | null;
  readonly offline_retention_days: number | null;
  readonly key_id: string | null;
  readonly mirror_environment_id: string | null;
  readonly revision: number | null;
  readonly updated_at: string | null;
  readonly expires_at: string;
}

export interface ActiveGrant {
  readonly sessionId: AuthSessionId;
  readonly allowMirrorSync: boolean;
  readonly allowOfflineMirrorRead: boolean;
  readonly excludedProjectIds: ReadonlyArray<ProjectId>;
  readonly offlineRetentionDays: number;
  readonly keyId: string | null;
  readonly mirrorEnvironmentId: EnvironmentId | null;
  readonly revision: number;
  readonly sessionExpiresAt: string;
}

export interface SubscriptionRow {
  readonly source_environment_id: string;
  readonly enabled: number;
  readonly max_bytes: number;
  readonly poll_interval_seconds: number;
  readonly last_synced_at: string | null;
  readonly last_attempt_at: string | null;
  readonly last_error: string | null;
  readonly sync_state: string;
  readonly source_epoch: string | null;
  readonly cursor_json: string | null;
  readonly grant_revision: number;
  readonly lease_expires_at: string | null;
  readonly evicted_thread_count: number;
  readonly updated_at: string;
}

export interface RouteRow {
  readonly source_environment_id: string;
  readonly mirror_environment_id: string;
  readonly enabled: number;
  readonly updated_at: string;
}

export type SubscriptionPatch = Partial<{
  readonly lastSyncedAt: string | null;
  readonly lastAttemptAt: string | null;
  readonly lastError: string | null;
  readonly syncState: HistoryMirrorSubscriptionState;
  readonly sourceEpoch: string | null;
  readonly cursorJson: string | null;
  readonly grantRevision: number;
  readonly leaseExpiresAt: string | null;
  readonly evictedThreadCount: number;
}>;

const toActive = (row: GrantRow): ActiveGrant => ({
  sessionId: AuthSessionId.make(row.session_id),
  allowMirrorSync: row.allow_mirror_sync === 1,
  allowOfflineMirrorRead: row.allow_offline_mirror_read === 1,
  excludedProjectIds: parseProjects(row.excluded_project_ids ?? "[]"),
  offlineRetentionDays: row.offline_retention_days ?? HISTORY_MIRROR_LIMITS.defaultRetentionDays,
  keyId: row.key_id,
  mirrorEnvironmentId:
    row.mirror_environment_id === null ? null : EnvironmentId.make(row.mirror_environment_id),
  revision: row.revision ?? 0,
  sessionExpiresAt: row.expires_at,
});

const toGrant = (row: GrantRow): HistoryMirrorGrant => {
  const active = toActive(row);
  return {
    sessionId: active.sessionId,
    label: row.label,
    allowMirrorSync: active.allowMirrorSync,
    allowOfflineMirrorRead: active.allowOfflineMirrorRead,
    excludedProjectIds: [...active.excludedProjectIds],
    offlineRetentionDays: active.offlineRetentionDays,
    mirrorEnvironmentId: active.mirrorEnvironmentId,
    revision: active.revision,
    updatedAt: row.updated_at,
  };
};

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

/** Control-plane rows in `statev2.sqlite`. Thread bodies never live here. */
export function makeHistoryMirrorControl(sql: SqlClient.SqlClient) {
  const tableExists = makeJonesTablePresence(sql);
  // Peer-link sessions only: SessionStore records signed peer claims in the source-read grants.
  const activePeer = (now: string) => sql`s.subject = 'mcp-client'
    AND s.method = 'bearer-access-token' AND s.revoked_at IS NULL AND s.expires_at > ${now}
    AND (EXISTS (SELECT 1 FROM jones_peer_link_source_read_grants p WHERE p.session_id = s.session_id)
      OR EXISTS (SELECT 1 FROM jones_peer_link_history_mirror_grants h WHERE h.session_id = s.session_id))`;
  const grantColumns = sql`s.session_id, COALESCE(s.client_label, 'Linked environment') AS label,
    g.allow_mirror_sync, g.allow_offline_mirror_read, g.excluded_project_ids,
    g.offline_retention_days, g.key_id, g.mirror_environment_id, g.revision, g.updated_at,
    s.expires_at`;

  const listGrants = Effect.fn("HistoryMirrorControl.listGrants")(function* () {
    if (!(yield* tableExists(GRANTS))) return [];
    const now = yield* nowIso;
    const rows = yield* sql<GrantRow>`SELECT ${grantColumns}
      FROM auth_sessions s LEFT JOIN jones_peer_link_history_mirror_grants g
        ON g.session_id = s.session_id
      WHERE ${activePeer(now)} ORDER BY s.issued_at, s.session_id`;
    return rows.map(toGrant);
  }, NodeSqliteClient.readOnly);

  /** The grant of a live peer session; null when the session ended or never was a peer. */
  const activeGrant = Effect.fn("HistoryMirrorControl.activeGrant")(function* (
    sessionId: AuthSessionId,
  ) {
    if (!(yield* tableExists(GRANTS))) return null;
    const now = yield* nowIso;
    const [row] = yield* sql<GrantRow>`SELECT ${grantColumns}
      FROM auth_sessions s LEFT JOIN jones_peer_link_history_mirror_grants g
        ON g.session_id = s.session_id
      WHERE s.session_id = ${sessionId} AND ${activePeer(now)}`;
    return row === undefined ? null : toActive(row);
  }, NodeSqliteClient.readOnly);

  const setGrant = Effect.fn("HistoryMirrorControl.setGrant")(
    function* (input: SetHistoryMirrorGrantInput) {
      if (!(yield* tableExists(GRANTS))) return null;
      const current = yield* activeGrant(input.sessionId);
      if (current === null) return null;
      if (current.revision !== input.expectedRevision) return "conflict" as const;
      const now = yield* nowIso;
      const projects = encodeProjects([...new Set(input.excludedProjectIds)]);
      yield* sql`INSERT INTO jones_peer_link_history_mirror_grants
          (session_id, allow_mirror_sync, allow_offline_mirror_read, excluded_project_ids,
           offline_retention_days, revision, updated_at)
        VALUES (${input.sessionId}, ${input.allowMirrorSync ? 1 : 0},
          ${input.allowOfflineMirrorRead ? 1 : 0}, ${projects}, ${input.offlineRetentionDays},
          1, ${now})
        ON CONFLICT(session_id) DO UPDATE SET
          allow_mirror_sync = excluded.allow_mirror_sync,
          allow_offline_mirror_read = excluded.allow_offline_mirror_read,
          excluded_project_ids = excluded.excluded_project_ids,
          offline_retention_days = excluded.offline_retention_days,
          revision = jones_peer_link_history_mirror_grants.revision + 1,
          updated_at = excluded.updated_at`;
      const [row] = yield* sql<GrantRow>`SELECT ${grantColumns}
        FROM auth_sessions s JOIN jones_peer_link_history_mirror_grants g
          ON g.session_id = s.session_id
        WHERE s.session_id = ${input.sessionId}`;
      return row === undefined ? null : toGrant(row);
    },
    (effect) => sql.withTransaction(effect),
  );

  type BindRow = {
    readonly allow_mirror_sync: number | null;
    readonly revision: number | null;
    readonly mirror_environment_id: string | null;
    readonly key_id: string | null;
  };
  type KnownBinding = Pick<
    ActiveGrant,
    "allowMirrorSync" | "revision" | "mirrorEnvironmentId" | "keyId"
  >;
  /**
   * Binds the environment and key a mirror session claims, once; a different claim is refused.
   * An already-bound grant costs no writer work; only the first bind writes, and only while the
   * grant still allows sync (at `knownGrant.revision` when given).
   */
  const bindMirror = Effect.fn("HistoryMirrorControl.bindMirror")(function* (
    sessionId: AuthSessionId,
    mirrorEnvironmentId: EnvironmentId,
    keyId: string,
    knownGrant?: KnownBinding,
  ) {
    const known: KnownBinding | null =
      knownGrant ??
      (yield* sql<BindRow>`SELECT allow_mirror_sync, revision, mirror_environment_id, key_id
        FROM jones_peer_link_history_mirror_grants WHERE session_id = ${sessionId}`.pipe(
        Effect.map(([row]) =>
          row === undefined
            ? null
            : {
                allowMirrorSync: row.allow_mirror_sync === 1,
                revision: row.revision ?? 0,
                mirrorEnvironmentId:
                  row.mirror_environment_id === null
                    ? null
                    : EnvironmentId.make(row.mirror_environment_id),
                keyId: row.key_id,
              },
        ),
        NodeSqliteClient.readOnly,
      ));
    if (known === null || !known.allowMirrorSync) return false;
    if (known.mirrorEnvironmentId !== null && known.mirrorEnvironmentId !== mirrorEnvironmentId)
      return false;
    if (known.keyId !== null && known.keyId !== keyId) return false;
    if (known.mirrorEnvironmentId !== null && known.keyId !== null) return true;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const revision =
          knownGrant === undefined ? sql`` : sql`AND revision = ${knownGrant.revision}`;
        const updated = yield* sql<Pick<BindRow, "mirror_environment_id" | "key_id">>`
          UPDATE jones_peer_link_history_mirror_grants
          SET mirror_environment_id = COALESCE(mirror_environment_id, ${mirrorEnvironmentId}),
            key_id = COALESCE(key_id, ${keyId})
          WHERE session_id = ${sessionId} AND allow_mirror_sync = 1 ${revision}
            AND (mirror_environment_id IS NULL OR mirror_environment_id = ${mirrorEnvironmentId})
            AND (key_id IS NULL OR key_id = ${keyId})
            AND (mirror_environment_id IS NULL OR key_id IS NULL)
          RETURNING mirror_environment_id, key_id`;
        const [bound] = updated;
        if (bound !== undefined)
          return bound.mirror_environment_id === mirrorEnvironmentId && bound.key_id === keyId;
        // Nothing updated: another request bound it first, or the grant changed. Re-read here.
        const [row] = yield* sql<BindRow>`
          SELECT allow_mirror_sync, revision, mirror_environment_id, key_id
          FROM jones_peer_link_history_mirror_grants WHERE session_id = ${sessionId}`;
        return (
          row !== undefined &&
          row.allow_mirror_sync === 1 &&
          (knownGrant === undefined || (row.revision ?? 0) === knownGrant.revision) &&
          row.mirror_environment_id === mirrorEnvironmentId &&
          row.key_id === keyId
        );
      }),
    );
  });

  /** The live, sync-enabled grant of the mirror that claims `mirrorEnvironmentId`. */
  const mirrorGrantFor = Effect.fn("HistoryMirrorControl.mirrorGrantFor")(function* (
    mirrorEnvironmentId: EnvironmentId,
  ) {
    if (!(yield* tableExists(GRANTS))) return null;
    const now = yield* nowIso;
    const rows = yield* sql<GrantRow>`SELECT ${grantColumns}
      FROM auth_sessions s JOIN jones_peer_link_history_mirror_grants g
        ON g.session_id = s.session_id
      WHERE g.mirror_environment_id = ${mirrorEnvironmentId} AND g.allow_mirror_sync = 1
        AND ${activePeer(now)}
      ORDER BY s.issued_at DESC LIMIT 1`;
    return rows[0] === undefined ? null : toActive(rows[0]);
  }, NodeSqliteClient.readOnly);

  /** Unrevoked, unexpired readers allowed to read this source's mirrors offline. */
  const readerPolicies = Effect.fn("HistoryMirrorControl.readerPolicies")(function* () {
    if (!(yield* tableExists(GRANTS))) return [] as Array<HistoryMirrorReaderPolicy>;
    const now = yield* nowIso;
    const rows = yield* sql<GrantRow>`SELECT ${grantColumns}
      FROM auth_sessions s JOIN jones_peer_link_history_mirror_grants g
        ON g.session_id = s.session_id
      WHERE g.allow_offline_mirror_read = 1 AND ${activePeer(now)}
      ORDER BY s.session_id`;
    return rows.map((row): HistoryMirrorReaderPolicy => {
      const grant = toActive(row);
      return {
        readerSessionId: grant.sessionId,
        grantRevision: grant.revision,
        excludedProjectIds: [...grant.excludedProjectIds],
        expiresAt: row.expires_at,
      };
    });
  }, NodeSqliteClient.readOnly);

  const listSubscriptions = Effect.fn("HistoryMirrorControl.listSubscriptions")(function* () {
    if (!(yield* tableExists(SUBSCRIPTIONS))) return [] as Array<SubscriptionRow>;
    return yield* sql<SubscriptionRow>`SELECT * FROM jones_history_mirror_subscriptions
      ORDER BY source_environment_id`;
  }, NodeSqliteClient.readOnly);

  const getSubscription = Effect.fn("HistoryMirrorControl.getSubscription")(function* (
    source: EnvironmentId,
  ) {
    if (!(yield* tableExists(SUBSCRIPTIONS))) return null;
    const [row] = yield* sql<SubscriptionRow>`SELECT * FROM jones_history_mirror_subscriptions
      WHERE source_environment_id = ${source}`;
    return row ?? null;
  }, NodeSqliteClient.readOnly);

  // The transaction keeps the read-back on the writer that made the change.
  const setSubscription = Effect.fn("HistoryMirrorControl.setSubscription")(function* (
    input: SetHistoryMirrorSubscriptionInput,
  ) {
    const now = yield* nowIso;
    yield* sql`INSERT INTO jones_history_mirror_subscriptions
        (source_environment_id, enabled, max_bytes, poll_interval_seconds, updated_at)
      VALUES (${input.sourceEnvironmentId}, ${input.enabled ? 1 : 0},
        ${input.maxBytes ?? HISTORY_MIRROR_LIMITS.defaultMaxBytes},
        ${input.pollIntervalSeconds ?? HISTORY_MIRROR_LIMITS.defaultPollSeconds}, ${now})
      ON CONFLICT(source_environment_id) DO UPDATE SET
        enabled = excluded.enabled,
        max_bytes = COALESCE(${input.maxBytes ?? null}, jones_history_mirror_subscriptions.max_bytes),
        poll_interval_seconds = COALESCE(${input.pollIntervalSeconds ?? null},
          jones_history_mirror_subscriptions.poll_interval_seconds),
        updated_at = excluded.updated_at`;
    return (yield* getSubscription(input.sourceEnvironmentId))!;
  }, sql.withTransaction);

  const patchSubscription = Effect.fn("HistoryMirrorControl.patchSubscription")(function* (
    source: EnvironmentId,
    patch: SubscriptionPatch,
  ) {
    const now = yield* nowIso;
    const has = (key: keyof SubscriptionPatch) => (Object.hasOwn(patch, key) ? 1 : 0);
    yield* sql`UPDATE jones_history_mirror_subscriptions SET
        last_synced_at = CASE WHEN ${has("lastSyncedAt")} = 1 THEN ${patch.lastSyncedAt ?? null}
          ELSE last_synced_at END,
        last_attempt_at = CASE WHEN ${has("lastAttemptAt")} = 1 THEN ${patch.lastAttemptAt ?? null}
          ELSE last_attempt_at END,
        last_error = CASE WHEN ${has("lastError")} = 1 THEN ${patch.lastError ?? null}
          ELSE last_error END,
        sync_state = COALESCE(${patch.syncState ?? null}, sync_state),
        source_epoch = CASE WHEN ${has("sourceEpoch")} = 1 THEN ${patch.sourceEpoch ?? null}
          ELSE source_epoch END,
        cursor_json = CASE WHEN ${has("cursorJson")} = 1 THEN ${patch.cursorJson ?? null}
          ELSE cursor_json END,
        grant_revision = COALESCE(${patch.grantRevision ?? null}, grant_revision),
        lease_expires_at = CASE WHEN ${has("leaseExpiresAt")} = 1
          THEN ${patch.leaseExpiresAt ?? null} ELSE lease_expires_at END,
        evicted_thread_count = COALESCE(${patch.evictedThreadCount ?? null}, evicted_thread_count),
        updated_at = ${now}
      WHERE source_environment_id = ${source}`;
  });

  const listRoutes = Effect.fn("HistoryMirrorControl.listRoutes")(function* () {
    if (!(yield* tableExists(ROUTES))) return [] as Array<RouteRow>;
    return yield* sql<RouteRow>`SELECT * FROM jones_history_mirror_routes
      ORDER BY source_environment_id`;
  }, NodeSqliteClient.readOnly);

  const getRoute = Effect.fn("HistoryMirrorControl.getRoute")(function* (source: EnvironmentId) {
    if (!(yield* tableExists(ROUTES))) return null;
    const [row] = yield* sql<RouteRow>`SELECT * FROM jones_history_mirror_routes
      WHERE source_environment_id = ${source}`;
    return row ?? null;
  }, NodeSqliteClient.readOnly);

  const setRoute = Effect.fn("HistoryMirrorControl.setRoute")(function* (
    source: EnvironmentId,
    mirror: EnvironmentId | null,
    enabled: boolean,
  ) {
    if (mirror === null) {
      yield* sql`DELETE FROM jones_history_mirror_routes WHERE source_environment_id = ${source}`;
      return null;
    }
    const now = yield* nowIso;
    yield* sql`INSERT INTO jones_history_mirror_routes
        (source_environment_id, mirror_environment_id, enabled, updated_at)
      VALUES (${source}, ${mirror}, ${enabled ? 1 : 0}, ${now})
      ON CONFLICT(source_environment_id) DO UPDATE SET
        mirror_environment_id = excluded.mirror_environment_id,
        enabled = excluded.enabled, updated_at = excluded.updated_at`;
    return yield* getRoute(source);
  }, sql.withTransaction);

  return {
    listGrants,
    activeGrant,
    setGrant,
    bindMirror,
    mirrorGrantFor,
    readerPolicies,
    listSubscriptions,
    getSubscription,
    setSubscription,
    patchSubscription,
    listRoutes,
    getRoute,
    setRoute,
  };
}

export type HistoryMirrorControl = ReturnType<typeof makeHistoryMirrorControl>;
