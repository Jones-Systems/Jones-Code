import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as P from "@t3tools/contracts/jones/sidebarProfiles";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PersonalWorkstreams from "../workstreams/personal/service.ts";
import { SidebarProfileChanges } from "./changes.ts";
import * as Commands from "./commands.ts";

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
    readonly list: Effect.Effect<typeof Commands.List.Type, P.SidebarProfilesError>;
    readonly edit: (
      command: Commands.Command,
    ) => Effect.Effect<
      typeof Commands.Receipt.Type,
      Commands.ProfileCommandError | P.SidebarProfilesError
    >;
    /** The current snapshot, then each later change. */
    readonly changes: Stream.Stream<P.SidebarProfilesSnapshot, P.SidebarProfilesError>;
  }
>()("t3/jones/sidebarProfiles/service/SidebarProfiles") {}

/** Clients get only the code; the database error stays in the server log. */
const reportStorage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) => Effect.logError("Sidebar profile storage failed", error)),
    Effect.mapError((_error) => new P.SidebarProfilesError({ code: "storage_unavailable" })),
  );

const isProfileCommandError = Schema.is(Commands.ProfileCommandError);
const isPutInput = Schema.is(P.PutSidebarProfilesInput);

const profileColumns = `id, name, color, order_key AS orderKey, created_at AS createdAt,
  updated_at AS updatedAt, deleted_at AS deletedAt, rev, origin`;
const memberColumns = `m.member_kind AS kind, m.member_id AS id, m.profile_id AS profileId,
  m.updated_at AS updatedAt, m.rev, m.origin`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const workstreams = yield* PersonalWorkstreams.PersonalWorkstreams;
  const invalidations = yield* SidebarProfileChanges;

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

  const merge = Effect.fn("SidebarProfiles.merge")(function* (input: P.PutSidebarProfilesInput) {
    const missingThreadIds: ThreadId[] = [];
    let changed = false;
    for (const profile of input.profiles) changed = (yield* mergeProfile(profile)) || changed;
    for (const membership of input.memberships) {
      if (membership.kind === "thread" && !(yield* threadExists(membership.id)))
        missingThreadIds.push(membership.id);
      else changed = (yield* mergeMembership(membership)) || changed;
    }
    if (changed)
      yield* sql`UPDATE jones_sidebar_profile_meta SET value = value + 1 WHERE key = 'sequence'`;
    return { changed, missingThreadIds };
  });

  // Uninterruptible through publication, so a cancelled request cannot hide a saved write.
  const commit = <A, E>(operation: Effect.Effect<{ changed: boolean; result: A }, E>) =>
    Effect.uninterruptible(
      sql.withTransaction(operation).pipe(
        Effect.tap(({ changed }) =>
          changed ? PubSub.publish(invalidations, undefined) : Effect.void,
        ),
        Effect.map(({ result }) => result),
      ),
    );

  const put = Effect.fn("SidebarProfiles.put")((input: P.PutSidebarProfilesInput) =>
    commit(
      Effect.gen(function* () {
        const { changed, missingThreadIds } = yield* merge(input);
        return { changed, result: { snapshot: yield* readSnapshot, missingThreadIds } };
      }),
    ).pipe(reportStorage),
  );

  const readMembers = Effect.fn("SidebarProfiles.readMembers")(function* (
    threadIds: readonly ThreadId[] = [],
    includeWorkstreams = false,
  ) {
    const definitions = includeWorkstreams ? yield* workstreams.readDefinitions() : [];
    return {
      threads: yield* workstreams.readThreadMemberships(threadIds),
      workstreams: new Map(
        definitions.filter((w) => w.deletedAt === null).map(({ id, name }) => [id, { id, name }]),
      ),
    };
  });

  const list = sql
    .withTransaction(
      Effect.gen(function* () {
        const current = yield* readSnapshot;
        const threadIds: ThreadId[] = [];
        let includeWorkstreams = false;
        for (const row of current.memberships) {
          if (row.profileId === null) continue;
          if (row.kind === "thread") threadIds.push(row.id);
          else includeWorkstreams = true;
        }
        return Commands.listProfiles(current, yield* readMembers(threadIds, includeWorkstreams));
      }),
    )
    .pipe(readOnly, reportStorage, Effect.withSpan("SidebarProfiles.list"));

  // Check the caller's sequence and Workstream ownership inside the same transaction as the
  // merge. A stale deletion would otherwise win even against a more recent profile revision.
  const edit = Effect.fn("SidebarProfiles.edit")((command: Commands.Command) =>
    commit(
      Effect.gen(function* () {
        const current = yield* readSnapshot;
        const members = yield* readMembers(
          command.kind === "set" ? command.threadIds : [],
          command.kind === "set" && Boolean(command.workstreamIds?.length),
        );
        const change = Commands.planChange(
          current,
          command,
          members,
          DateTime.formatIso(yield* DateTime.now),
        );
        if (isProfileCommandError(change)) return yield* change;
        if (!isPutInput(change))
          return yield* new Commands.ProfileCommandError({ code: "invalid_version" });
        const { changed, missingThreadIds } = yield* merge(change);
        if (missingThreadIds.length)
          return yield* new Commands.ProfileCommandError({
            code: "thread_not_found",
            id: missingThreadIds[0]!,
          });
        return {
          changed,
          result: {
            environmentId,
            sequence: yield* readSequence,
            outcome: changed ? ("applied" as const) : ("already_satisfied" as const),
            ...change,
          },
        };
      }),
    ).pipe(
      Effect.catchTags({
        SqlError: (error) => reportStorage(Effect.fail(error)),
        WorkstreamsPersonalError: (error) => reportStorage(Effect.fail(error)),
      }),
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
    list,
    edit,
    snapshot,
    put,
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
