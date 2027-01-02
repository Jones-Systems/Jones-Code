import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import { migrationManifest, runMigrations } from "../../persistence/Migrations.ts";
import { runJonesMigrations } from "./JonesMigrationGuard.ts";
import { jonesMigrationEntries } from "./JonesMigrations.ts";
import isolationMigration from "./Migrations/105_JonesUpstreamReferenceIsolation.ts";

const sendReceipt = {
  command_id: "command",
  origin_namespace: "authenticated-peer:isolation",
  client_request_id: "send-request",
  request_digest: "a".repeat(64),
  thread_id: "thread",
  expected_created_at: "2026-11-16T20:00:00.000Z",
  result_json:
    '{"threadId":"thread","messageId":"message","runId":"run","status":"running","delivery":"started"}',
  recorded_at: "2026-11-16T20:14:00.000Z",
};

const memory = NodeSqliteClient.layer({ filename: ":memory:" });
const upstreamThrough = migrationManifest.at(-1)![0];

// Released Jones tables named before the jones_ prefix rule. Keep these names.
const releasedUnprefixedTables = new Set([
  "worktree_ownership_leases",
  "native_creation_automation_enrollments",
  "native_creation_intents",
  "native_creation_normalized_commands",
  "native_creation_reserved_commands",
  "native_creation_effect_facts",
  "native_creation_reserved_command_identities",
  "workstreams_native_attempts",
  "workstreams_native_enrollments",
]);
const isJonesTable = (name: string) =>
  name.startsWith("jones_") || releasedUnprefixedTables.has(name);

const rebuiltTables = [
  "workstreams_native_enrollments",
  "jones_native_creation_execution_acceptances",
  "jones_native_creation_execution_starts",
  "jones_imported_history_outcomes",
  "jones_imported_history_start_reservations",
  "jones_runtime_stop_intents",
] as const;
// The upstream ID each rebuilt table is read by, including per-command event sink reads.
const lookupKeys = {
  workstreams_native_enrollments: "session_id",
  jones_native_creation_execution_acceptances: "command_id",
  jones_native_creation_execution_starts: "effect_id",
  jones_imported_history_outcomes: "receipt_command_id",
  jones_imported_history_start_reservations: "effect_id",
  jones_runtime_stop_intents: "command_id",
} as const;
// Jones children of rebuilt tables, whose references must survive the rebuild.
const rebuiltChildren = [
  "jones_native_creation_execution_confirmations",
  "jones_native_creation_execution_holds",
  "jones_imported_history_execution_starts",
  "jones_runtime_stop_fences",
  "jones_runtime_stop_observations",
] as const;

interface SchemaObject {
  readonly type: string;
  readonly name: string;
  readonly tbl_name: string;
  readonly sql: string | null;
}

const readObjects = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<SchemaObject>`SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`;
});
const readShape = (table: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return {
      columns: yield* sql<{ readonly name: string; readonly pk: number }>`
        SELECT * FROM pragma_table_info(${table}) ORDER BY cid`,
      foreignKeys: yield* sql<{
        readonly table: string;
        readonly from: string;
        readonly to: string;
      }>`SELECT "table", "from", "to" FROM pragma_foreign_key_list(${table}) ORDER BY id, seq`,
      triggers:
        yield* sql`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ${table} ORDER BY name`,
    };
  });
const readTable = (table: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const shape = yield* readShape(table);
    const [storage] = yield* sql<{ readonly wr: number }>`
      SELECT wr FROM pragma_table_list WHERE schema = 'main' AND name = ${table}`;
    if (storage?.wr !== 1) {
      const rows = yield* sql`
        SELECT rowid AS jones_rowid, * FROM ${sql(table)} ORDER BY rowid`;
      return { ...shape, rows, withoutRowId: false };
    }
    const primaryKey = shape.columns
      .filter(({ pk }) => pk > 0)
      .toSorted((a, b) => a.pk - b.pk)
      .map(({ name }) => sql`${sql(name)}`);
    const rows = yield* sql`SELECT * FROM ${sql(table)} ORDER BY ${sql.csv(primaryKey)}`;
    return { ...shape, rows, withoutRowId: true };
  });

// Fills required columns from the live schema, so later upstream columns
// do not break the fixture.
const insertSynthetic = (table: string, values: Record<string, string | number>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const required = yield* sql<{
      readonly name: string;
      readonly type: string;
    }>`SELECT name, type FROM pragma_table_info(${table})
      WHERE "notnull" = 1 AND dflt_value IS NULL AND pk = 0`;
    const row: Record<string, string | number> = {};
    for (const { name, type } of required)
      row[name] = type.toUpperCase().includes("INT") ? 1 : `synthetic-${name}`;
    Object.assign(row, values);
    yield* sql`INSERT INTO ${sql(table)} ${sql.insert(row)}`;
  });

const sha = (char: string) => char.repeat(64);

const seedReferencedRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* insertSynthetic("auth_sessions", { session_id: "session" });
  yield* insertSynthetic("orchestration_command_receipts", { command_id: "command" });
  yield* insertSynthetic("orchestration_events", { event_id: "event", command_id: "command" });
  yield* insertSynthetic("orchestration_v2_effect_outbox", {
    effect_id: "effect",
    command_id: "command",
    thread_id: "thread",
    payload_json: "{}",
    status: "succeeded",
    // Older than the retention cutoff at the test clock's epoch start.
    completed_at: "1900-01-01T00:00:00.000Z",
  });
  yield* sql`INSERT INTO native_creation_intents VALUES (
    'claim', 'operation', 'preparation', 'command', 'thread', 'message',
    '/synthetic/project', 'branch', '/synthetic/worktree', '{}', '{}'
  )`;
  // A sparse rowid makes a renumbering rebuild visible.
  yield* sql`INSERT INTO workstreams_native_enrollments
    (rowid, enrollment_id, session_id, request_sha256, request_json, binding_json)
    VALUES (41, 'enrollment', 'session', ${sha("a")}, '{}', '{}')`;
  yield* sql`INSERT INTO jones_native_creation_execution_acceptances VALUES (
    'command', 'claim', 'thread', ${sha("b")}, ${sha("c")}, 'event', 1
  )`;
  yield* sql`INSERT INTO jones_native_creation_execution_starts VALUES (
    'effect', 'claim', 'command', 'worker', 1, 'lease', '{}', '{}'
  )`;
  yield* sql`INSERT INTO jones_native_creation_execution_confirmations VALUES ('effect', 'worker', 1, '{}', 'confirmed')`;
  yield* sql`INSERT INTO jones_imported_history_choices VALUES (
    'command', 'thread', 'session', ${sha("d")}, ${sha("e")}, ${sha("f")}, ${sha("0")}, '{}', '{}'
  )`;
  yield* sql`INSERT INTO jones_imported_history_outcomes VALUES ('command', 'command', '{}')`;
  yield* sql`INSERT INTO jones_imported_history_start_reservations VALUES (
    'effect', 'command', 'thread', 'run', 'attempt', 'provider-thread', ${sha("1")}
  )`;
  yield* sql`INSERT INTO jones_imported_history_execution_starts VALUES ('effect', '{}')`;
  yield* sql`INSERT INTO jones_runtime_stop_intents VALUES ('command', 'thread', '{}')`;
  yield* sql`INSERT INTO jones_runtime_stop_fences VALUES ('command', 'thread', 'run', 'provider-thread', 'generation')`;
  yield* sql`INSERT INTO jones_runtime_stop_observations VALUES ('command', 'started', 'unknown')`;
});

const pruneSettled = Effect.gen(function* () {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  return yield* outbox.pruneSettled;
}).pipe(Effect.provide(EffectOutbox.layer));

it.effect("migration 105 rolls back a rebuilt table when its row count changes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: upstreamThrough });
    yield* runJonesMigrations(jonesMigrationEntries.filter(([id]) => id < 105));
    yield* seedReferencedRows;
    const before = yield* readTable("workstreams_native_enrollments");
    // Fault injection drops copied rows without weakening the real transaction.
    const losingRows = new Proxy(sql, {
      get(target, property) {
        if (property !== "unsafe") return Reflect.get(target, property);
        return (statement: string) =>
          target.unsafe(
            statement.startsWith('INSERT INTO "workstreams_native_enrollments"')
              ? statement.replace("ORDER BY jones_rowid", "WHERE 0 ORDER BY jones_rowid")
              : statement,
          );
      },
    });
    const result = yield* Effect.exit(
      sql.withTransaction(
        isolationMigration.pipe(Effect.provideService(SqlClient.SqlClient, losingRows)),
      ),
    );
    assert.isTrue(Exit.isFailure(result));
    assert.deepStrictEqual(yield* readTable("workstreams_native_enrollments"), before);
  }).pipe(Effect.provide(memory)),
);

it.effect("Jones migrations leave upstream schema and ledger unchanged", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: upstreamThrough });
    const upstreamObjects = yield* readObjects;
    const upstreamTables = upstreamObjects.filter(({ type }) => type === "table");
    const upstreamShapes = yield* Effect.forEach(upstreamTables, ({ name }) => readShape(name));
    const upstreamLedger = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
    assert.isFalse(upstreamObjects.some(({ tbl_name }) => isJonesTable(tbl_name)));

    yield* runMigrations();
    const objects = yield* readObjects;
    for (const object of upstreamObjects) assert.deepInclude(objects, object);
    assert.deepStrictEqual(
      yield* Effect.forEach(upstreamTables, ({ name }) => readShape(name)),
      upstreamShapes,
    );
    assert.deepStrictEqual(
      yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
      upstreamLedger,
    );

    // Every added table, index and trigger belongs to a Jones table, so upstream
    // writes fire no Jones triggers and maintain no Jones indexes.
    const added = objects.filter(
      (object) =>
        !upstreamObjects.some(({ type, name }) => type === object.type && name === object.name),
    );
    assert.isNotEmpty(added);
    const expectedViews = {
      jones_ordinary_checkout_all_events:
        "CREATE VIEW jones_ordinary_checkout_all_events AS SELECT 'legacy' AS store,* FROM jones_ordinary_checkout_lifecycle_events UNION ALL SELECT 'process_v2' AS store,* FROM jones_ordinary_checkout_process_events",
      jones_ordinary_checkout_all_uses:
        "CREATE VIEW jones_ordinary_checkout_all_uses AS SELECT 'legacy' AS store,operation_id,admission_id,checkout_key,lease_id,owner_epoch,source_kind,effect_id,worker_id,attempt_count,claim_expires_at,producer_id,state,revision,last_event_ordinal,started_at,settled_at,NULL AS command_id,NULL AS thread_id,NULL AS run_id,NULL AS claimed_at,NULL AS request_digest FROM jones_ordinary_checkout_uses UNION ALL SELECT 'process_v2' AS store,operation_id,admission_id,checkout_key,lease_id,owner_epoch,source_kind,effect_id,worker_id,attempt_count,NULL AS claim_expires_at,NULL AS producer_id,state,revision,last_event_ordinal,started_at,settled_at,command_id,thread_id,run_id,claimed_at,request_digest FROM jones_ordinary_checkout_process_uses",
    };
    assert.deepStrictEqual(
      added
        .filter(({ type }) => type === "view")
        .map(({ name }) => name)
        .sort(),
      Object.keys(expectedViews).sort(),
    );
    for (const { type, name, tbl_name, sql: definition } of added) {
      if (type === "view") {
        assert.isTrue(
          name === "jones_ordinary_checkout_all_events" ||
            name === "jones_ordinary_checkout_all_uses",
        );
        if (
          name === "jones_ordinary_checkout_all_events" ||
          name === "jones_ordinary_checkout_all_uses"
        ) {
          assert.equal(definition?.replace(/\s+/g, " ").trim(), expectedViews[name]);
        }
        assert.equal(tbl_name, name);
      } else {
        assert.include(["table", "index", "trigger"], type, name);
        assert.isTrue(isJonesTable(tbl_name), `${type} ${name} on ${tbl_name}`);
      }
    }
    for (const { name } of added.filter(({ type }) => type === "table")) {
      for (const reference of (yield* readShape(name)).foreignKeys)
        assert.isTrue(isJonesTable(reference.table), `${name} references ${reference.table}`);
    }

    // Reopening with an upstream-only migrator, as T3 Code does, is a no-op.
    assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: upstreamThrough }), []);
    assert.deepStrictEqual(yield* readObjects, objects);
  }).pipe(Effect.provide(memory)),
);

it.effect("Jones migrations leave every upstream row unchanged with Jones links present", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: upstreamThrough });
    // Run the Jones track to its links table, then seed a link the later entries could copy.
    yield* runJonesMigrations(jonesMigrationEntries.filter(([id]) => id <= 119));
    yield* sql`INSERT INTO jones_peer_environment_links ${sql.insert({
      environment_id: "synthetic-isolation-env",
      secret_name: "peer-link-synthetic-isolation",
      label: "Synthetic",
      urls_json: '["https://synthetic-isolation.invalid"]',
      access: "auto",
      linked_at: "2026-10-01T00:00:00.000Z",
      expires_at: "2027-10-01T00:00:00.000Z",
      fenced: 1,
    })}`;
    const upstreamTables = (yield* readObjects).filter(
      ({ type, name }) => type === "table" && !isJonesTable(name),
    );
    assert.isTrue(upstreamTables.some(({ name }) => name === "peer_environment_links"));
    // Some upstream tables have no rowid, so compare each table's rows as a sorted multiset.
    const rows = Effect.forEach(upstreamTables, ({ name }) =>
      sql
        .unsafe(`SELECT * FROM "${name}"`)
        .pipe(Effect.map((found) => found.map((row) => JSON.stringify(row)).toSorted())),
    );
    const before = yield* rows;

    yield* runMigrations();

    // Schema and ledger checks alone let a Jones migration copy rows into upstream tables.
    assert.deepStrictEqual(yield* rows, before);
    assert.deepStrictEqual(yield* sql`SELECT * FROM jones_remote_send_receipts`, []);
    yield* sql`INSERT INTO jones_remote_send_receipts ${sql.insert(sendReceipt)}`;
    assert.deepStrictEqual(yield* rows, before);
    assert.deepStrictEqual(yield* sql`PRAGMA foreign_key_list(jones_remote_send_receipts)`, []);
  }).pipe(Effect.provide(memory)),
);

it.effect("upstream pruning and deletes are not blocked by Jones evidence", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* seedReferencedRows;
    yield* sql`INSERT INTO jones_workstreams_settlement_proofs VALUES ('command', 'thread', 'settle', '{}')`;
    yield* sql`INSERT INTO jones_queue_holds VALUES ('run', 'thread', 'stop', '2026-11-10T00:00:00.000Z')`;
    yield* sql`INSERT INTO jones_remote_send_receipts ${sql.insert(sendReceipt)}`;
    const retainedTables = [
      ...rebuiltTables,
      ...rebuiltChildren,
      "jones_workstreams_settlement_proofs",
      "jones_queue_holds",
      "jones_remote_send_receipts",
    ];
    const jones = yield* Effect.forEach(retainedTables, readTable);

    assert.strictEqual(yield* pruneSettled, 1);
    yield* sql`DELETE FROM orchestration_events WHERE event_id = 'event'`;
    yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id = 'command'`;
    yield* sql`DELETE FROM auth_sessions WHERE session_id = 'session'`;
    // Upstream rebuilds parent tables by dropping them, as 055 did for the outbox.
    yield* sql`DROP TABLE orchestration_command_receipts`;

    // Jones rows keep the upstream IDs as plain values; readers treat a missing
    // upstream row as absent.
    assert.deepStrictEqual(yield* Effect.forEach(retainedTables, readTable), jones);
  }).pipe(Effect.provide(memory)),
);

it.effect("migration 105 preserves released rows, rowids, triggers and Jones references", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const through105 = jonesMigrationEntries.filter(([id]) => id <= 105);
    yield* runMigrations({ toMigrationInclusive: upstreamThrough });
    yield* runJonesMigrations(jonesMigrationEntries.filter(([id]) => id < 105));
    yield* seedReferencedRows;
    const before = yield* Effect.forEach([...rebuiltTables, ...rebuiltChildren], readTable);
    // Released schema rejects upstream settled-effect pruning.
    assert.isTrue(Exit.isFailure(yield* Effect.exit(pruneSettled)));

    assert.deepStrictEqual(
      (yield* runJonesMigrations(through105)).map(([id]) => id),
      [105],
    );
    const after = yield* Effect.forEach([...rebuiltTables, ...rebuiltChildren], readTable);
    for (const [index, table] of [...rebuiltTables, ...rebuiltChildren].entries()) {
      const prior = before[index]!;
      const current = after[index]!;
      assert.deepStrictEqual(current.columns, prior.columns, table);
      assert.deepStrictEqual(current.rows, prior.rows, table);
      assert.deepStrictEqual(current.triggers, prior.triggers, table);
      assert.deepStrictEqual(
        current.foreignKeys,
        prior.foreignKeys.filter((reference) => isJonesTable(reference.table)),
        table,
      );
    }
    assert.deepStrictEqual(yield* sql`PRAGMA foreign_key_check`, []);
    // Lookups by upstream ID stay index searches, not table scans.
    for (const table of rebuiltTables) {
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN SELECT * FROM "${table}" WHERE ${lookupKeys[table]} = 'probe'`,
      );
      assert.match(plan.map(({ detail }) => detail).join("; "), /^SEARCH .* USING /, table);
    }
    for (const table of rebuiltTables) {
      assert.isTrue(Exit.isFailure(yield* Effect.exit(sql.unsafe(`DELETE FROM "${table}"`))));
    }
    assert.strictEqual(yield* pruneSettled, 1);
    assert.deepStrictEqual(yield* runJonesMigrations(through105), []);
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "physical evidence upgrades after released migration 107 without rewriting its ledger",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: upstreamThrough });
      yield* runJonesMigrations(jonesMigrationEntries.filter(([id]) => id <= 107));
      const released = yield* sql`SELECT * FROM jones_sql_migrations ORDER BY migration_id`;
      assert.strictEqual(
        released.find((row) => row.migration_id === 107)?.name,
        "WorkstreamsSettlementProofs",
      );
      const upstreamLedger = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      assert.deepStrictEqual(yield* runJonesMigrations(jonesMigrationEntries), [
        [108, "PhysicalProcessEvidence"],
        [109, "OrdinaryCheckoutLifecycle"],
        [110, "ThreadLookupIndexes"],
        [111, "ClientSettlementCommands"],
        [112, "ClientLaunchRequests"],
        [114, "SelfSettlementProjectItems"],
        [115, "ScheduledWebhookPendingRuns"],
        [116, "RemoteAdmission"],
        [117, "RemoteDelegationIntents"],
        [118, "RemoteAdmissionIntegration"],
        [119, "PeerEnvironmentLinks"],
        [120, "SettlementRestores"],
        [121, "RemoteTaskObservations"],
        [122, "ThreadLinks"],
        [123, "WorkspaceLifecycle"],
        [124, "TaskContinuations"],
        [129, "CodexFailover"],
        [130, "ThreadTitleRefinement"],
        [132, "OwnerSelections"],
        [133, "ThreadResultDependencies"],
        [134, "GoalContinuity"],
        [135, "IdleWorktreeAdmission"],
        [136, "WorkspaceProvenance"],
        [137, "NativeCreationLeaseRenewal"],
        [138, "WorkspaceRetirement"],
        [139, "ConversationWorkspace"],
        [140, "WorkstreamsNative"],
        [141, "WorkstreamsSourceEnrollments"],
        [142, "WorkstreamsRollupAttempts"],
        [143, "WorkstreamsPeerSessionPins"],
        [144, "WorkstreamsMemberBindings"],
        [145, "WorkstreamsForwardReceipts"],
        [146, "SettlementOriginRetention"],
        [147, "QueueHolds"],
        [148, "NativeExecutionProcessCustody"],
        [149, "OrdinaryCheckoutProcessCustody"],
        [150, "AuthSessionClientMetadata"],
        [151, "WorkspaceRuntimeUses"],
        [152, "PeerLinksAdoption"],
        [153, "PersonalWorkstreams"],
        [154, "StartRefusals"],
        [155, "PeerWakeObligations"],
        [156, "WorkspaceDutyLifetimes"],
        [157, "RemoteAdmissionReview"],
        [158, "WorkstreamAutoRoute"],
        [159, "WorkstreamLifecycleRevision"],
        [160, "WorkstreamSnooze"],
        [161, "WorkstreamNameIcons"],
        [162, "OrdinaryPreparation"],
        [163, "RemoteSendReceipts"],
        [164, "LegacyBootstrap"],
        [165, "RequestManagement"],
        [166, "TaskFolderTeardown"],
        [167, "WorkflowAgentJournal"],
        [168, "PersonalWorkstreamFleet"],
        [169, "PreparedStartCheckouts"],
        [170, "DiscardedSteerBatches"],
        [171, "WakeSteerOutcomes"],
        [172, "DelegatedLaunchFences"],
        [173, "TaskOwnedStops"],
        [174, "TaskStopAttempts"],
        [175, "ProjectRootRecovery"],
        [176, "AutoAccountBindings"],
        [177, "DirectRemoteChildSends"],
        [178, "RemoteAdmissionQuestionAnswers"],
        [179, "ThreadLinkMirrorRevision"],
        [180, "PeerLinkSourceReadGrants"],
        [181, "SlotPools"],
        [182, "WorkstreamRoutedUnseen"],
        [183, "UserResponseRequestCancellations"],
        [184, "WorktreePublish"],
        [185, "DispatcherSlots"],
        [186, "IngressProvenanceGuardHolds"],
        [187, "AccountRoutingPolicies"],
        [188, "AccountRoutingProvenance"],
        [189, "DispatcherFailover"],
        [190, "UsageLimitRecovery"],
        [191, "HistoryMirrorControlPlane"],
        [192, "UnreleasedWorkspaceClaims"],
        [193, "LinkedSendOrigins"],
        [194, "LinkedSendRejections"],
        [195, "WorkstreamAlwaysShow"],
        [196, "ThreadChecklists"],
        [197, "IngressProvenanceThreadIndex"],
        [198, "RemoteDelegationTaskIndex"],
        [199, "ThreadChecklistsMulti"],
        [200, "WorkstreamDescriptions"],
        [201, "ReactiveAccountLimits"],
        [202, "SidebarProfiles"],
        [205, "RemoteDelegationKeyIndexes"],
        [206, "DispatcherRecoveries"],
        [207, "DispatcherRuns"],
        [208, "ScheduledTaskMainStatus"],
        [212, "ClaudeBillingReadings"],
        [213, "ClaudeAccountLinks"],
        [216, "SelfSettlementAnswers"],
        [217, "ThreadChecklistDetails"],
        [218, "UnofferedClaudePrompts"],
        [219, "BulletproofTimers"],
        [221, "SidebarProfileIcons"],
        [222, "AnswerRecovery"],
        [223, "RefusedStarts"],
        [224, "ThreadChecklistSubtasks"],
        [225, "ErrorDesk"],
        [226, "ErrorDeskFixes"],
        [227, "ErrorDeskFixers"],
        [228, "CodexGoalRestarts"],
        [229, "MessageAccountChoices"],
      ]);
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM jones_sql_migrations WHERE migration_id <= 107 ORDER BY migration_id`,
        released,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
        upstreamLedger,
      );
      assert.deepStrictEqual(yield* sql`SELECT * FROM jones_physical_process_evidence`, []);
      assert.deepStrictEqual(
        yield* sql`PRAGMA foreign_key_list('jones_physical_process_evidence')`,
        [],
      );
      assert.deepStrictEqual(yield* runJonesMigrations(jonesMigrationEntries), []);
    }).pipe(Effect.provide(memory)),
);

it.effect("137 preserves canonical and historical starts with upstream isolation intact", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: upstreamThrough });
    yield* runJonesMigrations(jonesMigrationEntries.filter(([id]) => id <= 136));
    yield* seedReferencedRows;
    const expiry = "2026-11-05T12:00:30.000Z";
    yield* sql`INSERT INTO jones_native_creation_execution_starts
      (rowid, effect_id, claim_id, command_id, worker_id, expected_attempt, lease_expires_at, reference_json, fact_json)
      VALUES (401, 'canonical-effect', 'claim', 'command', 'worker', 1, ${expiry}, '{}', '{}')`;
    const trigger = "jones_native_creation_execution_starts_no_update";
    const before = yield* readObjects;
    const tables = [...rebuiltTables, ...rebuiltChildren];
    const rows = yield* Effect.forEach(tables, (table) =>
      readTable(table).pipe(
        Effect.map(({ triggers, ...data }) => ({
          ...data,
          triggers: triggers.filter((row) => row.name !== trigger),
        })),
      ),
    );
    const upstream = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
    assert.deepStrictEqual(
      yield* runJonesMigrations(jonesMigrationEntries.filter(([id]) => id <= 137)),
      [[137, "NativeCreationLeaseRenewal"]],
    );
    assert.deepStrictEqual(
      (yield* readObjects).filter(({ name }) => name !== trigger),
      before.filter(({ name }) => name !== trigger),
    );
    assert.deepStrictEqual(
      yield* Effect.forEach(tables, (table) =>
        readTable(table).pipe(
          Effect.map(({ triggers, ...data }) => ({
            ...data,
            triggers: triggers.filter((row) => row.name !== trigger),
          })),
        ),
      ),
      rows,
    );
    assert.deepStrictEqual(
      yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
      upstream,
    );
    assert.deepStrictEqual(
      yield* sql`UPDATE jones_native_creation_execution_starts
      SET lease_expires_at = '2026-11-05T12:00:30.001Z' WHERE effect_id = 'canonical-effect'
      RETURNING rowid AS retained_rowid`,
      [{ retained_rowid: 401 }],
    );
    assert.isTrue(
      Exit.isFailure(
        yield* Effect.exit(sql`UPDATE jones_native_creation_execution_starts
      SET lease_expires_at = '2026-11-05T12:00:30.001Z' WHERE effect_id = 'effect'`),
      ),
    );
    assert.strictEqual(yield* pruneSettled, 1);
    yield* sql`DELETE FROM orchestration_events WHERE event_id = 'event'`;
    yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id = 'command'`;
    yield* sql`DROP TABLE orchestration_command_receipts`;
    assert.deepStrictEqual(yield* sql`PRAGMA foreign_key_check`, []);
    assert.deepStrictEqual(
      yield* sql`SELECT lease_expires_at FROM jones_native_creation_execution_starts
      WHERE effect_id = 'effect'`,
      [{ lease_expires_at: "lease" }],
    );
  }).pipe(Effect.provide(memory)),
);

it.effect("upstream migration 63 preserves Jones rows and durable settlement proofs", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* runMigrations({ toMigrationInclusive: 62 });
    // This exercises current-service upstream isolation: install the complete
    // Jones manifest before snapshotting its schema, rows and settlement ledger.
    yield* runJonesMigrations(jonesMigrationEntries);
    yield* seedReferencedRows;
    const proof = JSON.stringify({
      receipt: {
        commandId: "settle-command",
        aggregateKind: "thread",
        aggregateId: "thread",
        commandType: "thread.settle",
        acceptedAt: "2026-01-01T00:00:00.000Z",
        resultSequence: 1,
        status: "accepted",
      },
      events: [
        {
          eventId: "settle-event",
          commandId: "settle-command",
          aggregateKind: "thread",
          aggregateId: "thread",
          sequence: 1,
          type: "thread.settled",
          occurredAt: "2026-01-01T00:00:00.000Z",
          applicationEventVersion: 2,
        },
      ],
    });
    yield* sql`INSERT INTO jones_workstreams_settlement_proofs VALUES
      ('settle-command', 'thread', 'settle', ${proof})`;
    yield* sql`INSERT INTO jones_workflow_agent_journal (run_id, kind, name, binding)
      VALUES ('workflow-run', 'turn', 'linked-turn', 'pairing-generation')`;
    yield* sql`INSERT INTO projection_thread_messages
      (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
      VALUES ('legacy-message', 'thread', 'user', 'retained transcript', 0, '2026-01-01', '2026-01-01')`;
    const tables = (yield* readObjects)
      .filter(({ type, name }) => type === "table" && isJonesTable(name))
      .map(({ name }) => name);
    const before = yield* Effect.forEach(tables, readTable);
    const upstreamLedger = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
    yield* runMigrations();
    assert.deepStrictEqual(yield* Effect.forEach(tables, readTable), before);
    assert.deepStrictEqual(
      yield* sql`SELECT * FROM effect_sql_migrations WHERE migration_id <= 62 ORDER BY migration_id`,
      upstreamLedger,
    );
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN
        ('projection_thread_activities', 'projection_turns', 'projection_thread_proposed_plans',
         'projection_pending_approvals', 'projection_state', 'checkpoint_diff_blobs')`,
      [],
    );
    assert.deepStrictEqual(yield* sql`SELECT text FROM projection_thread_messages`, [
      { text: "retained transcript" },
    ]);
    assert.deepStrictEqual(yield* sql`PRAGMA foreign_key_check`, []);
  }).pipe(Effect.provide(memory)),
);
