import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { INHERITED_THREAD_PROFILE_ORIGIN } from "@t3tools/contracts/jones/sidebarProfiles";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";

// An explicit source environment names a different database. Its thread IDs cannot be looked up here.
function profileInheritanceSource({ event }: OrchestrationV2StoredEvent): ThreadId | null {
  if (event.type === "thread.created") {
    const { lineage, launchedFrom } = event.payload;
    if (lineage.relationshipToParent === "fork" || lineage.relationshipToParent === "subagent")
      return lineage.parentThreadId;
    if (launchedFrom?.environmentId === undefined) return launchedFrom?.threadId ?? null;
  }
  if (event.type === "run.created" && event.payload.ordinal === 1) {
    const source = event.payload.sourcePlanRef?.threadId;
    if (source !== undefined && source !== event.threadId) return source;
  }
  return null;
}

export function makeSidebarProfileMemberships(
  sql: SqlClient.SqlClient,
  tables = makeJonesTablePresence(sql),
) {
  const available = tables("jones_sidebar_profile_members");

  // The event sink traces the enclosing commit, including this projection sidecar.
  const inherit = Effect.fnUntraced(function* (events: readonly OrchestrationV2StoredEvent[]) {
    let changed = false;
    for (const stored of events) {
      const sourceId = profileInheritanceSource(stored);
      if (sourceId === null) continue;
      if (!(yield* available)) return false;
      const { threadId, occurredAt } = stored.event;
      // This runs after projection in the same write transaction. A Workstream on the source
      // supplies its effective profile. An explicit choice on the target always wins.
      const rows = yield* sql`
        INSERT INTO jones_sidebar_profile_members
          (member_kind, member_id, profile_id, updated_at, rev, origin)
        SELECT 'thread', target.thread_id, member.profile_id, ${DateTime.formatIso(occurredAt)},
          1, ${INHERITED_THREAD_PROFILE_ORIGIN}
        FROM orchestration_v2_projection_threads source
        JOIN orchestration_v2_projection_threads target ON target.thread_id = ${threadId}
        LEFT JOIN jones_personal_workstream_assignments assignment
          ON assignment.thread_id = source.thread_id
        JOIN jones_sidebar_profile_members member
          ON member.member_kind = CASE WHEN assignment.workstream_id IS NULL
            THEN 'thread' ELSE 'workstream' END
          AND member.member_id = COALESCE(assignment.workstream_id, source.thread_id)
        JOIN jones_sidebar_profiles profile ON profile.id = member.profile_id
        WHERE source.thread_id = ${sourceId} AND source.deleted_at IS NULL
          AND target.deleted_at IS NULL AND profile.deleted_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM jones_personal_workstream_assignments target_assignment
            WHERE target_assignment.thread_id = target.thread_id
              AND target_assignment.workstream_id IS NOT NULL
          )
        ON CONFLICT(member_kind, member_id) DO NOTHING
        RETURNING member_id`;
      if (rows.length > 0) changed = true;
    }
    if (changed)
      yield* sql`UPDATE jones_sidebar_profile_meta SET value = value + 1 WHERE key = 'sequence'`;
    return changed;
  });

  const profileOf = (kind: "thread" | "workstream", id: string) =>
    sql<{ profileId: string }>`
      SELECT member.profile_id AS profileId FROM jones_sidebar_profile_members member
      JOIN jones_sidebar_profiles profile ON profile.id = member.profile_id
      WHERE member.member_kind = ${kind} AND member.member_id = ${id}
        AND profile.deleted_at IS NULL`.pipe(Effect.map((rows) => rows[0]?.profileId ?? null));

  /** Auto-routing only considers loose threads. Missing or deleted profiles count as unprofiled. */
  const autoRouteScope = Effect.fn("SidebarProfiles.autoRouteScope")(function* (
    threadId: ThreadId,
  ) {
    if (!(yield* available)) return (_workstream: { readonly id: string }) => true;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const threadProfile = yield* profileOf("thread", threadId);
        const workstreams = yield* sql<{ id: string; profileId: string }>`
          SELECT member.member_id AS id, member.profile_id AS profileId
          FROM jones_sidebar_profile_members member
          JOIN jones_sidebar_profiles profile ON profile.id = member.profile_id
          WHERE member.member_kind = 'workstream' AND profile.deleted_at IS NULL`;
        const profiles = new Map(workstreams.map(({ id, profileId }) => [id, profileId]));
        return ({ id }: { readonly id: string }) => (profiles.get(id) ?? null) === threadProfile;
      }),
    );
  });

  /** Recheck under the assignment write lock because either side can move during classification. */
  const canAutoRoute = Effect.fn("SidebarProfiles.canAutoRoute")(function* (
    threadId: ThreadId,
    workstreamId: string,
  ) {
    if (!(yield* available)) return true;
    const threadProfile = yield* profileOf("thread", threadId);
    const workstreamProfile = yield* profileOf("workstream", workstreamId);
    return threadProfile === workstreamProfile;
  });

  return { inherit, autoRouteScope, canAutoRoute };
}
