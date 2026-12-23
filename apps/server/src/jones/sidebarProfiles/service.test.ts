import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type * as P from "@t3tools/contracts/jones/sidebarProfiles";
import { newPersonalWorkstream } from "@t3tools/contracts/jones/workstreamsPersonal";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Config from "../../config.ts";
import * as Environment from "../../environment/ServerEnvironment.ts";
import { runMigrations as runUpstreamMigrations } from "../../persistence/Migrations.ts";
import { runMigrations as runJonesMigrations } from "../persistence/JonesMigrations.ts";
import * as Personal from "../workstreams/personal/service.ts";
import * as SidebarProfiles from "./service.ts";
import { sidebarProfilesRpcHandlers } from "./ws.ts";

const now = "2026-12-23T12:00:00.000Z";
const environmentId = EnvironmentId.make("synthetic-profiles-server");
const threadId = ThreadId.make("synthetic-thread");

const database = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runUpstreamMigrations();
    yield* runJonesMigrations();
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, deleted_at, payload_json
    ) VALUES (${threadId}, 'project-1', 'Synthetic', 'codex', 'full-access', 'default',
      ${now}, ${now}, NULL, '{}')`;
  }),
).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
const dependencies = Layer.mergeAll(
  database,
  Config.ServerConfig.layerTest(process.cwd(), { prefix: "sidebar-profiles-test-" }),
  Layer.succeed(Environment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  }),
).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));
const fixture = SidebarProfiles.layer.pipe(
  Layer.provideMerge(Personal.layer),
  Layer.provideMerge(dependencies),
);

const profile = (id: string, patch: Partial<P.SidebarProfile> = {}): P.SidebarProfile => ({
  id,
  name: id,
  color: null,
  orderKey: "n",
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
  rev: 1,
  origin: "client-a",
  ...patch,
});
const workstreamMember = (id: string, profileId: string | null, rev = 1) =>
  ({ kind: "workstream", id, profileId, updatedAt: now, rev, origin: "client-a" }) as const;
const threadMember = (id: ThreadId, profileId: string | null, rev = 1) =>
  ({ kind: "thread", id, profileId, updatedAt: now, rev, origin: "client-a" }) as const;
const workstream = (id: string) =>
  newPersonalWorkstream({ id, name: id, orderKey: "n", now, origin: "client-a" });

it.effect("keeps profiles and members in the database for the next server start", () =>
  Effect.gen(function* () {
    const service = yield* SidebarProfiles.SidebarProfiles;
    yield* service.put({
      profiles: [profile("work", { color: "#3366FF" }), profile("home", { orderKey: "t" })],
      memberships: [workstreamMember("billing", "work"), threadMember(threadId, "home")],
    });
    const reopened = yield* SidebarProfiles.SidebarProfiles.pipe(
      Effect.provide(Layer.fresh(SidebarProfiles.layer)),
    );
    const snapshot = yield* reopened.snapshot;
    assert.equal(snapshot.environmentId, environmentId);
    assert.deepEqual(
      snapshot.profiles.map(({ id, color }) => [id, color]),
      [
        ["work", "#3366FF"],
        ["home", null],
      ],
    );
    assert.deepEqual(
      snapshot.memberships.map(({ kind, id, profileId }) => [kind, id, profileId]),
      [
        ["thread", threadId, "home"],
        ["workstream", "billing", "work"],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(fixture)),
);

it.effect("keeps the newest copy of each record whatever order copies arrive in", () =>
  Effect.gen(function* () {
    const service = yield* SidebarProfiles.SidebarProfiles;
    yield* service.put({
      profiles: [profile("work", { name: "Work", rev: 2 })],
      memberships: [workstreamMember("billing", null, 3)],
    });
    const before = yield* service.snapshot;
    const stale = yield* service.put({
      profiles: [profile("work", { name: "Old name" })],
      memberships: [workstreamMember("billing", "work", 2)],
    });
    assert.deepEqual(stale.snapshot, before);

    yield* service.put({ profiles: [profile("work", { deletedAt: now })], memberships: [] });
    const revived = yield* service.put({
      profiles: [profile("work", { rev: 9 })],
      memberships: [],
    });
    assert.equal(revived.snapshot.profiles[0]?.deletedAt, now);
  }).pipe(Effect.scoped, Effect.provide(fixture)),
);

it.effect("saves the rest of a write when a thread is not on this server", () =>
  Effect.gen(function* () {
    const service = yield* SidebarProfiles.SidebarProfiles;
    const sql = yield* SqlClient.SqlClient;
    const elsewhere = ThreadId.make("elsewhere");
    const result = yield* service.put({
      profiles: [profile("work")],
      memberships: [threadMember(elsewhere, "work"), threadMember(threadId, "work")],
    });
    assert.deepEqual(result.missingThreadIds, [elsewhere]);
    assert.deepEqual(
      result.snapshot.memberships.map((member) => member.id),
      [threadId],
    );
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${now}`;
    assert.deepEqual((yield* service.snapshot).memberships, []);
  }).pipe(Effect.scoped, Effect.provide(fixture)),
);

it.effect("keeps a thread in its profile when it leaves the Workstream or that is deleted", () =>
  Effect.gen(function* () {
    const service = yield* SidebarProfiles.SidebarProfiles;
    const personal = yield* Personal.PersonalWorkstreams;
    yield* personal.put(workstream("billing"));
    yield* personal.put(workstream("house"));
    yield* service.put({
      profiles: [profile("work"), profile("home")],
      memberships: [
        workstreamMember("billing", "work"),
        workstreamMember("house", "home"),
        threadMember(threadId, "home", 4),
      ],
    });
    const membership = service.snapshot.pipe(
      Effect.map((snapshot) => snapshot.memberships.find((member) => member.kind === "thread")),
    );
    const first = yield* personal.assign({
      threadId,
      workstream: workstream("billing"),
      expectedRevision: 0,
    });
    assert.equal((yield* membership)?.profileId, "home");

    // Clients learn about it although no profile write happened.
    const next = yield* service.changes.pipe(
      Stream.filter((snapshot) =>
        snapshot.memberships.some((member) => member.kind === "thread" && member.rev === 5),
      ),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
    const second = yield* personal.assign({
      threadId,
      workstream: null,
      expectedRevision: first.assignment.revision,
    });
    yield* Fiber.join(next);
    assert.equal((yield* membership)?.profileId, "work");

    yield* personal.assign({
      threadId,
      workstream: workstream("house"),
      expectedRevision: second.assignment.revision,
    });
    yield* personal.put({ ...workstream("house"), deletedAt: now, rev: 2 });
    assert.equal((yield* membership)?.profileId, "home");
  }).pipe(Effect.scoped, Effect.provide(fixture)),
);

it.effect("leaves the thread's own profile alone when its Workstream had none", () =>
  Effect.gen(function* () {
    const service = yield* SidebarProfiles.SidebarProfiles;
    const personal = yield* Personal.PersonalWorkstreams;
    yield* personal.put(workstream("loose"));
    yield* service.put({
      profiles: [profile("home")],
      memberships: [threadMember(threadId, "home")],
    });
    const assigned = yield* personal.assign({
      threadId,
      workstream: workstream("loose"),
      expectedRevision: 0,
    });
    yield* personal.assign({
      threadId,
      workstream: null,
      expectedRevision: assigned.assignment.revision,
    });
    const [member] = (yield* service.snapshot).memberships;
    assert.deepEqual([member?.profileId, member?.rev], ["home", 1]);
  }).pipe(Effect.scoped, Effect.provide(fixture)),
);

it.effect("answers with a plain error where profile storage is not installed", () =>
  Effect.gen(function* () {
    const handlers = yield* sidebarProfilesRpcHandlers();
    const error = yield* handlers["sidebarProfiles.put"]({ profiles: [], memberships: [] }).pipe(
      Effect.flip,
    );
    assert.equal(error.code, "storage_unavailable");
  }),
);
