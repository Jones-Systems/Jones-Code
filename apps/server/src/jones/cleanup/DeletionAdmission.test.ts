import { RetirementReservationOwner } from "../workspaceRetirement/Receipts.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorktreeCleanupRules } from "@t3tools/contracts/settings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionMaintenance from "../../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  nativeCreationCanonicalJson,
  nativeCreationSha256,
} from "../nativeCreation/NativeCreationPreparation.ts";
import {
  insertTestEvent,
  pruneEventLogLikeUpstream,
} from "../persistence/prunedEventLog.testkit.ts";
import { DeletionAdmissionError, makeDeletionAdmission } from "./DeletionAdmission.ts";
import { makeRuntimeUseStore } from "./RuntimeUseStore.ts";
import type { DeletionWorktreeRemovalObservationV1 } from "./DeletionWorktreeRemoval.ts";

const memory = NodeSqliteClient.layer({ filename: ":memory:" });
const testLayer = Receipts.layer.pipe(
  Layer.provideMerge(memory),
  Layer.provideMerge(NodePath.layer),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const rules: WorktreeCleanupRules = {
  worktreeKeepWhen: "uncommitted-changes",
  worktreeSettledScope: "branch-retained",
  worktreeCoveredDiscard: [],
  worktreeRegenerableDiscard: true,
  worktreeAfterDays: null,
  worktreeSettledAfterDays: null,
  worktreeOnDelete: true,
  worktreeOnMerge: false,
  worktreeUnchanged: false,
};
const threadId = ThreadId.make("thread:deletion-original");
const projectId = ProjectId.make("project:deletion-original");
const commandId = CommandId.make("command:deletion-original");
const timestamp = "2026-10-07T00:00:00.000Z";
const target = {
  projectId,
  projectRoot: "/synthetic/project",
  path: "/synthetic/worktrees/original",
  branch: "original",
  force: false,
};
const input = {
  threadId,
  target,
  rules,
  currentRules: Effect.succeed(rules),
  currentLive: Effect.succeed(true),
};
const setup = Effect.gen(function* () {
  yield* runMigrations();
  const sql = yield* SqlClient.SqlClient;
  const receipts = yield* Receipts.CommandReceiptStoreV2;
  const payload = {
    id: threadId,
    projectId,
    createdAt: timestamp,
    deletedAt: timestamp,
    worktreePath: target.path,
    branch: target.branch,
  };
  yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES(${projectId},'synthetic',${target.projectRoot},'[]',${timestamp},${timestamp})`;
  yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,deleted_at,payload_json) VALUES(${threadId},${projectId},'synthetic','codex','local','default',${timestamp},${timestamp},${timestamp},${encodeJson(payload)})`;
  for (const [sequence, eventId, eventType, body] of [
    [1, "event:original-birth", "thread.created", { ...payload, deletedAt: null }],
    [2, "event:original-deletion", "thread.deleted", payload],
  ] as const) {
    yield* sql`INSERT INTO orchestration_events(sequence,event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,command_id,actor_kind,payload_json,metadata_json,application_event_version) VALUES(${sequence},${eventId},'thread',${threadId},${sequence},${eventType},${timestamp},${eventType === "thread.deleted" ? commandId : null},'client',${encodeJson(body)},'{}',2)`;
  }
  yield* receipts.upsert({
    commandId,
    threadId,
    commandType: "thread.delete",
    acceptedAt: DateTime.makeUnsafe(timestamp),
    resultSequence: 2,
    status: "accepted",
    error: null,
  });
  const owner = yield* makeDeletionAdmission;
  return { sql, receipts, owner, payload };
});

it.effect.each(["same", "parent", "descendant"] as const)(
  "unresolved %s runtime use refuses the actual deletion admission before its start row",
  (relation) =>
    Effect.gen(function* () {
      const { owner, sql } = yield* setup;
      const uses = yield* makeRuntimeUseStore;
      const canonicalPath =
        relation === "same"
          ? target.path
          : relation === "parent"
            ? "/synthetic/worktrees"
            : target.path + "/child";
      yield* uses.reserve({
        schema: "jones.workspace-runtime-use/v1",
        useId: "synthetic-unresolved-use",
        canonicalPath,
        directoryIdentity: {
          version: 1,
          device: "synthetic-device",
          inode: "synthetic-inode",
          birth: "synthetic-birth",
        },
        threadId,
        actor: {
          kind: "provider_open",
          provider: { sessionId: "synthetic-session", instanceId: "codex", driver: "codex" },
        },
        original: {
          commandId: null,
          runId: null,
          attemptId: null,
          outboxReference: null,
          nativeReference: null,
          claim: null,
        },
      });
      const denial = yield* owner.start(input).pipe(Effect.flip);
      assert.strictEqual(denial.reason, "workspace_runtime_use_retirement_unconfirmed");
      assert.deepStrictEqual(yield* sql`SELECT * FROM jones_deletion_worktree_admissions`, []);
      assert.strictEqual((yield* uses.pending()).length, 1);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "records the original task and unknown-start fence before returning one execution permit",
  () =>
    Effect.gen(function* () {
      const { owner, sql } = yield* setup;
      const admitted = yield* owner.start(input);
      assert.strictEqual(admitted.status, "start_now");
      assert.deepStrictEqual(
        yield* sql`SELECT state,worktree_path FROM jones_deletion_worktree_admissions`,
        [{ state: "started", worktree_path: target.path }],
      );
      yield* owner.revalidate(
        admitted.start,
        admitted.ordinal,
        input.currentRules,
        input.currentLive,
      );
      const repeated = yield* owner
        .revalidate(admitted.start, admitted.ordinal, input.currentRules, input.currentLive)
        .pipe(Effect.flip);
      assert.strictEqual(repeated.reason, "original_start_observation_only");
      assert.strictEqual((yield* owner.start(input)).status, "observe_only");
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "process recovery reads the original start and refuses execution even before an observation exists",
  () =>
    Effect.gen(function* () {
      const { owner } = yield* setup;
      const first = yield* owner.start(input);
      const recoveredOwner = yield* makeDeletionAdmission;
      const recovered = yield* recoveredOwner.read(first.start.effectId);
      assert.deepStrictEqual(recovered, { start: first.start, ordinal: 0 });
      const denial = yield* recoveredOwner
        .revalidate(first.start, 0, input.currentRules, input.currentLive)
        .pipe(Effect.flip);
      assert.strictEqual(denial.reason, "original_start_observation_only");
    }).pipe(Effect.provide(testLayer)),
);

it.effect("policy changes and new live activity cannot consume the original execution permit", () =>
  Effect.gen(function* () {
    const { owner } = yield* setup;
    const first = yield* owner.start(input);
    const changed = yield* owner
      .revalidate(
        first.start,
        0,
        Effect.succeed({ ...rules, worktreeOnMerge: true }),
        input.currentLive,
      )
      .pipe(Effect.flip);
    assert.strictEqual(changed.reason, "original_worktree_policy_changed");
    const live = yield* owner
      .revalidate(first.start, 0, input.currentRules, Effect.succeed(false))
      .pipe(Effect.flip);
    assert.strictEqual(live.reason, "current_cleanup_owner_or_live_prerequisites_changed");
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "permanent workspace101 admission and native claim require explicit original-owner handoff",
  () =>
    Effect.gen(function* () {
      const { owner, sql } = yield* setup;
      yield* sql`INSERT INTO native_creation_intents(claim_id,operation_id,preparation_id,command_id,thread_id,message_id,project_cwd,branch,worktree_path,canonical_preparation,intent_json) VALUES('claim:original','op:original','prep:original','cmd:native','thread:native','message:native',${target.projectRoot},${target.branch},${target.path},'{}','{}')`;
      const claim = yield* owner.start(input).pipe(Effect.flip);
      assert.strictEqual(claim.reason, "native_creation_original_owner_handoff_required");
      yield* sql`INSERT INTO jones_native_workspace_admissions(claim_id,worktree_path,basis_json) VALUES('claim:original',${target.path},'{}')`;
      const admission = yield* owner.start(input).pipe(Effect.flip);
      assert.strictEqual(admission.reason, "native_workspace_original_owner_handoff_required");
      assert.deepStrictEqual(yield* sql`SELECT * FROM jones_deletion_worktree_admissions`, []);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("expired foreign path lease does not authorize deletion", () =>
  Effect.gen(function* () {
    const { owner, sql } = yield* setup;
    yield* sql`INSERT INTO worktree_ownership_leases(resource_path,lease_id,owner_thread_id,owner_incarnation,acquired_at_ms,renewed_at_ms,expires_at_ms) VALUES(${target.path},'lease:original','thread:other','incarnation:original',0,0,1)`;
    const denial = yield* owner.start(input).pipe(Effect.flip);
    assert.strictEqual(denial.reason, "worktree_original_lease_owner_unavailable");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("unsettled cleanup and mismatched deletion receipt refuse start", () =>
  Effect.gen(function* () {
    const { owner, sql, receipts } = yield* setup;
    yield* receipts.upsert({
      commandId,
      threadId,
      commandType: "thread.delete",
      acceptedAt: DateTime.makeUnsafe(timestamp),
      resultSequence: 2,
      status: "rejected",
      error: "synthetic",
    });
    assert.strictEqual(
      (yield* owner.start(input).pipe(Effect.flip)).reason,
      "original_deletion_receipt_unavailable",
    );
    yield* receipts.upsert({
      commandId,
      threadId,
      commandType: "thread.delete",
      acceptedAt: DateTime.makeUnsafe(timestamp),
      resultSequence: 2,
      status: "accepted",
      error: null,
    });
    yield* sql`INSERT INTO orchestration_v2_effect_outbox(effect_id,command_id,thread_id,effect_type,payload_json,status,attempt_count,available_at,created_at,updated_at) VALUES('effect:cleanup',${commandId},${threadId},'terminal.cleanup','{"type":"terminal.cleanup"}','pending',0,${timestamp},${timestamp},${timestamp})`;
    assert.strictEqual(
      (yield* owner.start(input).pipe(Effect.flip)).reason,
      "original_cleanup_prerequisites_unsettled",
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "unknown observation remains retained and recovery can prove absence without another invocation",
  () =>
    Effect.gen(function* () {
      const { owner, sql } = yield* setup;
      const first = yield* owner.start(input);
      yield* owner.revalidate(first.start, 0, input.currentRules, input.currentLive);
      const before: DeletionWorktreeRemovalObservationV1["before"] = {
        registration: {
          status: "complete",
          projectRoot: target.projectRoot,
          gitCommonDirectory: "/synthetic/common",
          entries: [
            { path: target.path, head: "a".repeat(40), branch: "refs/heads/original", bare: false },
          ],
        },
        filesystem: { status: "present", path: target.path },
      };
      const observedAt = DateTime.formatIso(yield* DateTime.now);
      const unknown: DeletionWorktreeRemovalObservationV1 = {
        version: 1,
        start: first.start,
        startOrdinal: 0,
        operation: { kind: "executed", completion: "unknown", exitCode: null },
        before,
        after: before,
        observedAt,
      };
      yield* owner.qualify(unknown);
      assert.deepStrictEqual(yield* sql`SELECT state FROM jones_deletion_worktree_admissions`, [
        { state: "unknown" },
      ]);
      const recovered = yield* makeDeletionAdmission;
      const absence = {
        registration: { ...before.registration, entries: [] },
        filesystem: { status: "absent" as const, path: target.path },
      };
      yield* recovered.qualify({
        ...unknown,
        operation: { kind: "reconciled", completion: "unknown" },
        after: absence,
      });
      assert.deepStrictEqual(yield* sql`SELECT state FROM jones_deletion_worktree_admissions`, [
        { state: "completed" },
      ]);
      assert.deepStrictEqual(
        yield* sql`SELECT result FROM jones_deletion_worktree_observations ORDER BY ordinal`,
        [{ result: "unknown" }, { result: "absent" }],
      );
      assert.strictEqual((yield* recovered.start(input)).status, "observe_only");
    }).pipe(Effect.provide(testLayer)),
);

it.effect("observation cannot substitute another original target or Git common directory", () =>
  Effect.gen(function* () {
    const { owner, sql } = yield* setup;
    const first = yield* owner.start(input);
    const registration = {
      status: "complete" as const,
      projectRoot: target.projectRoot,
      gitCommonDirectory: "/synthetic/one",
      entries: [],
    };
    const readback: DeletionWorktreeRemovalObservationV1["before"] = {
      registration,
      filesystem: { status: "absent", path: target.path },
    };
    const observed: DeletionWorktreeRemovalObservationV1 = {
      version: 1,
      start: { ...first.start, target: { ...target, path: "/synthetic/another" } },
      startOrdinal: 0,
      operation: { kind: "reconciled", completion: "unknown" },
      before: readback,
      after: readback,
      observedAt: DateTime.formatIso(yield* DateTime.now),
    };
    assert.isTrue(Exit.isFailure(yield* owner.qualify(observed).pipe(Effect.exit)));
    yield* owner.qualify({
      ...observed,
      start: first.start,
      after: {
        ...readback,
        registration: { ...registration, gitCommonDirectory: "/synthetic/two" },
      },
    });
    assert.deepStrictEqual(yield* sql`SELECT state FROM jones_deletion_worktree_admissions`, [
      { state: "unknown" },
    ]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "observes live state outside SQL and keeps exclusion checks inside the permit transaction",
  () =>
    Effect.gen(function* () {
      const { owner, sql } = yield* setup;
      const observations: boolean[] = [];
      const commits: boolean[] = [];
      const live = Effect.gen(function* () {
        observations.push(Option.isSome(yield* Effect.serviceOption(sql.transactionService)));
        return true;
      });
      const commitFence = Effect.gen(function* () {
        commits.push(Option.isSome(yield* Effect.serviceOption(sql.transactionService)));
      });
      const admitted = yield* owner.start({ ...input, currentLive: live }, commitFence);
      yield* owner.revalidate(admitted.start, 0, input.currentRules, live, commitFence);
      assert.isAbove(observations.length, 0);
      assert.deepEqual(
        observations,
        observations.map(() => false),
      );
      assert.deepEqual(commits, [true, true]);
      const rows = yield* sql<{
        binding_json: string;
      }>`SELECT binding_json FROM jones_deletion_worktree_admissions`;
      assert.deepEqual(
        Object.keys(JSON.parse(rows[0]!.binding_json)).sort(),
        [
          "actor",
          "birthEventId",
          "birthSequence",
          "commandId",
          "deletionEventId",
          "deletionPayload",
          "deletionSequence",
          "rules",
          "target",
          "threadId",
        ].sort(),
      );
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "rechecks persisted target authority after live preparation and rolls back a changed commit",
  () =>
    Effect.gen(function* () {
      const { owner, sql } = yield* setup;
      const changed = yield* owner
        .start(
          input,
          sql`UPDATE projection_projects SET workspace_root='/synthetic/replaced' WHERE project_id=${projectId}`.pipe(
            Effect.asVoid,
            Effect.mapError((cause) => new DeletionAdmissionError({ reason: "fixture", cause })),
          ),
        )
        .pipe(Effect.flip);
      assert.strictEqual(changed.reason, "original_project_root_changed");
      assert.deepEqual(yield* sql`SELECT effect_id FROM jones_deletion_worktree_admissions`, []);
      assert.deepEqual(
        yield* sql`SELECT workspace_root FROM projection_projects WHERE project_id=${projectId}`,
        [{ workspace_root: target.projectRoot }],
      );
    }).pipe(Effect.provide(testLayer)),
);
// Historical bytes are seeded before the permanent admission owns this target.
// Keep this representation explicit: current schema decoding supplies two new defaults.
const legacyReceipt = (deletionPayload: string) => {
  const binding = {
    actor: "storage-cleanup-policy",
    threadId,
    birthEventId: "event:original-birth",
    birthSequence: 1,
    deletionEventId: "event:original-deletion",
    deletionSequence: 2,
    commandId,
    deletionPayload,
    target,
    rules: {
      worktreeKeepWhen: rules.worktreeKeepWhen,
      worktreeAfterDays: rules.worktreeAfterDays,
      worktreeSettledAfterDays: rules.worktreeSettledAfterDays,
      worktreeOnDelete: rules.worktreeOnDelete,
      worktreeOnMerge: rules.worktreeOnMerge,
      worktreeUnchanged: rules.worktreeUnchanged,
    },
  };
  const canonical = nativeCreationCanonicalJson(binding);
  const digest = nativeCreationSha256(canonical);
  const start: DeletionWorktreeRemovalObservationV1["start"] = {
    schema: "t3.deletion-worktree-removal-start/v1",
    effectId: `deletion-worktree:${binding.deletionEventId}:${digest}`,
    bindingSha256: digest,
    workerId: "storage-cleanup-policy",
    expectedAttempt: 1,
    target,
    startedAt: timestamp,
  };
  return { binding, canonical, start };
};

it.effect(
  "legacy canonical receipts retain their original digest, policy checks and restart fence",
  () =>
    Effect.gen(function* () {
      const { owner, sql, payload } = yield* setup;
      const { binding: legacy, canonical, start } = legacyReceipt(encodeJson(payload));
      yield* sql`INSERT INTO jones_deletion_worktree_admissions(effect_id,worktree_path,binding_json,start_json,state) VALUES(${start.effectId},${target.path},${canonical},${nativeCreationCanonicalJson(start)},'started')`;
      const recovered = yield* makeDeletionAdmission;
      assert.deepStrictEqual(yield* recovered.read(start.effectId), { start, ordinal: 0 });
      assert.strictEqual(
        (yield* recovered
          .revalidate(start, 0, input.currentRules, input.currentLive)
          .pipe(Effect.flip)).reason,
        "original_start_observation_only",
      );
      // Current policy must still agree before a caller can seek any new admission.
      assert.strictEqual(
        (yield* owner
          .start({
            ...input,
            currentRules: Effect.succeed({ ...rules, worktreeSettledScope: "contained" }),
          })
          .pipe(Effect.flip)).reason,
        "original_worktree_policy_changed",
      );
      const before = {
        registration: {
          status: "complete" as const,
          projectRoot: target.projectRoot,
          gitCommonDirectory: "/synthetic/common",
          entries: [],
        },
        filesystem: { status: "absent" as const, path: target.path },
      };
      const observation: DeletionWorktreeRemovalObservationV1 = {
        version: 1,
        start,
        startOrdinal: 0,
        operation: { kind: "reconciled", completion: "unknown" },
        before,
        after: before,
        // Historical fixture chronology is independent of Effect's epoch-zero test clock.
        observedAt: start.startedAt,
      };
      yield* recovered.qualify(observation);
      assert.strictEqual(
        (yield* sql<{
          binding_json: string;
        }>`SELECT binding_json FROM jones_deletion_worktree_admissions WHERE effect_id=${start.effectId}`)[0]!
          .binding_json,
        canonical,
      );
      // The real schema rejects mutation and deletion of the original receipt.
      legacy.rules.worktreeOnMerge = true;
      assert.isTrue(
        Exit.isFailure(
          yield* sql`UPDATE jones_deletion_worktree_admissions SET binding_json=${nativeCreationCanonicalJson(legacy)} WHERE effect_id=${start.effectId}`.pipe(
            Effect.exit,
          ),
        ),
      );
      assert.isTrue(
        Exit.isFailure(
          yield* sql`DELETE FROM jones_deletion_worktree_admissions WHERE effect_id=${start.effectId}`.pipe(
            Effect.exit,
          ),
        ),
      );
      assert.deepStrictEqual(yield* recovered.read(start.effectId), { start, ordinal: 0 });
      assert.strictEqual(
        (yield* sql<{
          binding_json: string;
        }>`SELECT binding_json FROM jones_deletion_worktree_admissions WHERE effect_id=${start.effectId}`)[0]!
          .binding_json,
        canonical,
      );
    }).pipe(Effect.provide(testLayer)),
);

it.effect("historical binding tampering is rejected without rewriting protected receipts", () =>
  Effect.gen(function* () {
    const { sql, payload } = yield* setup;
    const { binding, start } = legacyReceipt(encodeJson(payload));
    // A separate database starts with damaged historical bytes; no immutable row is edited.
    binding.rules.worktreeOnMerge = true;
    const tampered = nativeCreationCanonicalJson(binding);
    yield* sql`INSERT INTO jones_deletion_worktree_admissions(effect_id,worktree_path,binding_json,start_json,state) VALUES(${start.effectId},${target.path},${tampered},${nativeCreationCanonicalJson(start)},'started')`;
    const recovered = yield* makeDeletionAdmission;
    assert.isTrue(Exit.isFailure(yield* recovered.read(start.effectId).pipe(Effect.exit)));
    assert.strictEqual(
      (yield* recovered.readTarget(threadId, target).pipe(Effect.flip)).reason,
      "original_removal_binding_changed",
    );
    const before = {
      registration: {
        status: "complete" as const,
        projectRoot: target.projectRoot,
        gitCommonDirectory: "/synthetic/common",
        entries: [],
      },
      filesystem: { status: "absent" as const, path: target.path },
    };
    assert.isTrue(
      Exit.isFailure(
        yield* recovered
          .qualify({
            version: 1,
            start,
            startOrdinal: 0,
            operation: { kind: "reconciled", completion: "unknown" },
            before,
            after: before,
            observedAt: DateTime.formatIso(yield* DateTime.now),
          })
          .pipe(Effect.exit),
      ),
    );
    assert.strictEqual((yield* sql`SELECT * FROM jones_deletion_worktree_observations`).length, 0);
    assert.deepStrictEqual(
      yield* sql`SELECT binding_json,state FROM jones_deletion_worktree_admissions`,
      [{ binding_json: tampered, state: "started" }],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "one consumed admission supports repeated owned readbacks but never another execution permit",
  () =>
    Effect.gen(function* () {
      const { owner, sql } = yield* setup;
      const admitted = yield* owner.start(input);
      yield* owner.revalidate(admitted.start, 0, input.currentRules, input.currentLive);
      yield* owner.checkRetained(admitted.start, 0, input.currentRules, input.currentLive);
      yield* owner.checkRetained(admitted.start, 0, input.currentRules, input.currentLive);
      assert.strictEqual(
        (yield* owner
          .revalidate(admitted.start, 0, input.currentRules, input.currentLive)
          .pipe(Effect.flip)).reason,
        "original_start_observation_only",
      );
      const recovered = yield* makeDeletionAdmission;
      assert.strictEqual(
        (yield* recovered
          .checkRetained(admitted.start, 0, input.currentRules, input.currentLive)
          .pipe(Effect.flip)).reason,
        "original_start_observation_only",
      );
      assert.strictEqual(
        (yield* owner
          .checkRetained(
            admitted.start,
            0,
            Effect.succeed({ ...rules, worktreeOnMerge: true }),
            input.currentLive,
          )
          .pipe(Effect.flip)).reason,
        "original_worktree_policy_changed",
      );
      assert.strictEqual(
        (yield* owner
          .checkRetained(admitted.start, 0, input.currentRules, Effect.succeed(false))
          .pipe(Effect.flip)).reason,
        "current_cleanup_owner_or_live_prerequisites_changed",
      );
      const record = {
        schema: "workspace-reservation/v1" as const,
        admin_id: "fixture-admin",
        incarnation: "fixture-incarnation",
        executor: "jones",
        receipt: "fixture-receipt",
        host: "fixture-host",
        boot_id: "fixture-boot",
        pid: 1,
        process_start: "fixture-start",
      };
      yield* sql`INSERT INTO jones_workspace_retirement_state VALUES(${target.path},${record.incarnation},'retiring',${record.receipt})`;
      const readback = owner.checkRetained(
        admitted.start,
        0,
        input.currentRules,
        input.currentLive,
      );
      assert.strictEqual((yield* readback.pipe(Effect.flip)).reason, "conflicting_retirement");
      const own = { worktree: target.path, record };
      yield* readback.pipe(Effect.provideService(RetirementReservationOwner, own));
      yield* readback.pipe(Effect.provideService(RetirementReservationOwner, own));
      assert.strictEqual(
        (yield* readback.pipe(
          Effect.provideService(RetirementReservationOwner, {
            ...own,
            record: { ...record, receipt: "another-receipt" },
          }),
          Effect.flip,
        )).reason,
        "retirement_ownership_lost",
      );
      yield* sql`DELETE FROM jones_workspace_retirement_state WHERE worktree=${target.path}`;
      assert.strictEqual(
        (yield* readback.pipe(Effect.provideService(RetirementReservationOwner, own), Effect.flip))
          .reason,
        "retirement_ownership_lost",
      );
      assert.strictEqual(
        (yield* sql`SELECT * FROM jones_deletion_worktree_observations`).length,
        0,
      );
      assert.deepStrictEqual(yield* sql`SELECT state FROM jones_deletion_worktree_admissions`, [
        { state: "started" },
      ]);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "a deletion event that is still the stream head survives pruning and admits normally",
  () =>
    Effect.gen(function* () {
      const { owner } = yield* setup;
      assert.deepStrictEqual(yield* pruneEventLogLikeUpstream(2), []);
      assert.strictEqual((yield* owner.start(input)).status, "start_now");
    }).pipe(Effect.provide(testLayer)),
);

it.effect("a pruned original deletion event fails closed before any start permit exists", () =>
  Effect.gen(function* () {
    const { owner, sql } = yield* setup;
    // A later event on the thread stream stops the deletion event being its head, so upstream may drop it.
    yield* insertTestEvent({
      sequence: 3,
      eventId: "event:after-deletion",
      streamId: threadId,
      type: "thread.test",
    });
    assert.deepStrictEqual(yield* pruneEventLogLikeUpstream(2), [2]);
    const denial = yield* owner.start(input).pipe(Effect.flip);
    assert.strictEqual(denial.reason, "original_birth_or_deletion_command_unavailable");
    assert.deepStrictEqual(yield* sql`SELECT state FROM jones_deletion_worktree_admissions`, []);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("an original deletion event pruned after the start permit refuses revalidation", () =>
  Effect.gen(function* () {
    const { owner } = yield* setup;
    const admitted = yield* owner.start(input);
    yield* insertTestEvent({
      sequence: 3,
      eventId: "event:after-deletion",
      streamId: threadId,
      type: "thread.test",
    });
    assert.deepStrictEqual(yield* pruneEventLogLikeUpstream(2), [2]);
    const denial = yield* owner
      .revalidate(admitted.start, admitted.ordinal, input.currentRules, input.currentLive)
      .pipe(Effect.flip);
    assert.strictEqual(denial.reason, "original_deletion_event_changed");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("the purge's rewritten stream head cannot hide the original deletion event", () =>
  Effect.gen(function* () {
    const { owner, sql } = yield* setup;
    // Releasing a live session on deletion appends events without a command ID. The purge
    // that follows turns the newest one into a second thread.deleted event.
    yield* insertTestEvent({
      sequence: 3,
      eventId: "event:session-released",
      streamId: threadId,
      type: "provider-session.detached",
    });
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    yield* maintenance.purgeDeletedThread(threadId);
    assert.deepStrictEqual(
      yield* sql`SELECT sequence,event_type,command_id FROM orchestration_events ORDER BY sequence`,
      [
        { sequence: 1, event_type: "thread.created", command_id: null },
        { sequence: 2, event_type: "thread.deleted", command_id: commandId },
        { sequence: 3, event_type: "thread.deleted", command_id: null },
      ],
    );
    assert.strictEqual((yield* owner.start(input)).status, "start_now");
  }).pipe(
    Effect.provide(
      ProjectionMaintenance.layer.pipe(
        Layer.provide(Layer.merge(EventStore.layer, ProjectionStore.layer)),
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provideMerge(Receipts.layer),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provideMerge(NodePath.layer),
      ),
    ),
  ),
);

it.effect("a pruned deletion event cannot keep a removed worktree reserved", () =>
  Effect.gen(function* () {
    const { owner, sql } = yield* setup;
    const first = yield* owner.start(input);
    yield* owner.revalidate(first.start, 0, input.currentRules, input.currentLive);
    const before: DeletionWorktreeRemovalObservationV1["before"] = {
      registration: {
        status: "complete",
        projectRoot: target.projectRoot,
        gitCommonDirectory: "/synthetic/common",
        entries: [
          { path: target.path, head: "a".repeat(40), branch: "refs/heads/original", bare: false },
        ],
      },
      filesystem: { status: "present", path: target.path },
    };
    const unknown: DeletionWorktreeRemovalObservationV1 = {
      version: 1,
      start: first.start,
      startOrdinal: 0,
      operation: { kind: "executed", completion: "exited", exitCode: 128 },
      before,
      after: before,
      observedAt: DateTime.formatIso(yield* DateTime.now),
    };
    yield* owner.qualify(unknown);
    yield* insertTestEvent({
      sequence: 3,
      eventId: "event:session-released",
      streamId: threadId,
      type: "provider-session.detached",
    });
    assert.deepStrictEqual(yield* pruneEventLogLikeUpstream(2), [2]);
    const absence = {
      registration: { ...before.registration, entries: [] },
      filesystem: { status: "absent" as const, path: target.path },
    };
    yield* owner.qualify({
      ...unknown,
      operation: { kind: "reconciled", completion: "unknown" },
      before: absence,
      after: absence,
    });
    assert.deepStrictEqual(yield* sql`SELECT state FROM jones_deletion_worktree_admissions`, [
      { state: "completed" },
    ]);
  }).pipe(Effect.provide(testLayer)),
);
