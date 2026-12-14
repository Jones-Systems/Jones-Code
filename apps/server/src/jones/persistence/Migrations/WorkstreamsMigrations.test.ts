import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { migrationManifest, runMigrations } from "../../../persistence/Migrations.ts";
import { runJonesMigrations } from "../JonesMigrationGuard.ts";
import { jonesMigrationEntries } from "../JonesMigrations.ts";
import nativeMigration from "./125_JonesWorkstreamsNative.ts";
import sourceEnrollmentsMigration from "./126_JonesWorkstreamsSourceEnrollments.ts";
import rollupAttemptsMigration from "./127_JonesWorkstreamsRollupAttempts.ts";
import peerSessionPinsMigration from "./128_JonesWorkstreamsPeerSessionPins.ts";

// Sparse Workstreams storage added after the native ledger (126-128, 158).
const memory = () => NodeSqliteClient.layer({ filename: ":memory:" });
const envelope = (ct: string) =>
  JSON.stringify({
    v: 1,
    alg: "A256GCM",
    key_id: "synthetic",
    nonce: "a".repeat(16),
    ct,
    tag: "a".repeat(24),
  });

describe("126 source enrollments", () => {
  it.effect(
    "native ledger owns only Jones objects and is sparse, immutable and replacement safe",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE auth_sessions(session_id TEXT PRIMARY KEY)`;
        yield* sql`INSERT INTO auth_sessions VALUES ('upstream-sentinel')`;
        yield* sourceEnrollmentsMigration;
        expect(yield* sql`SELECT * FROM jones_workstreams_source_enrollments`).toHaveLength(0);
        expect(
          yield* sql`PRAGMA foreign_key_list(jones_workstreams_source_enrollments)`,
        ).toHaveLength(0);
        const sealed = envelope("");
        yield* sql`INSERT INTO jones_workstreams_source_enrollments VALUES ('registry','owner','enrollment','session',${"a".repeat(64)},${sealed})`;
        for (const effect of [
          sql`DELETE FROM jones_workstreams_source_enrollments`,
          sql`UPDATE jones_workstreams_source_enrollments SET request_sha256 = ${"b".repeat(64)}`,
          sql`INSERT OR REPLACE INTO jones_workstreams_source_enrollments VALUES ('another','owner','enrollment','session',${"b".repeat(64)},${sealed})`,
          sql`INSERT INTO jones_workstreams_source_enrollments VALUES ('registry','owner','new-enrollment','session',${"b".repeat(64)},${sealed})`,
          sql`INSERT INTO jones_workstreams_source_enrollments VALUES ('registry','owner','bad','bad',${"a".repeat(64)},'{}')`,
        ])
          expect((yield* Effect.result(effect))._tag).toBe("Failure");
        expect(yield* sql`SELECT session_id FROM auth_sessions`).toEqual([
          { session_id: "upstream-sentinel" },
        ]);
        expect(yield* sql`SELECT enrollment_id FROM jones_workstreams_source_enrollments`).toEqual([
          { enrollment_id: "enrollment" },
        ]);
      }).pipe(Effect.provide(memory())),
  );
});

describe("127 rollup attempts", () => {
  it.effect(
    "127 preserves populated queue fences and rollback while separating retry attempts",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE upstream_sentinel(id TEXT PRIMARY KEY)`;
        yield* sql`INSERT INTO upstream_sentinel VALUES ('preserved')`;
        yield* nativeMigration;
        for (const [id, state, fence, failure] of [
          ["published", "dead_letter", 7, "published"],
          ["failed", "dead_letter", 3, "input_unavailable"],
          ["pending", "pending", 5, null],
          ["running", "running", 2, null],
        ] as const) {
          yield* sql`INSERT INTO jones_workstreams_rollup_queue
        (registry_instance_id,owner_id,workstream_id,manifest_sha256,state,attempt_id,fence,lease_expires_at,failure_code,failed_at,updated_at)
        VALUES ('registry','owner',${id},${"a".repeat(64)},${state},${state === "running" ? "attempt" : null},${fence},
        ${state === "running" ? "2026-10-26T12:01:00.000Z" : null},${failure},${failure ? "2026-10-26T12:00:00.000Z" : null},'2026-10-26T12:00:00.000Z')`;
        }
        const before =
          yield* sql`SELECT * FROM jones_workstreams_rollup_queue ORDER BY workstream_id`;
        const failed = yield* Effect.result(
          sql.withTransaction(
            rollupAttemptsMigration.pipe(Effect.andThen(Effect.fail("rollback probe"))),
          ),
        );
        expect(failed._tag).toBe("Failure");
        expect(
          (yield* sql<{ name: string }>`PRAGMA table_info(jones_workstreams_rollup_queue)`).some(
            (column) => column.name === "attempt_count",
          ),
        ).toBe(false);
        expect(
          yield* sql`SELECT * FROM jones_workstreams_rollup_queue ORDER BY workstream_id`,
        ).toEqual(before);

        yield* sql.withTransaction(rollupAttemptsMigration);
        const after =
          yield* sql`SELECT * FROM jones_workstreams_rollup_queue ORDER BY workstream_id`;
        expect(after.map(({ attempt_count: _attempts, ...row }) => row)).toEqual(before);
        expect(
          yield* sql`SELECT workstream_id,fence,attempt_count FROM jones_workstreams_rollup_queue ORDER BY workstream_id`,
        ).toEqual([
          { workstream_id: "failed", fence: 3, attempt_count: 3 },
          { workstream_id: "pending", fence: 5, attempt_count: 5 },
          { workstream_id: "published", fence: 7, attempt_count: 0 },
          { workstream_id: "running", fence: 2, attempt_count: 2 },
        ]);
        expect(
          (yield* Effect.result(sql`UPDATE jones_workstreams_rollup_queue SET attempt_count=-1`))
            ._tag,
        ).toBe("Failure");
        expect(
          (yield* Effect.result(
            sql`UPDATE jones_workstreams_rollup_queue SET fence=0 WHERE workstream_id='published'`,
          ))._tag,
        ).toBe("Failure");
        expect(yield* sql`SELECT * FROM upstream_sentinel`).toEqual([{ id: "preserved" }]);
        expect(
          (yield* sql`SELECT count(*) AS count FROM jones_workstreams_rollup_queue`)[0]?.count,
        ).toBe(4);
      }).pipe(Effect.provide(memory())),
  );
});

describe("128 peer session pins", () => {
  it.effect(
    "peer pins are sparse Jones-only rows, preserve issuance identity and enforce monotonic terminal transitions",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE auth_sessions(session_id TEXT PRIMARY KEY, payload TEXT)`;
        yield* sql`INSERT INTO auth_sessions VALUES ('native-session','unchanged-upstream')`;
        yield* peerSessionPinsMigration;
        expect(yield* sql`SELECT * FROM jones_workstreams_peer_session_pins`).toHaveLength(0);
        expect(
          yield* sql`PRAGMA foreign_key_list(jones_workstreams_peer_session_pins)`,
        ).toHaveLength(0);
        const first = envelope("YQ=="),
          second = envelope("Yg=="),
          third = envelope("Yw==");
        yield* sql`INSERT INTO jones_workstreams_peer_session_pins VALUES
      ('registry','owner','pin','native-session',1,'prepared','expiry','setup',${"a".repeat(64)},${first})`;
        for (const effect of [
          sql`DELETE FROM jones_workstreams_peer_session_pins`,
          sql`UPDATE jones_workstreams_peer_session_pins SET state='bound', revision=1, envelope=${second}`,
          sql`UPDATE jones_workstreams_peer_session_pins SET state='bound', revision=2, envelope=${second}, session_id='replacement'`,
          sql`UPDATE jones_workstreams_peer_session_pins SET state='bound', revision=2, envelope=${second}, owner_id='foreign-owner'`,
          sql`UPDATE jones_workstreams_peer_session_pins SET state='bound', revision=2, envelope=${second}, expires_at='extended'`,
          sql`INSERT OR REPLACE INTO jones_workstreams_peer_session_pins VALUES
        ('registry','owner','pin','native-session',1,'prepared','expiry','setup',${"a".repeat(64)},${first})`,
        ])
          expect((yield* Effect.result(effect))._tag).toBe("Failure");
        yield* sql`UPDATE jones_workstreams_peer_session_pins SET state='bound',revision=2,envelope=${second} WHERE pin_id='pin' AND revision=1`;
        expect(yield* sql`SELECT state, revision FROM jones_workstreams_peer_session_pins`).toEqual(
          [{ state: "bound", revision: 2 }],
        );
        yield* sql`UPDATE jones_workstreams_peer_session_pins SET state='revoked',revision=3,envelope=${third} WHERE pin_id='pin' AND revision=2`;
        expect(
          (yield* Effect.result(
            sql`UPDATE jones_workstreams_peer_session_pins SET state='bound',revision=4,envelope=${second}`,
          ))._tag,
        ).toBe("Failure");
        expect(yield* sql`SELECT * FROM auth_sessions`).toEqual([
          { session_id: "native-session", payload: "unchanged-upstream" },
        ]);
      }).pipe(Effect.provide(memory())),
  );
});

describe("158 workstream auto-route", () => {
  const through158 = jonesMigrationEntries.filter(([id]) => id <= 158);
  const objects = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly name: string }>`SELECT type,name,tbl_name,sql FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name`;
  });

  it.effect("158 adds only the decision table and its index, idempotently", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: migrationManifest.at(-1)![0] });
      yield* runJonesMigrations(through158.filter(([id]) => id < 158));
      const before = yield* objects;
      assert.deepStrictEqual(yield* runJonesMigrations(through158), [[158, "WorkstreamAutoRoute"]]);
      const after = yield* objects;
      assert.deepStrictEqual(
        after.filter(({ name }) => !name.startsWith("jones_workstream_auto_route")),
        before,
      );
      assert.deepStrictEqual(
        after
          .filter(({ name }) => name.startsWith("jones_workstream_auto_route"))
          .map((o) => o.name),
        ["jones_workstream_auto_route_by_thread", "jones_workstream_auto_route_decisions"],
      );
      assert.deepStrictEqual(yield* runJonesMigrations(through158), []);
    }).pipe(Effect.provide(memory())),
  );
});
