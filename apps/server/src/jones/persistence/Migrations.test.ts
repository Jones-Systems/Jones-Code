import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { jonesMigrationEntries } from "./JonesMigrations.ts";
import { runJonesMigrations } from "./JonesMigrationGuard.ts";
import { migrationManifest, runMigrations } from "../../persistence/Migrations.ts";
import Jones001 from "./Migrations/001_JonesWorktreeOwnershipLeases.ts";
import Jones002 from "./Migrations/002_JonesProjectionThreadRuntimeIdentity.ts";
import Jones003 from "./Migrations/003_JonesNativeCreationIntents.ts";
import Jones004 from "./Migrations/004_JonesNativeCreationCommandIdentities.ts";
import Jones005 from "./Migrations/005_JonesWorkstreamsNativeAttempts.ts";
import Jones006 from "./Migrations/006_JonesWorkstreamsProviderEnrollments.ts";

const memory = NodeSqliteClient.layer({ filename: ":memory:" });
const originals = [
  [1, "WorktreeOwnershipLeases", Jones001],
  [2, "ProjectionThreadRuntimeIdentity", Jones002],
  [3, "NativeCreationIntents", Jones003],
  [4, "NativeCreationCommandIdentities", Jones004],
  [5, "WorkstreamsNativeAttempts", Jones005],
  [6, "WorkstreamsProviderEnrollments", Jones006],
] as const;
// Released builds of 002 added this upstream column; the identity now has no effect.
const released002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE projection_thread_sessions ADD COLUMN runtime_identity_json TEXT`;
});
const releasedEffects = originals.map(
  ([id, name, migration]) => [id, name, id === 2 ? released002 : migration] as const,
);
const names = originals.map(([migration_id, name]) => ({ migration_id, name }));
const foreignV2Names = [
  "V2NativeAcceptance",
  "DeletionWorktreeAdmission",
  "OrdinaryCheckoutOwnership",
  "AttachmentCleanup",
  "OrdinaryCheckoutExecutionLifetime",
  "ImportedApplicationAttachments",
  "CommandNormalizationWitness",
];
const readLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`SELECT migration_id, name, created_at FROM jones_sql_migrations ORDER BY migration_id`;
});
const readSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly type: string;
    readonly name: string;
    readonly sql: string | null;
  }>`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`;
});

const seedLegacy = (prefix = 6) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 54 });
    yield* sql`CREATE TABLE jones_sql_migrations (
    migration_id integer PRIMARY KEY NOT NULL,
    created_at datetime NOT NULL DEFAULT current_timestamp,
    name VARCHAR(255) NOT NULL
  )`;
    for (const [id, name, migration] of releasedEffects.slice(0, prefix)) {
      yield* migration;
      yield* sql`INSERT INTO jones_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
    }
  });

const futureMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_future_probe (value TEXT NOT NULL)`;
  yield* sql`INSERT INTO jones_future_probe VALUES ('applied')`;
});
const futureEntries = [...originals, [100, "FutureProbe", futureMigration] as const];
// An upstream limit at the newest upstream migration leaves only Jones work pending.
const latestUpstreamMigration = Math.max(...migrationManifest.map(([id]) => id));

it.effect(
  "runs every upstream migration, the six released Jones effects and receiving native execution once",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(yield* runMigrations(), migrationManifest);
      assert.deepStrictEqual(
        yield* sql`SELECT migration_id, name FROM jones_sql_migrations WHERE migration_id < 100 ORDER BY migration_id`,
        names,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`,
        migrationManifest.map(([migration_id, name]) => ({ migration_id, name })),
      );
      assert.isFalse(
        (yield* sql<{ readonly name: string }>`PRAGMA table_info(projection_thread_sessions)`).some(
          ({ name }) => name === "runtime_identity_json",
        ),
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
      'worktree_ownership_leases', 'native_creation_intents', 'native_creation_reserved_command_identities',
      'workstreams_native_attempts', 'workstreams_native_enrollments'
    ) ORDER BY name`,
        [
          { name: "native_creation_intents" },
          { name: "native_creation_reserved_command_identities" },
          { name: "workstreams_native_attempts" },
          { name: "workstreams_native_enrollments" },
          { name: "worktree_ownership_leases" },
        ],
      );
      const ledger = yield* readLedger;
      const schema = yield* readSchema;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* readLedger, ledger);
      assert.deepStrictEqual(yield* readSchema, schema);
      yield* sql`INSERT INTO workstreams_native_attempts VALUES (
      'owner', 'principal', 'command', '{}', ${"a".repeat(64)}, ${"b".repeat(64)}, '{}', 'native', 'created', NULL
    )`;
      yield* sql`UPDATE workstreams_native_attempts SET dispatch_started_at = 'started'`;
      assert.ok(
        Exit.isFailure(
          yield* Effect.exit(
            sql`UPDATE workstreams_native_attempts SET dispatch_started_at = 'again'`,
          ),
        ),
      );
      yield* sql`INSERT INTO native_creation_automation_enrollments VALUES ('session', 'enrolled')`;
      assert.ok(
        Exit.isFailure(yield* Effect.exit(sql`DELETE FROM native_creation_automation_enrollments`)),
      );
    }).pipe(Effect.provide(memory)),
);

it.effect.each([0, 1, 2, 3, 4, 5, 6])(
  "preserves released upstream-54 / Jones-%i history while filling the exact prefix",
  (prefix) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedLegacy(prefix);
      const before = yield* readLedger;
      if (prefix > 0) {
        yield* sql`INSERT INTO worktree_ownership_leases VALUES (
          '/synthetic/worktree', 'lease', 'thread', 'incarnation', 'branch', 1, 2, 3
        )`;
      }
      if (prefix >= 3) {
        yield* sql`INSERT INTO native_creation_intents VALUES (
          'claim', 'operation', 'preparation', 'command', 'thread', 'message',
          '/synthetic/project', 'branch', '/synthetic/worktree', '{}', '{}'
        )`;
      }
      if (prefix >= 5) {
        yield* sql`INSERT INTO workstreams_native_attempts VALUES (
          'owner', 'principal', 'command', '{}', ${"a".repeat(64)}, ${"b".repeat(64)}, '{}', 'native', 'created', NULL
        )`;
      }
      const intents = prefix >= 3 ? yield* sql`SELECT * FROM native_creation_intents` : [];
      const attempts = prefix >= 5 ? yield* sql`SELECT * FROM workstreams_native_attempts` : [];
      const oldSchema = yield* sql`SELECT type, name, sql FROM sqlite_master
        WHERE name LIKE 'native_creation_%' OR name LIKE 'workstreams_%' OR name LIKE '%worktree_ownership%' ORDER BY name`;
      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id > 54),
      );
      assert.deepStrictEqual((yield* readLedger).slice(0, prefix), before);
      assert.deepStrictEqual(
        yield* sql`SELECT migration_id, name FROM jones_sql_migrations WHERE migration_id < 100 ORDER BY migration_id`,
        names,
      );
      // 105 rebuilds this table without its upstream reference; UpstreamIsolation.test.ts
      // covers that shape. Its triggers keep their released text.
      for (const row of oldSchema.filter(
        ({ type, name }) => type !== "table" || name !== "workstreams_native_enrollments",
      )) {
        assert.ok(
          (yield* readSchema).some(
            (current) => current.name === row.name && current.sql === row.sql,
          ),
        );
      }
      if (prefix > 0) {
        assert.deepStrictEqual(yield* sql`SELECT * FROM worktree_ownership_leases`, [
          {
            resource_path: "/synthetic/worktree",
            lease_id: "lease",
            owner_thread_id: "thread",
            owner_incarnation: "incarnation",
            branch: "branch",
            acquired_at_ms: 1,
            renewed_at_ms: 2,
            expires_at_ms: 3,
          },
        ]);
      }
      if (prefix >= 3)
        assert.deepStrictEqual(yield* sql`SELECT * FROM native_creation_intents`, intents);
      if (prefix >= 5)
        assert.deepStrictEqual(yield* sql`SELECT * FROM workstreams_native_attempts`, attempts);
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(memory)),
);

it.effect("preserves applied lookup 007 and still applies a registered future migration", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedLegacy();
    yield* sql`CREATE INDEX IF NOT EXISTS idx_orch_events_thread_creation_lookup
      ON orchestration_events (stream_id, sequence DESC, event_id)
      WHERE aggregate_kind = 'thread' AND event_type = 'thread.created'`;
    yield* sql`INSERT INTO jones_sql_migrations (migration_id, name) VALUES (7, 'ThreadCreationLookupIndex')`;
    const before = yield* readLedger;
    const index =
      yield* sql`SELECT sql FROM sqlite_master WHERE name = 'idx_orch_events_thread_creation_lookup'`;
    // Keep the original FutureProbe fixture isolated from the installed receiving migration 100.
    yield* runJonesMigrations(originals);
    assert.deepStrictEqual(yield* readLedger, before);
    assert.deepStrictEqual(yield* runJonesMigrations(futureEntries), [[100, "FutureProbe"]]);
    assert.deepStrictEqual(yield* runJonesMigrations(futureEntries), []);
    assert.deepStrictEqual((yield* readLedger).slice(0, 7), before);
    assert.deepStrictEqual(
      yield* sql`SELECT sql FROM sqlite_master WHERE name = 'idx_orch_events_thread_creation_lookup'`,
      index,
    );
    assert.deepStrictEqual(yield* sql`SELECT * FROM jones_future_probe`, [{ value: "applied" }]);
  }).pipe(Effect.provide(memory)),
);

it.effect.each([5, 7])(
  "preserves known foreign V2 history prefix %i and nonempty foreign tables",
  (foreignPrefix) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedLegacy();
      // Exact table DDL from #91 09ead6ea, 007_JonesV2NativeAcceptance.ts.
      // This fixture tests inert preservation, not adoption of the foreign feature.
      yield* sql`CREATE TABLE orchestration_v2_provider_runtime_evidence (
        thread_id TEXT PRIMARY KEY NOT NULL,
        provider_thread_id TEXT NOT NULL,
        provider_session_id TEXT NOT NULL,
        provider_instance_id TEXT NOT NULL,
        driver TEXT NOT NULL,
        native_thread_id TEXT,
        runtime_generation TEXT NOT NULL,
        evidence_revision INTEGER NOT NULL CHECK(evidence_revision > 0),
        observation_json TEXT CHECK(observation_json IS NULL OR json_valid(observation_json)),
        registered_at TEXT NOT NULL
      )`;
      yield* sql`INSERT INTO orchestration_v2_provider_runtime_evidence VALUES (
        'thread', 'provider-thread', 'provider-session', 'provider-instance', 'codex',
        'native-thread', 'generation', 1, '{}', 'registered'
      )`;
      for (const [offset, name] of foreignV2Names.slice(0, foreignPrefix).entries()) {
        yield* sql`INSERT INTO jones_sql_migrations (migration_id, name) VALUES (${offset + 7}, ${name})`;
      }
      const before = yield* readLedger;
      const rows = yield* sql`SELECT * FROM orchestration_v2_provider_runtime_evidence`;
      const schema =
        yield* sql`SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_provider_runtime_evidence'`;
      const logs: Array<unknown> = [];
      const logger = Logger.make<unknown, void>(({ message }) => {
        logs.push(...(Array.isArray(message) ? message : [message]));
      });
      yield* runJonesMigrations(originals).pipe(Effect.provide(Logger.layer([logger])));
      assert.include(
        logs,
        "Preserving known foreign Jones migration history without adopting its features",
      );
      assert.deepStrictEqual(yield* readLedger, before);
      assert.deepStrictEqual(yield* runJonesMigrations(futureEntries), [[100, "FutureProbe"]]);
      assert.deepStrictEqual((yield* readLedger).slice(0, before.length), before);
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM orchestration_v2_provider_runtime_evidence`,
        rows,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_provider_runtime_evidence'`,
        schema,
      );
    }).pipe(Effect.provide(memory)),
);

it.effect.each([
  [
    "mismatched original name",
    "UPDATE jones_sql_migrations SET name = 'Wrong' WHERE migration_id = 2",
  ],
  [
    "unknown foreign name",
    "INSERT INTO jones_sql_migrations (migration_id, name) VALUES (7, 'Unknown')",
  ],
  [
    "unknown reserved ID",
    "INSERT INTO jones_sql_migrations (migration_id, name) VALUES (99, 'Unknown')",
  ],
  ["missing original prefix", "DELETE FROM jones_sql_migrations WHERE migration_id = 3"],
  [
    "foreign gap",
    "INSERT INTO jones_sql_migrations (migration_id, name) VALUES (8, 'DeletionWorktreeAdmission')",
  ],
  [
    "mixed foreign chains",
    "INSERT INTO jones_sql_migrations (migration_id, name) VALUES (7, 'ThreadCreationLookupIndex'), (8, 'DeletionWorktreeAdmission')",
  ],
  [
    "unknown rebuild ID",
    "INSERT INTO jones_sql_migrations (migration_id, name) VALUES (101, 'Unregistered')",
  ],
] as const)("fails closed before Jones writes for %s", ([_label, corrupt]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedLegacy();
    yield* runMigrations({ toMigrationInclusive: latestUpstreamMigration });
    yield* sql.unsafe(corrupt);
    const before = yield* readLedger;
    const schema = yield* readSchema;
    const result = yield* Effect.exit(runMigrations());
    assert.ok(Exit.isFailure(result));
    if (Exit.isFailure(result))
      assert.include(Cause.pretty(result.cause), "Jones migration history");
    assert.deepStrictEqual(yield* readLedger, before);
    assert.deepStrictEqual(yield* readSchema, schema);
    const future = yield* Effect.exit(runJonesMigrations(futureEntries));
    assert.ok(Exit.isFailure(future));
    assert.deepStrictEqual(yield* readLedger, before);
    assert.deepStrictEqual(yield* readSchema, schema);
  }).pipe(Effect.provide(memory)),
);

// Released ff200fca manifest: later production additions must not move this fixture.
const released130Identities = [
  [1, "WorktreeOwnershipLeases"],
  [2, "ProjectionThreadRuntimeIdentity"],
  [3, "NativeCreationIntents"],
  [4, "NativeCreationCommandIdentities"],
  [5, "WorkstreamsNativeAttempts"],
  [6, "WorkstreamsProviderEnrollments"],
  [100, "NativeCreationExecution"],
  [101, "NativeWorkspacePreparation"],
  [102, "ImportedHistoryChoices"],
  [103, "RuntimeStop"],
  [104, "DeletionAdmission"],
  [105, "UpstreamReferenceIsolation"],
  [106, "PlannedUpdateContinuity"],
  [107, "WorkstreamsSettlementProofs"],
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
] as const;

it.effect("a released 130 database refuses late 125 and applies appended 131 exactly once", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const released130Entries = released130Identities.map(([id, name]) => {
      const entry = jonesMigrationEntries.find(
        ([currentId, currentName]) => currentId === id && currentName === name,
      );
      assert.isDefined(entry, `Released identity ${id}_${name} must remain registered`);
      return entry!;
    });
    yield* runMigrations({ toMigrationInclusive: latestUpstreamMigration });
    assert.deepStrictEqual(yield* runJonesMigrations(released130Entries), released130Identities);
    const retainedAt = "2026-09-01T00:00:00.000Z";
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES ('retained-title', 'synthetic-project', 'Retained title', 'codex', 'full-access',
      'default', ${retainedAt}, ${retainedAt}, '{}')`;
    yield* sql`INSERT INTO jones_thread_title_refinement VALUES ('retained-title', '{"status":"sufficient","title":"Retained title"}')`;
    const ledger = yield* readLedger;
    const schema = yield* readSchema;
    const title = yield* sql`SELECT * FROM orchestration_v2_projection_threads`;
    const refinement = yield* sql`SELECT * FROM jones_thread_title_refinement`;
    const late = yield* Effect.exit(
      runJonesMigrations(
        [...released130Entries, [125, "SyntheticLateAddition", futureMigration] as const].toSorted(
          ([left], [right]) => left - right,
        ),
      ),
    );
    assert.isTrue(Exit.isFailure(late));
    if (Exit.isFailure(late))
      assert.include(Cause.pretty(late.cause), "missing rebuild migration 125 before 129");
    assert.deepStrictEqual(yield* readLedger, ledger);
    assert.deepStrictEqual(yield* readSchema, schema);
    assert.deepStrictEqual(yield* sql`SELECT * FROM orchestration_v2_projection_threads`, title);
    assert.deepStrictEqual(yield* sql`SELECT * FROM jones_thread_title_refinement`, refinement);
    const appended = [...released130Entries, [131, "SyntheticAppend", futureMigration] as const];
    assert.deepStrictEqual(yield* runJonesMigrations(appended), [[131, "SyntheticAppend"]]);
    const after = yield* readLedger;
    assert.deepStrictEqual(after.slice(0, ledger.length), ledger);
    assert.strictEqual(after.length, ledger.length + 1);
    assert.deepStrictEqual(yield* runJonesMigrations(appended), []);
    assert.deepStrictEqual(yield* readLedger, after);
    assert.deepStrictEqual(yield* sql`SELECT * FROM jones_future_probe`, [{ value: "applied" }]);
    assert.deepStrictEqual(yield* sql`SELECT * FROM orchestration_v2_projection_threads`, title);
    assert.deepStrictEqual(yield* sql`SELECT * FROM jones_thread_title_refinement`, refinement);
  }).pipe(Effect.provide(memory)),
);

const released135Identities = [
  ...released130Identities,
  [132, "OwnerSelections"],
  [133, "ThreadResultDependencies"],
  [134, "GoalContinuity"],
  [135, "IdleWorktreeAdmission"],
] as const;

it.effect(
  "the fixed released 135 runner upgrades retained native facts once without changing upstream",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const released = released135Identities.map(([id, name]) => {
        const entry = jonesMigrationEntries.find(
          ([currentId, currentName]) => currentId === id && currentName === name,
        );
        assert.isDefined(entry, `Released identity ${id}_${name} must remain registered`);
        return entry!;
      });
      yield* runMigrations({ toMigrationInclusive: latestUpstreamMigration });
      assert.deepStrictEqual(yield* runJonesMigrations(released), released135Identities);
      yield* sql`INSERT INTO native_creation_intents VALUES (
      'claim', 'operation', 'preparation', 'command', 'thread', 'message',
      '/synthetic/project', 'branch', '/synthetic/worktree', '{}', '{}'
    )`;
      yield* sql`INSERT INTO jones_native_creation_execution_acceptances VALUES (
      'command', 'claim', 'thread', ${"a".repeat(64)}, ${"b".repeat(64)}, 'event', 1
    )`;
      yield* sql`INSERT INTO jones_native_creation_execution_starts
      (rowid, effect_id, claim_id, command_id, worker_id, expected_attempt, lease_expires_at, reference_json, fact_json)
      VALUES (401, 'effect', 'claim', 'command', 'worker', 1, '2026-11-05T12:00:30.000Z', '{}', '{}')`;
      const before = yield* readLedger;
      const upstream = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      const facts =
        yield* sql`SELECT rowid AS retained_rowid, * FROM jones_native_creation_execution_starts`;
      const trigger = yield* sql`SELECT sql FROM sqlite_master
      WHERE name = 'jones_native_creation_execution_starts_no_update'`;
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(sql`UPDATE jones_native_creation_execution_starts
      SET lease_expires_at = '2026-11-05T12:00:40.000Z'`),
        ),
      );
      // No upstream migration is pending; full startup still applies the Jones tail.
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual((yield* readLedger).slice(0, before.length), before);
      assert.deepStrictEqual(
        (yield* readLedger).map(({ migration_id, name }) => [migration_id, name]),
        [
          ...released135Identities.map(([id, name]) => [id, name]),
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
          [217, "CodexGoalRestarts"],
          [218, "MessageAccountChoices"],
        ],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
        upstream,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT rowid AS retained_rowid, * FROM jones_native_creation_execution_starts`,
        facts,
      );
      assert.notDeepEqual(
        yield* sql`SELECT sql FROM sqlite_master
      WHERE name = 'jones_native_creation_execution_starts_no_update'`,
        trigger,
      );
      assert.deepStrictEqual(yield* runJonesMigrations(jonesMigrationEntries), []);
      const after = yield* readLedger;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* readLedger, after);
    }).pipe(Effect.provide(memory)),
);

it.effect("rejects a future ledger gap instead of skipping a pending lower registered ID", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedLegacy();
    yield* sql`INSERT INTO jones_sql_migrations (migration_id, name) VALUES (101, 'LaterProbe')`;
    const before = yield* readLedger;
    const result = yield* Effect.exit(
      runJonesMigrations([...futureEntries, [101, "LaterProbe", Effect.void]]),
    );
    assert.ok(Exit.isFailure(result));
    assert.deepStrictEqual(yield* readLedger, before);
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM sqlite_master WHERE name = 'jones_future_probe'`,
      [],
    );
  }).pipe(Effect.provide(memory)),
);

it.effect("a database at 216 adds goal restarts and then backfills message account choices", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const through = (limit: number) => jonesMigrationEntries.filter(([id]) => id <= limit);
    yield* runMigrations({ toMigrationInclusive: latestUpstreamMigration });
    yield* runJonesMigrations(through(216));
    // That release already knew which queued messages had inherited their account.
    yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider,
        status, requested_at, payload_json)
      VALUES ('run-inherited', 'thread', 1, 'codex', 'queued', '2026-12-01T00:00:00.000Z',
        '{"userMessageId":"message-inherited"}'),
        ('run-picked', 'thread', 2, 'codex', 'queued', '2026-12-01T00:00:00.000Z',
        '{"userMessageId":"message-picked"}')`;
    yield* sql`INSERT INTO jones_codex_failover_queued_runs
      (run_id, thread_id, inherited_at, updated_at) VALUES ('run-inherited', 'thread',
        '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z')`;
    assert.deepStrictEqual(yield* runJonesMigrations(through(217)), [[217, "CodexGoalRestarts"]]);
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM sqlite_master
        WHERE name IN ('jones_codex_goal_restarts', 'jones_message_account_choices')`,
      [{ name: "jones_codex_goal_restarts" }],
    );
    assert.deepStrictEqual(yield* runJonesMigrations(through(218)), [
      [218, "MessageAccountChoices"],
    ]);
    assert.deepStrictEqual(
      yield* sql`SELECT message_id, thread_id, choice, updated_at FROM jones_message_account_choices`,
      [
        {
          message_id: "message-inherited",
          thread_id: "thread",
          choice: "inherited",
          updated_at: "2026-12-02T00:00:00.000Z",
        },
      ],
    );
    assert.deepStrictEqual(yield* runJonesMigrations(through(218)), []);
    assert.deepStrictEqual(yield* runMigrations(), []);
  }).pipe(Effect.provide(memory)),
);

it.effect("an explicit upstream limit leaves absent and invalid Jones history untouched", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    assert.deepStrictEqual(
      yield* runMigrations({ toMigrationInclusive: latestUpstreamMigration }),
      migrationManifest,
    );
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM sqlite_master WHERE name = 'jones_sql_migrations' OR name = 'worktree_ownership_leases'`,
      [],
    );
    yield* sql`CREATE TABLE jones_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)`;
    yield* sql`INSERT INTO jones_sql_migrations VALUES (99, 'Unknown')`;
    const before = yield* sql`SELECT * FROM jones_sql_migrations`;
    assert.deepStrictEqual(
      yield* runMigrations({ toMigrationInclusive: latestUpstreamMigration }),
      [],
    );
    assert.deepStrictEqual(yield* sql`SELECT * FROM jones_sql_migrations`, before);
  }).pipe(Effect.provide(memory)),
);

const encodePreexistingRuntimeIdentity = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ runtimeGeneration: Schema.String })),
);

it.effect("leaves bounded upstream replay untouched and thread sessions in upstream shape", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 54 });
    const before = yield* sql<{ name: string }>`PRAGMA table_info(projection_thread_sessions)`;
    assert.isFalse(before.some((column) => column.name === "runtime_identity_json"));
    assert.deepEqual(
      yield* sql`SELECT name FROM sqlite_master WHERE name = 'jones_sql_migrations'`,
      [],
    );
    yield* sql`INSERT INTO projection_thread_sessions
      (thread_id, status, provider_name, runtime_mode, updated_at)
      VALUES ('old-session', 'ready', 'codex', 'full-access', '2026-09-01T00:00:00.000Z')`;
    yield* runMigrations();
    assert.deepEqual(
      yield* sql<{ name: string }>`PRAGMA table_info(projection_thread_sessions)`,
      before,
    );
    assert.deepEqual(yield* sql`SELECT thread_id FROM projection_thread_sessions`, [
      { thread_id: "old-session" },
    ]);
  }).pipe(Effect.provide(memory)),
);

it.effect("preserves identity JSON in a column added by a released build", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 54 });
    yield* released002;
    const identity = encodePreexistingRuntimeIdentity({ runtimeGeneration: "preexisting-runtime" });
    yield* sql`INSERT INTO projection_thread_sessions
      (thread_id, status, provider_name, runtime_mode, updated_at, runtime_identity_json)
      VALUES ('existing-identity', 'ready', 'codex', 'full-access', '2026-09-01T00:00:00.000Z', ${identity})`;
    yield* runMigrations();
    yield* Jones002;
    assert.deepEqual(yield* sql`SELECT runtime_identity_json FROM projection_thread_sessions`, [
      { runtime_identity_json: identity },
    ]);
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "receiving native execution schema preserves ordinary startup and foreign evidence without adopting it",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedLegacy();
      yield* sql`INSERT INTO jones_sql_migrations(migration_id,name) VALUES(7,'V2NativeAcceptance')`;
      const before = yield* readLedger;
      yield* runMigrations();
      assert.deepStrictEqual((yield* readLedger).slice(0, before.length), before);
      assert.deepStrictEqual(
        yield* sql`SELECT migration_id,name FROM jones_sql_migrations WHERE migration_id=100`,
        [{ migration_id: 100, name: "NativeCreationExecution" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'jones_native_creation_execution_%' ORDER BY name`,
        [
          { name: "jones_native_creation_execution_acceptances" },
          { name: "jones_native_creation_execution_confirmations" },
          { name: "jones_native_creation_execution_holds" },
          { name: "jones_native_creation_execution_process_bindings" },
          { name: "jones_native_creation_execution_process_claims" },
          { name: "jones_native_creation_execution_process_confirmations" },
          { name: "jones_native_creation_execution_process_holds" },
          { name: "jones_native_creation_execution_starts" },
        ],
      );
      const ledger = yield* readLedger;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* readLedger, ledger);
    }).pipe(Effect.provide(memory)),
);

const legacySettlementAssociation = Schema.fromJsonString(
  Schema.Struct({
    identity: Schema.Struct({ native_id: Schema.String }),
    native_action: Schema.Literals(["settle", "unsettle"]),
  }),
);

it.effect("migration 107 backfills only complete attributable native settlement batches", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: latestUpstreamMigration });
    yield* runJonesMigrations(jonesMigrationEntries.filter(([id]) => id < 107));
    const at = "2026-01-01T00:00:00.000Z";
    const cases = [
      "settle",
      "unsettle",
      "rejected",
      "pruned",
      "missing-receipt",
      "mismatched-tail",
      "unstarted",
    ] as const;
    for (const [index, kind] of cases.entries()) {
      const command = `native-${kind}`;
      const action = kind === "unsettle" ? "unsettle" : "settle";
      const association = yield* Schema.encodeEffect(legacySettlementAssociation)({
        identity: { native_id: "thread" },
        native_action: action,
      });
      yield* sql`INSERT INTO workstreams_native_attempts VALUES (
        'owner', 'principal', ${kind}, ${association}, ${"a".repeat(64)}, ${"b".repeat(64)}, '{}', ${command}, ${at}, ${kind === "unstarted" ? null : at})`;
      const start = index * 3 + 1;
      if (kind !== "missing-receipt")
        yield* sql`INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
          VALUES (${command}, 'thread', 'thread', ${`thread.${action}`}, ${at}, ${start + 1}, ${kind === "rejected" ? "rejected" : "accepted"}, NULL)`;
      if (kind !== "pruned" && kind !== "rejected") {
        for (const [offset, type] of [
          action === "settle" ? "thread.settled" : "thread.unsettled",
          "thread.unpinned",
        ].entries())
          yield* sql`INSERT INTO orchestration_events
            (sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
             command_id, actor_kind, payload_json, metadata_json, application_event_version)
            VALUES (${start + offset}, ${`${command}-${offset}`}, 'thread', 'thread', ${start + offset}, ${type},
              ${kind === "mismatched-tail" && offset === 1 ? "2026-01-02T00:00:00.000Z" : at},
              ${command}, 'user', '{}', '{}', 2)`;
      }
    }
    const attempts = yield* sql`SELECT * FROM workstreams_native_attempts ORDER BY command_id`;
    const events = yield* sql`SELECT * FROM orchestration_events ORDER BY sequence`;
    const receipts = yield* sql`SELECT * FROM orchestration_command_receipts ORDER BY command_id`;
    const ledger = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
    assert.deepEqual(yield* runJonesMigrations(jonesMigrationEntries), [
      [107, "WorkstreamsSettlementProofs"],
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
      [217, "CodexGoalRestarts"],
      [218, "MessageAccountChoices"],
    ]);
    const proofs = yield* sql<{
      native_command_id: string;
      proof_json: string | null;
    }>`SELECT native_command_id, proof_json FROM jones_workstreams_settlement_proofs`;
    assert.strictEqual(proofs.length, cases.length);
    for (const kind of cases)
      assert.strictEqual(
        proofs.find((row) => row.native_command_id === `native-${kind}`)!.proof_json !== null,
        kind === "settle" || kind === "unsettle" || kind === "rejected",
        kind,
      );
    assert.deepEqual(
      yield* sql`SELECT * FROM workstreams_native_attempts ORDER BY command_id`,
      attempts,
    );
    assert.deepEqual(yield* sql`SELECT * FROM orchestration_events ORDER BY sequence`, events);
    assert.deepEqual(
      yield* sql`SELECT * FROM orchestration_command_receipts ORDER BY command_id`,
      receipts,
    );
    assert.deepEqual(yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`, ledger);
    assert.deepEqual(
      yield* sql`SELECT * FROM pragma_foreign_key_list('jones_workstreams_settlement_proofs')`,
      [],
    );
    const plan = yield* sql<{
      detail: string;
    }>`EXPLAIN QUERY PLAN SELECT proof_json FROM jones_workstreams_settlement_proofs WHERE native_command_id = 'native-settle'`;
    assert.match(plan.map(({ detail }) => detail).join("; "), /^SEARCH .* USING INDEX /);
    for (const statement of [
      sql`UPDATE jones_workstreams_settlement_proofs SET proof_json = '{}' WHERE native_command_id = 'native-settle'`,
      sql`UPDATE jones_workstreams_settlement_proofs SET thread_id = 'other' WHERE native_command_id = 'native-pruned'`,
      sql`DELETE FROM jones_workstreams_settlement_proofs`,
      sql`INSERT OR REPLACE INTO jones_workstreams_settlement_proofs SELECT * FROM jones_workstreams_settlement_proofs WHERE native_command_id = 'native-settle'`,
    ])
      assert.isTrue(Exit.isFailure(yield* Effect.exit(statement)));
    assert.deepEqual(yield* runJonesMigrations(jonesMigrationEntries), []);
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "upgrades an actual138 database to139 atomically, preserving retirement facts and repeating unchanged",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Pin this historical upgrade at139; full startup tail coverage is above.
      const through139 = jonesMigrationEntries.filter(([id]) => id <= 139);
      yield* runMigrations({ toMigrationInclusive: latestUpstreamMigration });
      yield* runJonesMigrations(jonesMigrationEntries.filter(([id]) => id <= 138));
      assert.deepStrictEqual(
        yield* sql`SELECT migration_id,name FROM jones_sql_migrations WHERE migration_id>=138 ORDER BY migration_id`,
        [{ migration_id: 138, name: "WorkspaceRetirement" }],
      );
      yield* sql`INSERT INTO jones_workspace_retirement_intents
        (event_id,thread_id,worktree,settled_at) VALUES ('event','thread','/checkout','settled')`;
      yield* sql`INSERT INTO jones_workspace_retirement_receipts VALUES
        ('receipt','incarnation','/checkout','intent','{}')`;
      yield* sql`INSERT INTO jones_workspace_retirement_state VALUES
        ('/checkout','incarnation','retiring','receipt')`;
      yield* sql`INSERT INTO jones_workspace_duty_claims VALUES
        ('claim','/checkout','incarnation','terminal','thread','{}','acquired',NULL)`;
      yield* sql`INSERT INTO jones_workspace_disposal_journal VALUES
        ('receipt',0,'/checkout/cache','ignored','{}','planned')`;
      yield* sql`INSERT INTO jones_workspace_duty_identity VALUES ('claim','{}','{}')`;
      const readState = Effect.gen(function* () {
        const schema = yield* readSchema;
        const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master
          WHERE type='table' ORDER BY name`;
        const rows = yield* Effect.forEach(tables, ({ name }) =>
          sql.unsafe(`SELECT * FROM "${name.replaceAll('"', '""')}"`),
        );
        return { schema, rows };
      });
      const before = yield* readState;
      const failed = yield* runJonesMigrations(
        through139.map(
          ([id, name, migration]) =>
            [
              id,
              name,
              id === 139
                ? migration.pipe(
                    Effect.andThen(sql`SELECT * FROM controlled_missing_after139_ddl`),
                    Effect.asVoid,
                  )
                : migration,
            ] as const,
        ),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(failed));
      assert.deepStrictEqual(yield* readState, before);
      assert.deepStrictEqual(yield* runJonesMigrations(through139), [
        [139, "ConversationWorkspace"],
      ]);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE type='table'
          AND name LIKE 'jones_conversation_%' ORDER BY name`,
        [
          { name: "jones_conversation_bindings" },
          { name: "jones_conversation_fallbacks" },
          { name: "jones_conversation_handoffs" },
          { name: "jones_conversation_obligations" },
          { name: "jones_conversation_turns" },
        ],
      );
      yield* sql`INSERT INTO jones_conversation_bindings VALUES ('thread','{}','run')`;
      yield* sql`INSERT INTO jones_conversation_turns VALUES ('run','thread','{}')`;
      yield* sql`INSERT INTO jones_conversation_fallbacks VALUES ('thread','claude','unavailable')`;
      yield* sql`INSERT INTO jones_conversation_handoffs VALUES ('thread','{}')`;
      yield* sql`INSERT INTO jones_conversation_obligations VALUES ('/conversation','thread','nonempty')`;
      assert.deepStrictEqual(
        yield* sql`SELECT thread_id,binding,active_run_id FROM jones_conversation_bindings`,
        [{ thread_id: "thread", binding: "{}", active_run_id: "run" }],
      );
      const after = yield* readState;
      assert.deepStrictEqual(
        after.schema.filter(
          ({ name }) =>
            !name.startsWith("jones_conversation_") &&
            !name.startsWith("sqlite_autoindex_jones_conversation_"),
        ),
        before.schema,
      );
      // Compare every pre-existing table, including both migration ledgers and
      // all six populated retirement/duty tables, using its original identity.
      const originalTables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master
        WHERE type='table' AND name NOT LIKE 'jones_conversation_%' ORDER BY name`;
      assert.deepStrictEqual(
        yield* Effect.forEach(originalTables, ({ name }) =>
          sql.unsafe(
            name === "jones_sql_migrations"
              ? "SELECT * FROM jones_sql_migrations WHERE migration_id<=138"
              : `SELECT * FROM "${name.replaceAll('"', '""')}"`,
          ),
        ),
        before.rows,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT migration_id,name FROM jones_sql_migrations WHERE migration_id>=138 ORDER BY migration_id`,
        [
          { migration_id: 138, name: "WorkspaceRetirement" },
          { migration_id: 139, name: "ConversationWorkspace" },
        ],
      );
      assert.deepStrictEqual(yield* runJonesMigrations(through139), []);
      assert.deepStrictEqual(yield* readState, after);
      assert.deepStrictEqual(yield* sql`PRAGMA foreign_key_check`, []);
    }).pipe(Effect.provide(memory)),
);

it.effect("current independent Jones history needs no migration write transaction", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    const before = yield* readLedger;
    yield* sql`PRAGMA query_only = ON`;
    assert.deepStrictEqual(yield* runJonesMigrations(jonesMigrationEntries), []);
    assert.deepStrictEqual(yield* runMigrations(), []);
    assert.deepStrictEqual(yield* readLedger, before);
  }).pipe(Effect.provide(memory)),
);

it.effect("Jones pending batch rollback leaves the completed upstream head durable", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: migrationManifest.at(-1)![0] });
    yield* runJonesMigrations(originals);
    const before = yield* readLedger;
    const failedBatch = runJonesMigrations([
      ...originals,
      [
        100,
        "S1BatchProbe",
        Effect.gen(function* () {
          yield* sql`CREATE TABLE s1_batch_probe(value TEXT)`;
          yield* sql`INSERT INTO s1_batch_probe VALUES ('rolled back')`;
        }),
      ],
      [101, "S1BatchFailure", sql`INSERT INTO s1_missing_table VALUES (1)`.pipe(Effect.asVoid)],
    ]);
    assert.isTrue(Exit.isFailure(yield* Effect.exit(failedBatch)));
    assert.deepStrictEqual(yield* readLedger, before);
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM sqlite_master WHERE name = 's1_batch_probe'`,
      [],
    );
    assert.deepStrictEqual(
      yield* sql`SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id`,
      migrationManifest.map(([migration_id]) => ({ migration_id })),
    );
  }).pipe(Effect.provide(memory)),
);

it.effect("late guarded Jones failure suppresses FINISHED after the upstream track commits", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 80 });
    yield* runJonesMigrations(originals);
    const before = yield* readLedger;
    yield* sql`CREATE TABLE jones_peer_wake_holds(s1_fault TEXT)`;
    const logs: unknown[] = [];
    const logger = Logger.make<unknown, void>(({ message }) => {
      logs.push(...(Array.isArray(message) ? message : [message]));
    });
    assert.isTrue(
      Exit.isFailure(
        yield* Effect.exit(runMigrations().pipe(Effect.provide(Logger.layer([logger])))),
      ),
    );
    assert.notInclude(logs, "Migrations ran successfully");
    assert.deepStrictEqual(yield* readLedger, before);
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM sqlite_master WHERE name = 'jones_peer_wake_bindings'`,
      [],
    );
    assert.deepStrictEqual(
      yield* sql`SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id`,
      migrationManifest.map(([migration_id]) => ({ migration_id })),
    );
    yield* sql`DROP TABLE jones_peer_wake_holds`;
    assert.deepStrictEqual(yield* runMigrations(), []);
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM effect_sql_migrations WHERE migration_id = 100`,
      [{ name: "TurnStartReadIndexes" }],
    );
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM jones_sql_migrations WHERE migration_id = 100`,
      [{ name: "NativeCreationExecution" }],
    );
  }).pipe(Effect.provide(memory)),
);
