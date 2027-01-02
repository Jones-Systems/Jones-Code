import { assert, it } from "@effect/vitest";
import { CommandId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import {
  jonesMigrationEntries,
  runMigrations as runAllJonesMigrations,
} from "./JonesMigrations.ts";
import { runJonesMigrations } from "./JonesMigrationGuard.ts";
import { insertTestEvent, pruneEventLogLikeUpstream } from "./prunedEventLog.testkit.ts";
import { makeQuestionAnswerStore } from "../remoteAdmissionIntegration/QuestionAnswerCommand.ts";
import { readPreparedCheckout } from "../orchestration/PreparedCheckout.ts";
import {
  immediateDelegatedStartBirth,
  preparedStartBirth,
} from "../provider/PreparedStartBirth.ts";
import { readChildrenBornAfterStop } from "../provider/RecoveryStartParentStop.ts";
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

it.effect("adds sparse icons to a database with v1 sidebar profiles and memberships", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: latestUpstreamMigration });
    yield* runJonesMigrations(jonesMigrationEntries.filter(([id]) => id < 221));
    yield* sql`INSERT INTO jones_sidebar_profiles VALUES (
      'work', 'Work', '#123456', 'n', '2026-12-27T10:00:00.000Z', '2026-12-27T10:00:00.000Z', NULL, 1, 'mini')`;
    yield* sql`INSERT INTO jones_sidebar_profile_members VALUES (
      'workstream', 'billing', 'work', '2026-12-27T10:00:00.000Z', 1, 'mini')`;
    yield* sql`UPDATE jones_sidebar_profile_meta SET value = 4 WHERE key = 'sequence'`;
    const profiles = yield* sql`SELECT * FROM jones_sidebar_profiles`;
    const members = yield* sql`SELECT * FROM jones_sidebar_profile_members`;
    const upstream = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;

    yield* runMigrations();

    assert.deepEqual(yield* sql`SELECT * FROM jones_sidebar_profiles`, profiles);
    assert.deepEqual(yield* sql`SELECT * FROM jones_sidebar_profile_members`, members);
    assert.deepEqual(yield* sql`SELECT * FROM jones_sidebar_profile_meta`, [
      { key: "sequence", value: 4 },
    ]);
    assert.deepEqual(yield* sql`SELECT * FROM jones_sidebar_profile_icons`, []);
    assert.deepEqual(
      yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
      upstream,
    );
    assert.equal(
      (yield* readLedger).find((row) => row.migration_id === 221)?.name,
      "SidebarProfileIcons",
    );
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "upgrades old answer receipts once and refuses an older build without changing either ledger",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: latestUpstreamMigration });
      const older = jonesMigrationEntries.filter(([id]) => id <= 221);
      yield* runJonesMigrations(older);
      const upstream = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      yield* sql`INSERT INTO jones_remote_admission_question_answers VALUES ('old', 'digest', 'thread', 'request', 31)`;
      yield* runMigrations();
      const ledger = yield* readLedger;
      const result = yield* Effect.exit(runJonesMigrations(older));
      assert.ok(Exit.isFailure(result));
      assert.include(
        Cause.pretty(result.cause),
        "Candidate older than this database (Jones migration 222)",
      );
      yield* runMigrations();
      assert.deepEqual(yield* readLedger, ledger);
      assert.deepEqual(
        yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
        upstream,
      );
      assert.deepEqual(
        yield* makeQuestionAnswerStore(sql).response({
          admissionId: "old",
          bindingDigest: "digest",
          threadId: ThreadId.make("thread"),
          requestId: "request",
        }),
        { sequence: 31 },
      );
      assert.deepEqual(yield* sql`SELECT * FROM jones_pending_remote_answers`, []);
      assert.deepEqual(yield* sql`SELECT * FROM jones_refused_starts`, []);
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

it.effect("a database at 227 adds goal restarts and then backfills message account choices", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const through = (limit: number) => jonesMigrationEntries.filter(([id]) => id <= limit);
    yield* runMigrations({ toMigrationInclusive: latestUpstreamMigration });
    yield* runJonesMigrations(through(227));
    yield* sql`INSERT INTO jones_task_stop_unoffered_prompts
      (provider_turn_id, thread_id, run_id, attempt_id, provider_thread_id)
      VALUES ('turn', 'thread', 'run', 'attempt', 'provider-thread')`;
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
    assert.deepStrictEqual(yield* runJonesMigrations(through(228)), [[228, "CodexGoalRestarts"]]);
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM sqlite_master
        WHERE name IN ('jones_codex_goal_restarts', 'jones_message_account_choices')`,
      [{ name: "jones_codex_goal_restarts" }],
    );
    assert.deepStrictEqual(yield* runJonesMigrations(through(229)), [
      [229, "MessageAccountChoices"],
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
    assert.deepStrictEqual(yield* sql`SELECT * FROM jones_task_stop_unoffered_prompts`, [
      {
        provider_turn_id: "turn",
        thread_id: "thread",
        run_id: "run",
        attempt_id: "attempt",
        provider_thread_id: "provider-thread",
      },
    ]);
    assert.deepStrictEqual(yield* runJonesMigrations(through(229)), []);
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

it.effect("upgrades upstream 187–192 before running the remaining Jones migrations", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 186 });
    yield* runJonesMigrations(jonesMigrationEntries.filter(([id]) => id <= 186));
    yield* sql`CREATE TEMP TRIGGER require_upstream_head BEFORE INSERT ON jones_sql_migrations
      WHEN (SELECT MAX(migration_id) FROM effect_sql_migrations) < 192
      BEGIN SELECT RAISE(ABORT, 'Jones migration ran before upstream 192'); END`;
    assert.deepEqual(
      (yield* runMigrations()).map(([id]) => id),
      [187, 188, 189, 190, 191, 192],
    );
    const columns = yield* sql<{ readonly name: string | null; readonly desc: number }>`
      SELECT name, "desc" FROM pragma_index_xinfo('orchestration_v2_projection_runs_thread_instance_idx')
      WHERE key = 1 ORDER BY seqno
    `;
    assert.deepEqual(
      columns.map(({ name, desc }) => [name, desc]),
      [
        ["thread_id", 0],
        ["provider_instance_id", 0],
        [null, 1],
        ["completed_at", 1],
        ["ordinal", 1],
        ["run_id", 1],
      ],
    );
    const rows = yield* sql<{ readonly migration_id: number }>`
      SELECT migration_id FROM jones_sql_migrations WHERE migration_id > 186 ORDER BY migration_id
    `;
    assert.deepEqual(
      rows.map((row) => row.migration_id),
      jonesMigrationEntries.filter(([id]) => id > 186).map(([id]) => id),
    );
    assert.deepEqual(yield* runMigrations(), []);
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

const insertAcceptedReceipt = Effect.fn("migration185.insertAcceptedReceipt")(function* (input: {
  readonly commandId: string;
  readonly aggregateId: string;
  readonly commandType: string;
  readonly resultSequence: number;
  readonly acceptedAt?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_command_receipts (
      command_id, aggregate_kind, aggregate_id, command_type, accepted_at,
      result_sequence, status, error
    ) VALUES (
      ${input.commandId}, 'thread', ${input.aggregateId}, ${input.commandType},
      ${input.acceptedAt ?? "2026-11-01T00:00:00.000Z"}, ${input.resultSequence}, 'accepted', NULL
    )
  `;
});

const explainPlan = Effect.fn("migration185.explainPlan")(function* (query: Statement.Fragment) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN ${query}`;
  return rows.map((row) => row.detail);
});

it.effect(
  "upgrades a populated pre-185 database, keeps bounded query plans, and preserves checkout custody across pruning",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      // 1. Build a populated pre-185 Jones database (upstream through 181 + Jones migrations).
      yield* runMigrations({ toMigrationInclusive: 181 });
      yield* runAllJonesMigrations();

      const pre185Indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'orchestration_events'
      `;
      assert.isTrue(
        pre185Indexes.some(({ name }) => name === "idx_orch_events_stream_sequence"),
        "pre-185 schema must still contain idx_orch_events_stream_sequence",
      );

      // Thread A: materialized + renamed checkout, followed by an ordinary thread metadata edit.
      const matThread = ThreadId.make("thread:pre185-mat");
      const matRun = RunId.make("run:pre185-mat");
      yield* insertTestEvent({
        sequence: 10,
        eventId: "evt:mat:create",
        streamId: matThread,
        type: "run.created",
        commandId: "cmd:mat",
        payload: { id: matRun, status: "preparing" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:mat",
        aggregateId: matThread,
        commandType: "thread.create",
        resultSequence: 10,
      });
      yield* insertTestEvent({
        sequence: 11,
        eventId: "evt:mat:ws",
        streamId: matThread,
        type: "thread.metadata-updated",
        commandId: "cmd:mat:workspace",
        payload: { worktreePath: "/wt/pre185/mat", branch: "t3/initial-mat" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:mat:workspace",
        aggregateId: matThread,
        commandType: "thread.metadata.update",
        resultSequence: 11,
      });
      yield* insertTestEvent({
        sequence: 12,
        eventId: "evt:mat:rename",
        streamId: matThread,
        type: "thread.metadata-updated",
        commandId: "cmd:mat:branch-rename",
        payload: { worktreePath: "/wt/pre185/mat", branch: "feature/mat-renamed" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:mat:branch-rename",
        aggregateId: matThread,
        commandType: "thread.metadata.update",
        resultSequence: 12,
      });
      // Ordinary metadata update must never confer checkout custody.
      yield* insertTestEvent({
        sequence: 13,
        eventId: "evt:mat:ordinary-edit",
        streamId: matThread,
        type: "thread.metadata-updated",
        commandId: "cmd:mat:ordinary-edit",
        payload: { worktreePath: "/wt/hijacked", branch: "ordinary/hijack" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:mat:ordinary-edit",
        aggregateId: matThread,
        commandType: "thread.metadata.update",
        resultSequence: 13,
      });

      // Thread B: launch with :initial-message suffix + materialized + renamed checkout.
      const initThread = ThreadId.make("thread:pre185-init");
      const initRun = RunId.make("run:pre185-init");
      yield* insertTestEvent({
        sequence: 20,
        eventId: "evt:init:dispatch",
        streamId: initThread,
        type: "run.created",
        commandId: "cmd:init:initial-message",
        payload: { id: initRun, status: "preparing" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:init:initial-message",
        aggregateId: initThread,
        commandType: "message.dispatch",
        resultSequence: 20,
      });
      yield* insertTestEvent({
        sequence: 21,
        eventId: "evt:init:ws",
        streamId: initThread,
        type: "thread.metadata-updated",
        commandId: "cmd:init:workspace",
        payload: { worktreePath: "/wt/pre185/init", branch: "t3/init-raw" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:init:workspace",
        aggregateId: initThread,
        commandType: "thread.metadata.update",
        resultSequence: 21,
      });
      yield* insertTestEvent({
        sequence: 22,
        eventId: "evt:init:rename",
        streamId: initThread,
        type: "thread.metadata-updated",
        commandId: "cmd:init:branch-rename",
        payload: { worktreePath: "/wt/pre185/init", branch: "feature/init-renamed" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:init:branch-rename",
        aggregateId: initThread,
        commandType: "thread.metadata.update",
        resultSequence: 22,
      });

      // Thread C: cancelled workspace must never prove custody.
      const cancelThread = ThreadId.make("thread:pre185-cancel");
      const cancelRun = RunId.make("run:pre185-cancel");
      yield* insertTestEvent({
        sequence: 30,
        eventId: "evt:cancel:create",
        streamId: cancelThread,
        type: "run.created",
        commandId: "cmd:cancel",
        payload: { id: cancelRun, status: "preparing" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:cancel",
        aggregateId: cancelThread,
        commandType: "thread.create",
        resultSequence: 30,
      });
      yield* insertTestEvent({
        sequence: 31,
        eventId: "evt:cancel:ws",
        streamId: cancelThread,
        type: "thread.metadata-updated",
        commandId: "cmd:cancel:workspace",
        payload: { worktreePath: "/wt/pre185/cancelled", branch: "t3/cancelled" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:cancel:workspace",
        aggregateId: cancelThread,
        commandType: "thread.metadata.update",
        resultSequence: 31,
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:cancel:cancel-workspace",
        aggregateId: cancelThread,
        commandType: "thread.metadata.update",
        resultSequence: 32,
      });

      // Thread D: newer checkout above the future prune watermark, plus a prepared-run.retry.
      const keptThread = ThreadId.make("thread:pre185-kept");
      const keptRun = RunId.make("run:pre185-kept");
      yield* insertTestEvent({
        sequence: 100,
        eventId: "evt:kept:create",
        streamId: keptThread,
        type: "run.created",
        commandId: "cmd:kept-1",
        payload: { id: keptRun, status: "preparing" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:kept-1",
        aggregateId: keptThread,
        commandType: "thread.create",
        resultSequence: 100,
      });
      yield* insertTestEvent({
        sequence: 101,
        eventId: "evt:kept:ws-1",
        streamId: keptThread,
        type: "thread.metadata-updated",
        commandId: "cmd:kept-1:workspace",
        payload: { worktreePath: "/wt/pre185/kept-1", branch: "t3/kept-1" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:kept-1:workspace",
        aggregateId: keptThread,
        commandType: "thread.metadata.update",
        resultSequence: 101,
      });
      yield* insertTestEvent({
        sequence: 102,
        eventId: "evt:kept:rename-1",
        streamId: keptThread,
        type: "thread.metadata-updated",
        commandId: "cmd:kept-1:branch-rename",
        payload: { worktreePath: "/wt/pre185/kept-1", branch: "feature/kept-1-renamed" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:kept-1:branch-rename",
        aggregateId: keptThread,
        commandType: "thread.metadata.update",
        resultSequence: 102,
      });

      // Populate rows for parent Stop -> delegated child birth after Stop.
      const parentThread = ThreadId.make("thread:pre185-parent");
      const childThread = ThreadId.make("thread:pre185-child");
      const stopCmd = CommandId.make("cmd:parent-stop");
      yield* insertTestEvent({
        sequence: 110,
        eventId: "evt:parent:stop",
        streamId: parentThread,
        type: "thread.metadata-updated",
        commandId: stopCmd,
        payload: { id: parentThread },
      });
      yield* insertAcceptedReceipt({
        commandId: stopCmd,
        aggregateId: parentThread,
        commandType: "thread.stop",
        resultSequence: 110,
      });
      yield* insertTestEvent({
        sequence: 111,
        eventId: "evt:child:born-after-stop",
        streamId: childThread,
        type: "thread.created",
        commandId: "cmd:child-delegated",
        payload: {
          id: childThread,
          lineage: { parentThreadId: parentThread, relationshipToParent: "subagent" },
        },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:child-delegated",
        aggregateId: parentThread,
        commandType: "delegated_task.request",
        resultSequence: 111,
      });

      // 2. Upgrade through upstream 182–192 and re-verify Jones ledger separation.
      const applied = yield* runMigrations();
      assert.deepEqual(
        applied.map(([id]) => id),
        [182, 183, 184, 185, 186, 187, 188, 189, 190, 191, 192],
      );

      const upstreamLedger = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations
        WHERE migration_id BETWEEN 182 AND 192 ORDER BY migration_id
      `;
      const jonesLedger = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM jones_sql_migrations
        WHERE migration_id BETWEEN 182 AND 192 ORDER BY migration_id
      `;
      assert.deepEqual(
        upstreamLedger.map((row) => row.migration_id),
        [182, 183, 184, 185, 186, 187, 188, 189, 190, 191, 192],
      );
      assert.deepEqual(
        jonesLedger.map((row) => row.migration_id),
        [182, 183, 184, 185, 186, 187, 188, 189, 190, 191, 192],
      );
      for (const row of upstreamLedger) {
        const jonesRow = jonesLedger.find(
          (candidate) => candidate.migration_id === row.migration_id,
        );
        assert.notEqual(jonesRow?.name, row.name);
      }

      const post185Indexes = yield* sql<{
        readonly name: string;
        readonly sql: string | null;
      }>`
        SELECT name, sql FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'orchestration_events'
      `;
      assert.isFalse(
        post185Indexes.some(({ name }) => name === "idx_orch_events_stream_sequence"),
        "migration 185 must drop idx_orch_events_stream_sequence",
      );
      assert.isTrue(
        post185Indexes.some(
          ({ name }) => name === "idx_orchestration_events_agent_stream_sequence",
        ),
        "idx_orchestration_events_agent_stream_sequence must remain present",
      );
      const commandIdIndex = post185Indexes.find(
        ({ name }) => name === "idx_orch_events_command_id",
      );
      assert.isDefined(commandIdIndex);
      assert.include(commandIdIndex!.sql ?? "", "WHERE command_id IS NOT NULL");

      // 3. Verify query plans on the post-186 database for every forced INDEXED BY reader.
      const preparedCheckoutPlan = yield* explainPlan(sql`
        WITH preparations AS (
          SELECT e.sequence, CASE WHEN a.command_type='message.dispatch' AND substr(e.command_id,-16)=':initial-message'
            THEN substr(e.command_id,1,length(e.command_id)-16) ELSE e.command_id END AS owner
          FROM orchestration_events AS e INDEXED BY idx_orchestration_events_agent_stream_sequence
          JOIN orchestration_command_receipts a ON a.command_id=e.command_id
          WHERE e.aggregate_kind='thread' AND e.stream_id=${matThread} AND e.application_event_version=2
            AND a.aggregate_kind='thread' AND a.status='accepted'
            AND ((e.event_type='run.created' AND a.command_type IN ('message.dispatch','thread.create','delegated_task.request'))
              OR (e.event_type='run.updated' AND a.command_type='prepared-run.retry'))
            AND json_extract(e.payload_json,'$.id')=${matRun}
            AND json_extract(e.payload_json,'$.status')='preparing'
        )
        SELECT sequence, owner FROM preparations
      `);
      assert.isTrue(
        preparedCheckoutPlan.some((detail) =>
          detail.includes("idx_orchestration_events_agent_stream_sequence"),
        ),
        `PreparedCheckout plan must use idx_orchestration_events_agent_stream_sequence: ${preparedCheckoutPlan.join(" | ")}`,
      );
      assert.isFalse(
        preparedCheckoutPlan.some((detail) => detail.includes("SCAN orchestration_events")),
      );

      // Verify PreparedStartCheckout's LEFT JOIN against partial idx_orch_events_command_id.
      const preparedStartCheckoutPlan = yield* explainPlan(sql`
        SELECT witness.release_command_id AS command_id, release.command_type, witness.release_event_id, witness.witness_json,
          json_extract(scope.payload_json, '$.cwd') AS cwd
        FROM jones_prepared_start_checkouts AS witness
        JOIN orchestration_command_receipts AS release ON release.command_id = witness.release_command_id
        JOIN orchestration_events AS start ON start.event_id = witness.release_event_id
          AND start.command_id = release.command_id AND start.stream_id = ${matThread}
          AND start.aggregate_kind = 'thread' AND start.application_event_version = 2
          AND start.sequence <= release.result_sequence
          AND json_extract(start.payload_json, '$.id') = witness.run_id
          AND json_extract(start.payload_json, '$.status') = 'starting'
        LEFT JOIN orchestration_events AS scope INDEXED BY idx_orch_events_command_id
          ON release.command_type IN ('prepared-run.release', 'delegated_task.request')
          AND scope.command_id = release.command_id AND scope.stream_id = ${matThread}
          AND scope.aggregate_kind = 'thread' AND scope.application_event_version = 2
          AND scope.event_type = 'checkpoint-scope.created'
          AND json_extract(scope.payload_json, '$.runId') = witness.run_id
        JOIN orchestration_v2_effect_outbox AS effect ON effect.effect_id =
          'effect:' || release.command_id || ':provider-turn.start:' || witness.run_id
        WHERE witness.run_id = ${matRun} AND release.aggregate_kind = 'thread'
      `);
      assert.isTrue(
        preparedStartCheckoutPlan.some(
          (detail) => detail.includes("scope") && detail.includes("idx_orch_events_command_id"),
        ),
        `PreparedStartCheckout LEFT JOIN must use partial idx_orch_events_command_id: ${preparedStartCheckoutPlan.join(" | ")}`,
      );
      assert.isFalse(
        preparedStartCheckoutPlan.some((detail) => detail.includes("SCAN orchestration_events")),
      );

      // Verify PreparedStartBirth and RecoveryStartParentStop queries execute cleanly post-185.
      assert.deepEqual(
        yield* immediateDelegatedStartBirth(sql, {
          threadId: sql`${childThread}`,
          runId: sql`${matRun}`,
          commandId: sql`${"cmd:child-delegated"}`,
        }),
        [],
      );
      assert.deepEqual(
        yield* preparedStartBirth(sql, {
          threadId: sql`${matThread}`,
          runId: sql`${matRun}`,
          releaseCommandId: sql`${"cmd:mat:release"}`,
        }),
        [],
      );
      assert.deepEqual(yield* readChildrenBornAfterStop(sql, parentThread, parentThread, stopCmd), [
        { child_id: childThread },
      ]);
      const childrenAfterStopPlan = yield* explainPlan(sql`
        SELECT birth.stream_id AS child_id
        FROM orchestration_command_receipts AS stopped
        JOIN orchestration_command_receipts AS admitted
          ON admitted.aggregate_id = ${parentThread}
            AND admitted.rowid > stopped.rowid AND admitted.result_sequence > stopped.result_sequence
        JOIN orchestration_events AS birth INDEXED BY idx_orch_events_command_id
          ON birth.command_id = admitted.command_id AND birth.sequence > stopped.result_sequence
            AND birth.sequence <= admitted.result_sequence
        WHERE stopped.command_id = ${stopCmd}
          AND stopped.aggregate_kind = 'thread' AND stopped.aggregate_id = ${parentThread}
          AND stopped.status = 'accepted' AND stopped.error IS NULL
          AND stopped.command_type IN ('thread.stop', 'run.interrupt')
          AND admitted.aggregate_kind = 'thread'
          AND admitted.status = 'accepted' AND admitted.error IS NULL
          AND birth.aggregate_kind = 'thread' AND birth.application_event_version = 2
          AND birth.event_type = 'thread.created'
      `);
      assert.isTrue(
        childrenAfterStopPlan.some((detail) => detail.includes("idx_orch_events_command_id")),
        `readChildrenBornAfterStop must use partial idx_orch_events_command_id: ${childrenAfterStopPlan.join(" | ")}`,
      );

      // 4. Verify checkout custody predicates post-185 before pruning.
      assert.deepEqual(yield* readPreparedCheckout(sql, matThread, matRun), {
        worktreePath: "/wt/pre185/mat",
        branch: "feature/mat-renamed",
      });
      assert.deepEqual(yield* readPreparedCheckout(sql, initThread, initRun), {
        worktreePath: "/wt/pre185/init",
        branch: "feature/init-renamed",
      });
      assert.isUndefined(yield* readPreparedCheckout(sql, cancelThread, cancelRun));
      assert.deepEqual(yield* readPreparedCheckout(sql, keptThread, keptRun), {
        worktreePath: "/wt/pre185/kept-1",
        branch: "feature/kept-1-renamed",
      });

      // 5. Prune older events through sequence 50, then retry a materialized & renamed checkout.
      const pruned = yield* pruneEventLogLikeUpstream(50);
      assert.include(pruned, 10);
      assert.include(pruned, 11);
      assert.include(pruned, 12);

      // Pruned materialization/rename events fail closed; ordinary edit at seq 13 never grants custody.
      assert.isUndefined(yield* readPreparedCheckout(sql, matThread, matRun));
      assert.isUndefined(yield* readPreparedCheckout(sql, initThread, initRun));

      // Retained checkout above prune boundary still proves custody.
      assert.deepEqual(yield* readPreparedCheckout(sql, keptThread, keptRun), {
        worktreePath: "/wt/pre185/kept-1",
        branch: "feature/kept-1-renamed",
      });

      // Retry materialization + branch rename supersedes the earlier checkout with original receipt custody.
      yield* insertTestEvent({
        sequence: 120,
        eventId: "evt:kept:retry",
        streamId: keptThread,
        type: "run.updated",
        commandId: "cmd:kept-retry",
        payload: { id: keptRun, status: "preparing" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:kept-retry",
        aggregateId: keptThread,
        commandType: "prepared-run.retry",
        resultSequence: 120,
      });
      yield* insertTestEvent({
        sequence: 121,
        eventId: "evt:kept:retry-ws",
        streamId: keptThread,
        type: "thread.metadata-updated",
        commandId: "cmd:kept-retry:workspace",
        payload: { worktreePath: "/wt/post185/kept-retry", branch: "t3/kept-retry" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:kept-retry:workspace",
        aggregateId: keptThread,
        commandType: "thread.metadata.update",
        resultSequence: 121,
      });
      yield* insertTestEvent({
        sequence: 122,
        eventId: "evt:kept:retry-rename",
        streamId: keptThread,
        type: "thread.metadata-updated",
        commandId: "cmd:kept-retry:branch-rename",
        payload: { worktreePath: "/wt/post185/kept-retry", branch: "feature/kept-retry-renamed" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:kept-retry:branch-rename",
        aggregateId: keptThread,
        commandType: "thread.metadata.update",
        resultSequence: 122,
      });
      // Another unrelated edit after the retry must still be ignored.
      yield* insertTestEvent({
        sequence: 123,
        eventId: "evt:kept:ordinary-edit",
        streamId: keptThread,
        type: "thread.metadata-updated",
        commandId: "cmd:kept-ordinary-edit",
        payload: { worktreePath: "/wt/hijacked-retry", branch: "ordinary/hijack-retry" },
      });
      yield* insertAcceptedReceipt({
        commandId: "cmd:kept-ordinary-edit",
        aggregateId: keptThread,
        commandType: "thread.metadata.update",
        resultSequence: 123,
      });

      assert.deepEqual(yield* readPreparedCheckout(sql, keptThread, keptRun), {
        worktreePath: "/wt/post185/kept-retry",
        branch: "feature/kept-retry-renamed",
      });
    }).pipe(Effect.provide(memory)),
);
