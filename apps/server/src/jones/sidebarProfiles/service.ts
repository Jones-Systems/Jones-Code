import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as P from "@t3tools/contracts/jones/sidebarProfiles";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PersonalWorkstreams from "../workstreams/personal/service.ts";

/**
 * Stores sidebar profiles and their members as versioned records. Clients carry profiles and
 * Workstream memberships between environments, so every write keeps the newest copy of a record
 * instead of trusting arrival order.
 */
export class SidebarProfiles extends Context.Service<
  SidebarProfiles,
  {
    readonly snapshot: Effect.Effect<P.SidebarProfilesSnapshot, P.SidebarProfilesError>;
    readonly put: (
      input: P.PutSidebarProfilesInput,
    ) => Effect.Effect<P.PutSidebarProfilesResult, P.SidebarProfilesError>;
    /** The current snapshot, then each later change. */
    readonly changes: Stream.Stream<P.SidebarProfilesSnapshot, P.SidebarProfilesError>;
    /** Called after a transaction writes inherited memberships. */
    readonly notifyChanged: () => Effect.Effect<void>;
  }
>()("t3/jones/sidebarProfiles/service/SidebarProfiles") {}

/** Clients get only the code; the database error stays in the server log. */
const reportStorage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) => Effect.logError("Sidebar profile storage failed", error)),
    Effect.mapError((_error) => new P.SidebarProfilesError({ code: "storage_unavailable" })),
  );

const profileColumns = `id, name, color, order_key AS orderKey, created_at AS createdAt,
  updated_at AS updatedAt, deleted_at AS deletedAt, rev, origin`;
const memberColumns = `m.member_kind AS kind, m.member_id AS id, m.profile_id AS profileId,
  m.updated_at AS updatedAt, m.rev, m.origin`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const workstreams = yield* PersonalWorkstreams.PersonalWorkstreams;
  const invalidations = yield* PubSub.unbounded<void>();

  const readSequence = sql<{ value: number }>`
    SELECT value FROM jones_sidebar_profile_meta WHERE key = 'sequence'`.pipe(
    Effect.map((rows) => rows[0]?.value ?? 0),
  );
  const readSnapshot = Effect.gen(function* () {
    return {
      environmentId,
      sequence: yield* readSequence,
      profiles: yield* sql.unsafe<P.SidebarProfile>(
        `SELECT ${profileColumns} FROM jones_sidebar_profiles ORDER BY order_key, id`,
      ),
      memberships: yield* sql.unsafe<P.SidebarProfileMembership>(
        `SELECT ${memberColumns} FROM jones_sidebar_profile_members m
         WHERE m.member_kind = 'workstream' OR EXISTS (
           SELECT 1 FROM orchestration_v2_projection_threads t
           WHERE t.thread_id = m.member_id AND t.deleted_at IS NULL)
         ORDER BY m.member_kind, m.member_id`,
      ),
    };
  });
  const snapshot = sql
    .withTransaction(readSnapshot)
    .pipe(reportStorage, Effect.withSpan("SidebarProfiles.snapshot"));

  const mergeProfile = Effect.fn("SidebarProfiles.mergeProfile")(function* (
    next: P.SidebarProfile,
  ) {
    const [stored] = yield* sql.unsafe<P.SidebarProfile>(
      `SELECT ${profileColumns} FROM jones_sidebar_profiles WHERE id = ?`,
      [next.id],
    );
    if (stored && P.compareSidebarProfiles(next, stored) <= 0) return false;
    yield* sql`INSERT INTO jones_sidebar_profiles ${sql.insert({
      id: next.id,
      name: next.name,
      color: next.color,
      order_key: next.orderKey,
      created_at: next.createdAt,
      updated_at: next.updatedAt,
      deleted_at: next.deletedAt,
      rev: next.rev,
      origin: next.origin,
    })} ON CONFLICT(id) DO UPDATE SET name = excluded.name, color = excluded.color,
      order_key = excluded.order_key, created_at = excluded.created_at,
      updated_at = excluded.updated_at, deleted_at = excluded.deleted_at,
      rev = excluded.rev, origin = excluded.origin`;
    return true;
  });
  const mergeMembership = Effect.fn("SidebarProfiles.mergeMembership")(function* (
    next: P.SidebarProfileMembership,
  ) {
    const [stored] = yield* sql.unsafe<P.SidebarProfileMembership>(
      `SELECT ${memberColumns} FROM jones_sidebar_profile_members m
       WHERE m.member_kind = ? AND m.member_id = ?`,
      [next.kind, next.id],
    );
    if (stored && P.compareSidebarProfileMemberships(next, stored) <= 0) return false;
    yield* sql`INSERT INTO jones_sidebar_profile_members ${sql.insert({
      member_kind: next.kind,
      member_id: next.id,
      profile_id: next.profileId,
      updated_at: next.updatedAt,
      rev: next.rev,
      origin: next.origin,
    })} ON CONFLICT(member_kind, member_id) DO UPDATE SET profile_id = excluded.profile_id,
      updated_at = excluded.updated_at, rev = excluded.rev, origin = excluded.origin`;
    return true;
  });
  const threadExists = (id: ThreadId) =>
    sql`SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${id} AND deleted_at IS NULL`.pipe(Effect.map((rows) => rows.length > 0));

  const put = Effect.fn("SidebarProfiles.put")((input: P.PutSidebarProfilesInput) =>
    // Uninterruptible through publication, so a cancelled request cannot hide a saved write.
    Effect.uninterruptible(
      sql
        .withTransaction(
          Effect.gen(function* () {
            const missingThreadIds: ThreadId[] = [];
            let changed = false;
            for (const profile of input.profiles)
              changed = (yield* mergeProfile(profile)) || changed;
            for (const membership of input.memberships) {
              if (membership.kind === "thread" && !(yield* threadExists(membership.id)))
                missingThreadIds.push(membership.id);
              else changed = (yield* mergeMembership(membership)) || changed;
            }
            if (changed)
              yield* sql`UPDATE jones_sidebar_profile_meta SET value = value + 1
                WHERE key = 'sequence'`;
            return { changed, result: { snapshot: yield* readSnapshot, missingThreadIds } };
          }),
        )
        .pipe(
          Effect.tap(({ changed }) =>
            changed ? PubSub.publish(invalidations, undefined) : Effect.void,
          ),
          Effect.map(({ result }) => result),
          reportStorage,
        ),
    ),
  );

  // Leaving a Workstream can move a thread between memberships inside the Workstream write.
  let published = yield* readSequence.pipe(Effect.orElseSucceed(() => 0));
  const notifyChanged = Effect.fn("SidebarProfiles.notifyChanged")(function* () {
    const sequence = yield* readSequence;
    if (sequence === published) return;
    published = sequence;
    yield* PubSub.publish(invalidations, undefined);
  });
  yield* workstreams.changes.pipe(
    Stream.runForEach(notifyChanged),
    Effect.retry({ schedule: Schedule.exponential("1 second"), times: 20 }),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );

  return SidebarProfiles.of({
    snapshot,
    put,
    notifyChanged: Effect.fnUntraced(function* () {
      yield* notifyChanged().pipe(Effect.ignore({ log: true }));
    }),
    // Subscribe before the first read so a change between the two is not missed.
    changes: Stream.unwrap(
      Effect.map(PubSub.subscribe(invalidations), (subscription) =>
        Stream.concat(
          Stream.fromEffect(snapshot),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => snapshot)),
        ).pipe(Stream.changesWith((left, right) => left.sequence === right.sequence)),
      ),
    ),
  });
});

export const layer = Layer.effect(SidebarProfiles, make);
